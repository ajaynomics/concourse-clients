import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import net from "node:net";
import { basename } from "node:path";
import { TokenClient, validateConfig, type Config } from "./auth.ts";
import { Client, InboxReadError, TaskReadError } from "./client.ts";
import { CommandError, executeSessionAction, isAction, validateActionValues, validatePayload } from "./commands.ts";
import { Mailbox, adoptedLine, idleLine } from "./delivery.ts";
import { doorbell } from "./doorbell.ts";
import { answer } from "./format.ts";
import { Health, safeCode } from "./health.ts";
import { SafeError, type Fetch } from "./http.ts";
import { Lifetime } from "./lifetime.ts";
import { Outbox } from "./outgoing.ts";
import { Replies } from "./replies.ts";
import { explain, renderStatus } from "./status.ts";
import { FileJournal, PrivateFiles } from "./storage.ts";
import {
  MAX_FRAME_BYTES,
  serializeSocketError,
  socketPath,
  type DeliveryItem,
  type SocketResponse,
} from "./socket.ts";
import { object } from "./types.ts";

// Queued mail older than this, with no wait client collecting it, gets one loud line.
export const IDLE_QUEUE_MS = 10 * 60_000;

export interface ServeOptions {
  fetchImpl?: Fetch;
  sessionId?: string;
  backstopMs?: number;
  reconnectMs?: number;
  now?: () => number;
  onStatus?: (line: string) => void;
  onRefreshLog?: (line: string) => void;
}

interface Waiter {
  socket: net.Socket;
  inFlight?: { b: string[]; a: [string, string][] };
}

export class Serve {
  readonly profile: string;
  readonly socketPath: string;
  readonly sessionId: string;
  readonly files: PrivateFiles;
  readonly config: Config;
  readonly life: Lifetime;
  readonly journal: FileJournal;
  readonly tokens: TokenClient;
  readonly health: Health;
  readonly client: Client;
  readonly mailbox: Mailbox;
  readonly outbox: Outbox;
  readonly replies: Replies;

  private readonly fetchImpl: Fetch;
  private readonly backstopMs: number;
  private readonly reconnectMs: number;
  private readonly now: () => number;
  private readonly onStatus?: (line: string) => void;
  private readonly ownerEpoch: string;
  private release: () => void;
  private server?: net.Server;
  private socketIdentity?: { dev: number; ino: number };
  private sockets = new Set<net.Socket>();
  private inFlight = new Set<string>();
  private waiters: Waiter[] = [];
  private connected = false;
  private checkedAt?: number;
  private failures = 0;
  private lastError?: string;
  lastStatus?: string;
  private refreshing?: Promise<void>;
  private following?: Promise<void>;
  private reconnect?: ReturnType<typeof setTimeout>;
  private backstop?: ReturnType<typeof setInterval>;
  private stopping?: Promise<void>;
  private idleSaid = "";
  private readonly log: (line: string) => void;
  private closedResolve?: () => void;
  readonly closed: Promise<void>;

  constructor(profile: string, options: ServeOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.backstopMs = options.backstopMs ?? 60_000;
    this.reconnectMs = options.reconnectMs ?? 30_000;
    this.now = options.now ?? Date.now;
    this.onStatus = options.onStatus;
    this.log = options.onRefreshLog ?? (line => { process.stderr.write(`${line}\n`); });
    const now = this.now;
    this.closed = new Promise<void>(resolve => { this.closedResolve = resolve; });

    const files = new PrivateFiles(profile);
    let release: (() => void) | undefined;
    try {
      try { release = files.acquire(); }
      catch { throw new SafeError("PROFILE_BUSY_OR_LOCK_UNAVAILABLE"); }
      this.files = files;
      this.release = release;
      this.profile = files.root;
      this.socketPath = socketPath(files.root);
      this.ownerEpoch = files.consumerEpoch();
      this.config = validateConfig(files.read<Config>("config.json")!);
      const sessionId = options.sessionId ?? basename(files.root);
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) throw new SafeError("INVALID_SESSION_HEADER");
      this.sessionId = sessionId;

      this.life = new Lifetime(() => this.files.ownsConsumer(this.ownerEpoch));
      this.journal = new FileJournal(this.files);
      this.tokens = new TokenClient(this.config, this.files, this.fetchImpl, now, this.life.check, undefined, options.onRefreshLog);
      this.health = new Health(
        this.files,
        this.config,
        this.sessionId,
        () => { if (!this.files.ownsConsumer(this.ownerEpoch)) throw new SafeError("HEALTH_OWNERSHIP_LOST"); },
        now,
        () => this.tokens.refreshExpiresAt(),
      );
      this.client = new Client(this.config, () => this.tokens.token(), this.fetchImpl, this.life.alive, event => {
        this.healthOperation(() => {
          this.checkOAuth(event.state === "failure" ? event.error : undefined, event.state === "success");
          if (event.state === "attempt") this.health.attempt("identity");
          else if (event.state === "success") this.health.success("identity");
          else this.health.failure("identity", event.error);
        });
      });
      this.mailbox = new Mailbox(
        this.journal,
        {
          sessionId: () => this.sessionId,
          inject: () => { throw new SafeError("SERVE_REQUIRES_ACK"); },
        },
        this.sessionId,
        this.life.check,
        now,
      );
      this.outbox = new Outbox(this.journal, this.client, this.life.check, now);
      this.replies = new Replies(this.journal, this.client, this.life.check, now);
      if (options.onRefreshLog) this.replies.onLog = options.onRefreshLog;
    } catch (e) {
      release?.();
      files.close();
      throw e;
    }
  }

  async start(): Promise<void> {
    try {
      this.removeStaleSocket();
      await this.listenSocket();
      this.healthOperation(() => { this.checkOAuth(); this.blockedCounts(); this.health.write(); });
      const adopted = this.mailbox.recover();
      if (adopted) this.log(adoptedLine(adopted));
      this.status();
      void this.connect().catch(e => this.status(explain(e)));
      this.backstop = setInterval(() => {
        if (this.life.alive()) void this.refresh().catch(e => this.status(explain(e)));
      }, this.backstopMs);
      this.backstop.unref();
    } catch (e) {
      await this.stop();
      throw e;
    }
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.life.invalidate();
    if (this.reconnect) clearTimeout(this.reconnect);
    if (this.backstop) clearInterval(this.backstop);
    return this.stopping = (async () => {
      let unlinkError: unknown;
      try {
        for (const socket of this.sockets) socket.destroy();
        this.sockets.clear();
        this.waiters = [];
        if (this.server) {
          const srv = this.server;
          this.server = undefined;
          await new Promise<void>(resolve => srv.close(() => resolve()));
        }
        try { this.unlinkOwnSocket(); } catch (e) { unlinkError = e; }
        await this.life.drain();
        try { if (this.files.ownsConsumer(this.ownerEpoch)) this.health.stop(); } catch { /* Already invalidated */ }
      } finally {
        this.release();
        this.files.close();
        this.closedResolve?.();
      }
      if (unlinkError) throw unlinkError;
    })();
  }

  private removeStaleSocket(): void {
    this.life.check();
    let stat;
    try { stat = lstatSync(this.socketPath); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new SafeError("UNSAFE_SERVE_SOCKET");
    }
    if (!stat.isSocket() || stat.uid !== process.getuid?.()) throw new SafeError("UNSAFE_SERVE_SOCKET");
    unlinkSync(this.socketPath);
  }

  private async listenSocket(): Promise<void> {
    const server = net.createServer(socket => this.handleConnection(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => { reject(err); };
      server.once("error", onError);
      server.listen(this.socketPath, () => {
        server.off("error", onError);
        try {
          chmodSync(this.socketPath, 0o600);
          const stat = lstatSync(this.socketPath);
          if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600) {
            throw new SafeError("UNSAFE_SERVE_SOCKET");
          }
          this.socketIdentity = { dev: stat.dev, ino: stat.ino };
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    });
  }

  private unlinkOwnSocket(): void {
    if (!this.socketIdentity) return;
    const expected = this.socketIdentity;
    this.socketIdentity = undefined;
    try {
      const stat = lstatSync(this.socketPath);
      if (stat.isSocket() && stat.dev === expected.dev && stat.ino === expected.ino) {
        unlinkSync(this.socketPath);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
  }

  private handleConnection(socket: net.Socket): void {
    if (!this.life.alive()) { socket.destroy(); return; }
    this.sockets.add(socket);
    let buffer = "";
    let size = 0;
    let mode: "initial" | "action" | "wait" = "initial";
    let waiter: Waiter | undefined;
    socket.on("close", () => {
      this.sockets.delete(socket);
      if (waiter) {
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        if (waiter.inFlight) {
          for (const k of [...waiter.inFlight.b, ...waiter.inFlight.a.map(x => x[1])]) this.inFlight.delete(k);
          waiter.inFlight = undefined;
          if (this.life.alive()) this.dispatchDeliveries();
        }
      }
    });
    socket.on("error", () => { socket.destroy(); });
    socket.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_FRAME_BYTES) {
        this.writeResponse(socket, { ok: false, error: serializeSocketError(new SafeError("REQUEST_TOO_LARGE")) });
        socket.end();
        return;
      }
      buffer += chunk.toString("utf8");
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        size = Buffer.byteLength(buffer);
        if (!line) continue;
        if (mode === "wait") {
          let parsed: unknown;
          try { parsed = JSON.parse(line); } catch { parsed = undefined; }
          if (object(parsed) && parsed.op === "ack" && waiter?.inFlight) {
            const f = waiter.inFlight; waiter.inFlight = undefined; let ok = false;
            try {
              this.life.check(); this.mailbox.ack(f.b);
              for (const [id, k] of f.a) if (this.journal.load().outgoing[id]?.answerKey === k) this.outbox.take(id);
              this.status(); ok = true;
            } catch (e) { this.writeResponse(socket, { ok: false, error: serializeSocketError(e) }); }
            finally { for (const k of [...f.b, ...f.a.map(x => x[1])]) this.inFlight.delete(k); socket.end(); if (!ok && this.life.alive()) this.dispatchDeliveries(); }
            return;
          }
          this.writeResponse(socket, { ok: false, error: serializeSocketError(new SafeError("UNEXPECTED_SOCKET_FRAME")) });
          socket.end();
          return;
        }
        if (mode !== "initial") {
          this.writeResponse(socket, { ok: false, error: serializeSocketError(new SafeError("UNEXPECTED_SOCKET_FRAME")) });
          socket.end();
          return;
        }
        let parsed: unknown;
        try { parsed = JSON.parse(line); }
        catch {
          mode = "action";
          this.writeResponse(socket, { ok: false, error: serializeSocketError(new SafeError("INVALID_SOCKET_JSON")) });
          socket.end();
          return;
        }
        if (!object(parsed) || typeof parsed.op !== "string") {
          mode = "action";
          this.writeResponse(socket, { ok: false, error: serializeSocketError(new SafeError("INVALID_SOCKET_REQUEST")) });
          socket.end();
          return;
        }
        if (parsed.op === "wait") {
          mode = "wait";
          waiter = { socket };
          this.waiters.push(waiter);
          this.dispatchDeliveries();
          continue;
        }
        mode = "action";
        void this.handleAction(socket, parsed);
      }
    });
  }

  private async handleAction(socket: net.Socket, parsed: Record<string, unknown>): Promise<void> {
    if (parsed.op === "action") {
      try {
        if (typeof parsed.command !== "string" || !isAction(parsed.command)) throw new SafeError("UNKNOWN_CLI_COMMAND");
        const command = parsed.command;
        const values = validateActionValues(command, parsed.values);
        let body: import("./types.ts").ObjectValue | undefined;
        if (command === "send" || command === "reply") {
          body = validatePayload(command, parsed.body);
        } else if (parsed.body !== undefined) {
          throw new SafeError("INVALID_PAYLOAD_FIELDS");
        }
        const result = await this.runLife(() => executeSessionAction(
          { client: this.client, journal: this.journal, guard: this.life.check },
          command,
          values,
          body,
        ));
        this.writeResponse(socket, { ok: true, result });
      } catch (e) {
        this.writeResponse(socket, { ok: false, error: serializeSocketError(e, e instanceof CommandError ? e.ids : undefined) });
      }
      socket.end();
      return;
    }
    this.writeResponse(socket, { ok: false, error: serializeSocketError(new SafeError("UNKNOWN_SOCKET_OP")) });
    socket.end();
  }

  private writeResponse(socket: net.Socket, response: SocketResponse): void {
    if (!socket.destroyed && socket.writable) socket.write(`${JSON.stringify(response)}\n`);
  }

  private dispatchDeliveries(): void {
    if (!this.life.alive()) return;
    const h = { profile: this.profile, organization: this.config.organization, agent: `${this.config.owner}/${this.config.agent}` };
    try {
      while (this.waiters.length > 0) {
        const w = this.waiters[0];
        if (w.socket.destroyed || !w.socket.writable) { this.waiters.shift(); continue; }
        const bs = this.mailbox.queued().filter(x => !this.inFlight.has(x.id));
        const os = this.outbox.offers().filter(o => o.answerKey && !this.inFlight.has(o.answerKey));
        if (!bs.length && !os.length) break;
        this.waiters.shift();
        const items: DeliveryItem[] = [], b: string[] = [], a: [string, string][] = [];
        for (const x of bs) { this.inFlight.add(x.id); b.push(x.id); items.push({ ...h, kind: "incoming", details: x.details, content: x.content }); }
        for (const o of os) { const ak = o.answerKey!; this.inFlight.add(ak); a.push([o.messageId, ak]); items.push({ ...h, kind: "answer", details: { answerId: o.messageId, taskId: o.taskId, recipient: o.recipient }, content: answer(o.answer!) }); }
        w.inFlight = { b, a };
        this.writeResponse(w.socket, { ok: true, result: { event: "concourse_delivery", count: items.length, items } });
      }
    } catch (e) {
      for (const w of this.waiters.splice(0)) { this.writeResponse(w.socket, { ok: false, error: serializeSocketError(e) }); w.socket.end(); }
      this.status(explain(e));
    }
  }

  // One line when mail has waited IDLE_QUEUE_MS uncollected; said again only when that set of batches changes.
  // Runs on serve's existing refresh tick: no timer of its own.
  private warnIdle(): void {
    if (!this.life.alive()) return;
    try {
      const ids = this.mailbox.waiting(this.now() - IDLE_QUEUE_MS).filter(id => !this.inFlight.has(id)).sort(), key = ids.join(",");
      if (key === this.idleSaid) return;
      this.idleSaid = key;
      if (ids.length) this.log(idleLine(ids.length, IDLE_QUEUE_MS / 60_000));
    } catch (e) {
      this.status(explain(e));
    }
  }

  private healthOperation(action: () => void): void {
    this.life.check();
    try { action(); } catch { this.life.invalidate(); throw new SafeError("HEALTH_PERSISTENCE_FAILED"); }
  }

  private async runLife<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await this.life.run(fn);
    } catch (e) {
      if (e instanceof SafeError && e.code === "HEALTH_PERSISTENCE_FAILED") {
        await this.stop();
      }
      throw e;
    }
  }

  private checkOAuth(error?: unknown, identitySucceeded = false): void {
    if (this.config.auth.kind !== "oauth") return;
    const state = this.tokens.exchangeState();
    const required = state === "refused" || safeCode(error) === "OPERATOR_OAUTH_REQUIRED";
    const fenced = !required && (state === "fenced" || safeCode(error) === "OAUTH_EXCHANGE_UNCERTAIN");
    if (fenced || required) {
      this.health.snapshot.oauthCode = fenced ? "OAUTH_EXCHANGE_UNCERTAIN" : "OPERATOR_OAUTH_REQUIRED";
    } else if (identitySucceeded) {
      delete this.health.snapshot.oauthCode;
    }
  }

  private blockedCounts(): void {
    const ledger = this.journal.load();
    this.health.snapshot.blockedInbox = Object.keys(ledger.blockedInbox ?? {}).length;
    this.health.snapshot.blockedAnswers = Object.keys(ledger.blockedAnswers ?? {}).length;
  }

  status(failure?: string): void {
    if (!this.life.alive()) return;
    if (failure) { this.failures++; this.lastError = failure; }
    this.lastStatus = renderStatus({
      config: this.config,
      sessionId: this.sessionId,
      loadLedger: () => this.journal.load(),
      live: this.connected,
      checkedAt: this.checkedAt,
      error: this.lastError,
      failures: this.failures,
    });
    this.onStatus?.(this.lastStatus);
  }

  private kick(): void {
    void Promise.resolve().then(() => this.refresh()).catch(e => this.status(explain(e)));
  }

  refresh(): Promise<void> {
    this.life.check();
    if (this.refreshing) {
      if (!this.following) {
        const next = () => { this.following = undefined; return this.refresh(); };
        this.following = this.refreshing.then(next, next);
      }
      return this.following;
    }
    const job = this.runLife(async () => {
      const cursor = this.journal.load().cursors.inbox;
      let failure: unknown;
      this.healthOperation(() => this.health.attempt("inbox"));
      const readInbox = async (after?: string) => {
        try { return await this.client.inbox(after); }
        catch (e) {
          this.life.check();
          if (!(e instanceof InboxReadError) || !(e.code === "TRANSPORT_FAILED" || e.code === "RESPONSE_TOO_LARGE" || (e.status && e.status >= 500))) throw e;
          failure ??= e;
        }
      };
      const consume = (page: Awaited<ReturnType<Client["inbox"]>>, advance: boolean) => {
        this.life.check();
        for (const t of page.tasks) {
          try { this.mailbox.enqueue(t); }
          catch (e) {
            this.life.check();
            if (!(e instanceof SafeError) || !["DELIVERY_MESSAGE_LIMIT", "DUPLICATE_CALLER_IDS"].includes(e.code)) throw e;
            const diagnostic = this.journal.load();
            diagnostic.blockedInbox ??= {};
            diagnostic.blockedInbox[t.id] = { code: e.code };
            this.journal.save(diagnostic);
          }
        }
        const l = this.journal.load();
        for (const blocked of page.blockedTasks) {
          l.blockedInbox ??= {};
          l.blockedInbox[blocked.taskId] = { code: blocked.code };
        }
        const had = l.cursors.inbox;
        if (advance) {
          if (page.nextPageToken) l.cursors.inbox = page.nextPageToken;
          else delete l.cursors.inbox;
        }
        if (page.blockedTasks.length || l.cursors.inbox !== had) this.journal.save(l);
      };
      try {
        try {
          const head = await readInbox(); if (head) consume(head, !cursor);
          if (cursor) { const tail = await readInbox(cursor); if (tail) consume(tail, true); }
        } catch (error) {
          this.healthOperation(() => { this.blockedCounts(); this.health.failure("inbox", error); });
          throw error;
        }
        this.healthOperation(() => {
          this.blockedCounts();
          if (failure) this.health.failure("inbox", failure); else this.health.success("inbox");
          this.health.attempt("answers");
        });
        let answerFailure: unknown;
        try { await this.outbox.sweep(); } catch (e) { answerFailure = e; failure ??= e; }
        this.healthOperation(() => {
          this.blockedCounts();
          if (answerFailure) this.health.failure("answers", answerFailure); else this.health.success("answers");
        });
        if (answerFailure && !(answerFailure instanceof TaskReadError && answerFailure.code === "TRANSPORT_FAILED")) throw answerFailure;
        this.life.check();
      } finally {
        this.dispatchDeliveries();
        this.warnIdle();
      }
      this.replies.kick(fn => this.life.alive() ? this.runLife(fn) : Promise.resolve(false), () => this.status());
      if (failure) throw failure;
      this.checkedAt = this.now();
      this.failures = 0;
      this.lastError = undefined;
      this.status();
    });
    this.refreshing = job;
    const finish = () => { this.refreshing = undefined; };
    void job.then(finish, finish);
    return job;
  }

  private connect(): Promise<void> {
    return this.runLife(async () => {
      try {
        await this.client.identity();
        this.life.check();
        const token = await this.tokens.token();
        this.life.check();
        this.healthOperation(() => this.health.attempt("doorbell"));
        await doorbell({
          config: this.config,
          token,
          sessionId: this.sessionId,
          signal: this.life.controller.signal,
          fetchImpl: this.fetchImpl,
          ready: () => {
            this.life.check();
            this.connected = true;
            this.healthOperation(() => this.health.success("doorbell"));
            this.status();
            this.kick();
          },
          hint: () => this.kick(),
        });
        this.connected = false;
        this.status();
      } catch (e) {
        this.connected = false;
        if (this.life.alive()) {
          this.healthOperation(() => {
            this.checkOAuth(e);
            this.blockedCounts();
            this.health.failure("doorbell", e);
          });
        }
        throw e;
      } finally {
        if (this.life.alive()) {
          this.connected = false;
          this.reconnect = setTimeout(() => {
            if (this.life.alive()) void this.connect().catch(e => this.status(explain(e)));
          }, this.reconnectMs);
          this.reconnect.unref();
        }
      }
    });
  }
}

export async function runServe(
  profile: string,
  options: ServeOptions & { signal?: AbortSignal; ready?(info: { profile: string; socket: string; organization: string; agent: string }): void } = {},
): Promise<void> {
  const serve = new Serve(profile, options);
  if (options.signal?.aborted) {
    await serve.stop();
    return;
  }
  let onAbort!: () => void;
  const aborted = new Promise<void>(resolve => { onAbort = resolve; });
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await serve.start();
    if (!options.signal?.aborted) {
      options.ready?.({
        profile: serve.profile,
        socket: serve.socketPath,
        organization: serve.config.organization,
        agent: `${serve.config.owner}/${serve.config.agent}`,
      });
      await Promise.race([serve.closed, aborted]);
    }
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    await serve.stop();
  }
}
