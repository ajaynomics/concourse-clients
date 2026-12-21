import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { main, parseArgs } from "../cli.ts";
import { executeCommand } from "../src/commands.ts";
import type { HealthSnapshot } from "../src/health.ts";
import { IDLE_QUEUE_MS, Serve, runServe } from "../src/serve.ts";
import { Mailbox } from "../src/delivery.ts";
import { waitForDelivery } from "../src/socket.ts";
import { renderStatus } from "../src/status.ts";
import { FileJournal, PrivateFiles } from "../src/storage.ts";
import { profile, config, deferred, response, task, answer } from "./helpers.ts";
import { WireFixture, syntheticToken } from "./sdk-seams-fixture-20261012.ts";
import type { Ledger } from "../src/types.ts";

function fixture() {
  const p = profile(), server = new WireFixture();
  p.files.write("config.json", config);
  p.files.write("tokens.json", {
    access: syntheticToken,
    expires: Date.now() + 3600_000,
    resource: config.origin,
    issuer: config.issuer,
    clientId: config.oauthClientId,
  });
  return { ...p, server, sock: join(p.root, "serve.sock") };
}

function ledgerBarrier(t: TestContext, f: ReturnType<typeof fixture>) {
  const waiters = new Set<(ledger: Ledger) => void>();
  const origWrite = PrivateFiles.prototype.write;
  t.mock.method(PrivateFiles.prototype, "write", function (this: PrivateFiles, name: string, value: unknown) {
    origWrite.call(this, name, value);
    if (this.root === f.root && name === "ledger.json") {
      const ledger = value as Ledger;
      for (const check of [...waiters]) check(ledger);
    }
  });
  return (done: (ledger: Ledger) => boolean, label: string, exit?: Promise<unknown>): Promise<Ledger> => {
    const current = f.files.read<Ledger>("ledger.json");
    if (current && done(current)) return Promise.resolve(current);
    return new Promise<Ledger>((resolve, reject) => {
      const onAbort = () => { waiters.delete(check); reject(new Error(`timed out waiting for ${label}`)); };
      const check = (ledger: Ledger) => {
        if (!done(ledger)) return;
        waiters.delete(check);
        t.signal.removeEventListener("abort", onAbort);
        resolve(ledger);
      };
      t.signal.addEventListener("abort", onAbort, { once: true });
      waiters.add(check);
      if (exit) {
        void exit.then(
          code => { if (waiters.delete(check)) { t.signal.removeEventListener("abort", onAbort); reject(new Error(`serve exited (${String(code)}) before ${label}`)); } },
          err => { if (waiters.delete(check)) { t.signal.removeEventListener("abort", onAbort); reject(err); } },
        );
      }
    });
  };
}

test("serve parses strictly and rejects missing, relative or duplicate options", () => {
  const p = "/absolute/concourse-v3/agent";
  assert.equal(parseArgs(["serve", "--profile", p]).command, "serve");
  assert.equal(parseArgs(["serve", "--profile", p, "--json"]).json, true);
  for (const argv of [
    ["serve"],
    ["serve", "--profile", "relative/concourse-v3/agent"],
    ["serve", "--profile", p, "--profile", p],
    ["serve", "--profile", p, "--unknown", "x"],
    ["serve", "--profile", p, "--session-id", "bad id with spaces"],
  ]) assert.throws(() => parseArgs(argv));
});

test("serve holds profile lock, runs Mailbox/Outbox/doorbell, listens on mode-0600 socket and never prints tokens", async t => {
  const f = fixture(); t.after(f.cleanup);
  const waitForLedger = ledgerBarrier(t, f);
  const stop = new AbortController();
  const ready = deferred<Record<string, unknown>>();
  const lines: string[] = [];
  const serving = main(
    ["serve", "--profile", f.root, "--json"],
    undefined,
    line => {
      lines.push(line);
      if (lines.length === 1) ready.resolve(JSON.parse(line));
    },
    { fetchImpl: f.server.fetch, signal: stop.signal },
  );
  t.after(async () => { stop.abort(); await serving; });

  const started = await ready.promise;
  assert.equal(started.phase, "serving");
  assert.equal(started.socket, f.sock);

  // Holds the profile lock for good while running; a second serve cannot steal it or clobber the socket.
  assert.throws(() => f.files.acquire(), /already owned/);
  const secondLines: string[] = [];
  assert.equal(await main(["serve", "--profile", f.root, "--json"], undefined, l => secondLines.push(l), { fetchImpl: f.server.fetch }), 1);
  assert.equal(JSON.parse(secondLines[0]).phase, "blocked");
  assert.equal(existsSync(f.sock), true, "refused second serve must leave live socket untouched");

  // Unix socket exists in profile dir with strict 0600 permissions owned by current uid.
  const stat = lstatSync(f.sock);
  assert.equal(stat.isSocket(), true);
  assert.equal(stat.uid, process.getuid?.());
  assert.equal(stat.mode & 0o777, 0o600);

  // Doorbell connected and initial inbox refresh ran Mailbox handoff.
  await f.server.signal("inbox").promise;
  const ledger = await waitForLedger(
    l => Object.values(l.batches).some(b => b.phase === "queued"),
    "initial incoming task handed off",
    serving,
  );
  assert.ok(Object.values(ledger.batches).some(b => b.taskId === "00000000-0000-4000-8000-000000000001" && b.phase === "queued"));
  assert.ok(f.server.calls.some(c => c.url.endsWith("/api/doorbell")));

  // Health snapshot written with running lifecycle; never prints tokens or clientSecret.
  const health = f.files.read<{ lifecycle: string }>("health.json");
  assert.equal(health?.lifecycle, "running");
  const allOutput = [...lines, ...secondLines].join("\n");
  assert.equal(allOutput.includes(syntheticToken), false);
  assert.equal(allOutput.includes("synthetic-not-a-credential"), false);

  // Clean shutdown removes socket, marks health stopped, and releases profile lock.
  stop.abort();
  assert.equal(await serving, 0);
  assert.equal(existsSync(f.sock), false);
  assert.equal(f.files.read<{ lifecycle: string }>("health.json")?.lifecycle, "stopped");
  const release = f.files.acquire(); release();
});

test("serve never prints tokens when token refresh fails with secret-bearing upstream body", async t => {
  const f = fixture(); t.after(f.cleanup);
  f.files.write("tokens.json", {
    access: syntheticToken,
    expires: 0,
    resource: config.origin,
    issuer: config.issuer,
    clientId: config.oauthClientId,
  });
  const stop = new AbortController();
  const ready = deferred<string>();
  const tokenHit = deferred<void>();
  const lines: string[] = [];
  const serving = main(
    ["serve", "--profile", f.root, "--json"],
    undefined,
    line => { lines.push(line); ready.resolve(line); },
    {
      signal: stop.signal,
      fetchImpl: async (url, init) => {
        if (String(url) === config.tokenEndpoint) {
          tokenHit.resolve();
          return response({ access_token: "leaked-access-secret", clientSecret: "synthetic-not-a-credential" }, 500);
        }
        return f.server.fetch(url, init);
      },
    },
  );
  t.after(async () => { stop.abort(); await serving; });

  const started = JSON.parse(await ready.promise);
  assert.equal(started.phase, "serving");
  await tokenHit.promise;
  stop.abort();
  assert.equal(await serving, 0);
  const out = lines.join("\n");
  assert.equal(out.includes("leaked-access-secret"), false);
  assert.equal(out.includes("synthetic-not-a-credential"), false);
  assert.equal(out.includes(syntheticToken), false);
});

test("serve refuses to unlink a non-socket regular file or symlink at serve.sock", async t => {
  for (const kind of ["file", "symlink"] as const) {
    const f = fixture(); t.after(f.cleanup);
    const target = join(f.base, `keep-${kind}`);
    writeFileSync(target, "keep-me", { mode: 0o600 });
    if (kind === "file") writeFileSync(f.sock, "keep-me", { mode: 0o600 });
    else symlinkSync(target, f.sock);

    const stop = new AbortController();
    const lines: string[] = [];
    const code = await main(
      ["serve", "--profile", f.root, "--json"],
      undefined,
      line => { lines.push(line); if (JSON.parse(line).phase === "serving") stop.abort(); },
      { fetchImpl: f.server.fetch, signal: stop.signal },
    );
    assert.equal(code, 1);
    assert.equal(JSON.parse(lines[0]).error, "UNSAFE_SERVE_SOCKET");
    assert.equal(existsSync(f.sock), true, `refused serve must leave ${kind} at serve.sock untouched`);
    const stat = lstatSync(f.sock);
    assert.equal(kind === "file" ? stat.isFile() : stat.isSymbolicLink(), true);
  }
});

test("send, reply, find and check route through serve socket with no tokens on the wire", async t => {
  const f = fixture(); t.after(f.cleanup);
  const stop = new AbortController();
  const ready = deferred<Record<string, unknown>>();
  const serving = main(
    ["serve", "--profile", f.root, "--json"],
    undefined,
    line => { const parsed = JSON.parse(line); if (parsed.phase === "serving") ready.resolve(parsed); },
    { fetchImpl: f.server.fetch, signal: stop.signal },
  );
  t.after(async () => { stop.abort(); await serving; });
  await ready.promise;

  // Put a transparent Unix socket tap in front of serve.sock to inspect every byte on the wire.
  const backendSock = join(f.base, "backend.sock");
  renameSync(f.sock, backendSock);
  const wireChunks: string[] = [];
  const tap = net.createServer(client => {
    const upstream = net.createConnection(backendSock);
    client.on("data", chunk => { wireChunks.push(chunk.toString("utf8")); upstream.write(chunk); });
    upstream.on("data", chunk => { wireChunks.push(chunk.toString("utf8")); client.write(chunk); });
    client.on("end", () => upstream.end());
    upstream.on("end", () => client.end());
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  });
  await new Promise<void>(resolve => tap.listen(f.sock, () => { chmodSync(f.sock, 0o600); resolve(); }));
  t.after(async () => { await new Promise<void>(resolve => tap.close(() => resolve())); });

  let directFetchCalls = 0;
  const forbiddenFetch: typeof fetch = async () => { directFetchCalls++; throw new Error("DIRECT_FETCH_FORBIDDEN"); };
  const input = (name: string, value: unknown) => {
    const path = join(f.base, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const argv = (cmd: string, ...rest: string[]) => [cmd, "--profile", f.root, ...rest];

  const found = await executeCommand(argv("find", "--query", "peer"), forbiddenFetch) as { agents: { qualified_handle: string }[] };
  assert.equal(found.agents[0].qualified_handle, "other/sender");

  const inbox = await executeCommand(argv("inbox"), forbiddenFetch) as { tasks: { id: string }[] };
  assert.equal(inbox.tasks[0].id, "00000000-0000-4000-8000-000000000001");

  const listed = await executeCommand(argv("list", "--status", "TASK_STATE_SUBMITTED"), forbiddenFetch) as { tasks: { id: string }[] };
  assert.equal(listed.tasks[0].id, "00000000-0000-4000-8000-000000000001");

  const fetchedTask = await executeCommand(argv("task", "--task-id", "00000000-0000-4000-8000-000000000001"), forbiddenFetch) as { id: string };
  assert.equal(fetchedTask.id, "00000000-0000-4000-8000-000000000001");

  const ident = await executeCommand(argv("identity"), forbiddenFetch) as { handle: string };
  assert.equal(ident.handle, config.agent);

  const sent = await executeCommand(
    argv("send", "--recipient", "other/sender", "--input", input("send.json", { parts: [{ text: "via socket" }], expectReply: true })),
    forbiddenFetch,
  ) as { messageId: string; result: { id: string } };
  assert.equal(sent.result.id, "00000000-0000-4000-8000-000000000001");
  assert.equal(f.files.read<Ledger>("ledger.json")?.outgoing[sent.messageId]?.phase, "accepted");

  const replied = await executeCommand(
    argv("reply", "--task-id", "00000000-0000-4000-8000-000000000001", "--input", input("reply.json", { state: "TASK_STATE_COMPLETED", parts: [{ text: "done" }] })),
    forbiddenFetch,
  ) as { status: { state: string } };
  assert.equal(replied.status.state, "TASK_STATE_COMPLETED");

  assert.equal(directFetchCalls, 0, "all actions must route through serve socket when serve is up");
  const wire = wireChunks.join("");
  assert.ok(wire.includes("via socket"), "wire capture must observe socket traffic");
  assert.equal(wire.includes(syntheticToken), false, "access token must never cross Unix socket");
  assert.equal(wire.includes("synthetic-not-a-credential"), false, "client secret must never cross Unix socket");
  assert.equal(wire.includes("Bearer "), false, "Bearer header must never cross Unix socket");
});

test("actions fall back to direct path when serve is down or socket is stale, and refuse unsafe sockets", async t => {
  const f = fixture(); t.after(f.cleanup);
  const argv = (cmd: string, ...rest: string[]) => [cmd, "--profile", f.root, ...rest];

  // No socket present: direct path works.
  const direct = await executeCommand(argv("find", "--query", "direct"), f.server.fetch) as { agents: { qualified_handle: string }[] };
  assert.equal(direct.agents[0].qualified_handle, "other/sender");

  // Stale socket (ECONNREFUSED): falls back cleanly to direct path.
  const stale = net.createServer();
  await new Promise<void>(resolve => stale.listen(f.sock, () => { chmodSync(f.sock, 0o600); resolve(); }));
  // Keep the socket path around by creating a second listener? No, closing removes it in Node;
  // simulate stale socket by creating a mode-0600 listening socket and pausing? Actually rename before close!
  const tempSock = join(f.base, "stale.sock");
  renameSync(f.sock, tempSock);
  await new Promise<void>(resolve => stale.close(() => resolve()));
  // Re-bind to a dummy server that closes its fd via unref? Better: on Linux, unlink isn't called if renamed before close,
  // wait: Node unlinks the original listen path on close, so tempSock survives as a dead socket!
  renameSync(tempSock, f.sock);
  assert.equal(lstatSync(f.sock).isSocket(), true);

  const afterStale = await executeCommand(argv("find", "--query", "stale"), f.server.fetch) as { agents: { qualified_handle: string }[] };
  assert.equal(afterStale.agents[0].qualified_handle, "other/sender");

  // While another non-serve holder owns the profile lock, direct fallback still fails with PROFILE_BUSY_OR_LOCK_UNAVAILABLE.
  const release = f.files.acquire();
  try {
    await assert.rejects(executeCommand(argv("find"), f.server.fetch), /PROFILE_BUSY_OR_LOCK_UNAVAILABLE/);
  } finally { release(); }

  // Unsafe socket (group-readable mode 0640 or symlink): refused loudly, never falls back silently.
  chmodSync(f.sock, 0o640);
  await assert.rejects(executeCommand(argv("find"), f.server.fetch), /UNSAFE_SERVE_SOCKET/);
  const linkTarget = join(f.base, "target");
  writeFileSync(linkTarget, "");
  renameSync(f.sock, join(f.base, "moved.sock"));
  symlinkSync(linkTarget, f.sock);
  await assert.rejects(executeCommand(argv("find"), f.server.fetch), /UNSAFE_SERVE_SOCKET/);

  // Non-ENOENT/ECONNREFUSED pre-send connect error (EACCES on mode-0000 live socket) fails with SERVE_SOCKET_REFUSED, not fallback.
  renameSync(f.sock, join(f.base, "moved-link"));
  const denied = net.createServer();
  await new Promise<void>(resolve => denied.listen(f.sock, () => { chmodSync(f.sock, 0o000); resolve(); }));
  t.after(async () => {
    try { chmodSync(f.sock, 0o600); } catch {}
    await new Promise<void>(resolve => denied.close(() => resolve()));
  });
  let directCalls = 0;
  await assert.rejects(
    executeCommand(argv("find"), async () => { directCalls++; throw new Error("MUST_NOT_FALL_BACK"); }),
    /SERVE_SOCKET_REFUSED/,
  );
  assert.equal(directCalls, 0);
});

test("two clients at once both succeed concurrently through serve", async t => {
  const f = fixture(); t.after(f.cleanup);
  f.server.inbox = [];
  const stop = new AbortController();
  const ready = deferred<void>();
  const serving = main(
    ["serve", "--profile", f.root, "--json"],
    undefined,
    line => { if (JSON.parse(line).phase === "serving") ready.resolve(); },
    { fetchImpl: f.server.fetch, signal: stop.signal },
  );
  t.after(async () => { stop.abort(); await serving; });
  await ready.promise;
  // Let initial ready refresh complete before holding the next inbox read.
  await f.server.signal("inbox").promise;
  f.server.reached.delete("inbox");

  const gate = f.server.hold("inbox");
  const forbiddenFetch: typeof fetch = async () => { throw new Error("DIRECT_FETCH_FORBIDDEN"); };
  const inputPath = join(f.base, "concurrent-send.json");
  writeFileSync(inputPath, JSON.stringify({ parts: [{ text: "concurrent hello" }] }));

  // Client 1 blocks inside serve on a held inbox GET.
  const client1 = executeCommand(["inbox", "--profile", f.root], forbiddenFetch);
  await Promise.race([
    f.server.signal("inbox").promise,
    client1.then(
      () => { throw new Error("CLIENT1_FINISHED_BEFORE_GATE"); },
      err => { throw err; },
    ),
  ]);

  // Clients 2 and 3 run find and send concurrently while Client 1 is still in flight.
  const [found, sent] = await Promise.all([
    executeCommand(["find", "--profile", f.root, "--query", "concurrent"], forbiddenFetch) as Promise<{ agents: unknown[] }>,
    executeCommand(["send", "--profile", f.root, "--recipient", "other/sender", "--input", inputPath], forbiddenFetch) as Promise<{ messageId: string }>,
  ]);
  assert.equal(found.agents.length, 1);
  assert.ok(sent.messageId);

  gate.resolve();
  const inbox = await client1 as { tasks: unknown[] };
  assert.ok(Array.isArray(inbox.tasks));
});

test("serve dying mid-send fails loudly as uncertain without direct fallback or retry", async t => {
  const f = fixture(); t.after(f.cleanup);
  f.server.inbox = [];
  const postEntered = deferred<void>();
  const postRelease = deferred<void>();
  let posts = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    if (init?.method === "POST") {
      posts++;
      postEntered.resolve();
      await postRelease.promise;
      throw new Error("aborted after serve stopped");
    }
    return f.server.fetch(url, init);
  };
  const stop = new AbortController();
  const ready = deferred<void>();
  const serving = main(
    ["serve", "--profile", f.root, "--json"],
    undefined,
    line => { if (JSON.parse(line).phase === "serving") ready.resolve(); },
    { fetchImpl, signal: stop.signal },
  );
  t.after(async () => { postRelease.resolve(); stop.abort(); await serving; });
  await ready.promise;

  const inputPath = join(f.base, "mid-send.json");
  writeFileSync(inputPath, JSON.stringify({ parts: [{ text: "do not resend" }], taskId: "00000000-0000-4000-8000-000000000001" }));
  let directCalls = 0;
  const sendLines: string[] = [];
  const sending = main(
    ["send", "--profile", f.root, "--recipient", "other/sender", "--input", inputPath, "--json"],
    undefined,
    line => sendLines.push(line),
    { fetchImpl: async () => { directCalls++; throw new Error("MUST_NOT_FALL_BACK"); } },
  );

  // Wait until serve has sent the POST, then kill serve mid-send.
  await Promise.race([
    postEntered.promise,
    sending.then(code => { throw new Error(`SEND_EXITED_BEFORE_POST code=${code} output=${sendLines.join(" ")}`); }),
  ]);
  stop.abort();
  postRelease.resolve();

  const exitCode = await sending;
  await serving;
  assert.equal(exitCode, 1);
  assert.equal(directCalls, 0, "must never fall back to direct send after serve dies mid-send");
  assert.equal(posts, 1, "must never resend after serve dies mid-send");
  const blocked = JSON.parse(sendLines[0]);
  assert.equal(blocked.phase, "blocked");
  assert.equal(blocked.error, "SERVE_DISCONNECTED");
  assert.equal(blocked.uncertain, true);
  assert.equal(blocked.recipient, "other/sender");
  assert.equal(blocked.taskId, "00000000-0000-4000-8000-000000000001");
});

test("wait parses strictly and fails loudly when serve is not running or dies mid-wait", async t => {
  const p = "/absolute/concourse-v3/agent";
  assert.equal(parseArgs(["wait", "--profile", p]).command, "wait");
  assert.equal(parseArgs(["wait", "--profile", p, "--json"]).json, true);
  for (const argv of [
    ["wait"],
    ["wait", "--profile", "relative/concourse-v3/agent"],
    ["wait", "--profile", p, "--profile", p],
    ["wait", "--profile", p, "--unknown", "x"],
  ]) assert.throws(() => parseArgs(argv));

  const f = fixture(); t.after(f.cleanup);
  f.server.inbox = [];
  const notRunningLines: string[] = [];
  assert.equal(await main(["wait", "--profile", f.root, "--json"], undefined, l => notRunningLines.push(l)), 1);
  assert.equal(JSON.parse(notRunningLines[0]).error, "SERVE_NOT_RUNNING");

  const stop = new AbortController();
  const ready = deferred<void>();
  const serving = main(
    ["serve", "--profile", f.root, "--json"],
    undefined,
    line => { if (JSON.parse(line).phase === "serving") ready.resolve(); },
    { fetchImpl: f.server.fetch, signal: stop.signal },
  );
  t.after(async () => { stop.abort(); await serving; });
  await ready.promise;

  // Put a one-connection observer in front so we know deterministically when wait has connected.
  const backendSock = join(f.base, "wait-die-backend.sock");
  renameSync(f.sock, backendSock);
  const waitConnected = deferred<void>();
  const tap = net.createServer(client => {
    const upstream = net.createConnection(backendSock);
    client.on("data", chunk => { upstream.write(chunk); waitConnected.resolve(); });
    upstream.on("data", chunk => client.write(chunk));
    client.on("end", () => upstream.end());
    upstream.on("end", () => client.end());
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  });
  await new Promise<void>(resolve => tap.listen(f.sock, () => { chmodSync(f.sock, 0o600); resolve(); }));
  t.after(async () => { await new Promise<void>(resolve => tap.close(() => resolve())); });

  const dieLines: string[] = [];
  const waiting = main(["wait", "--profile", f.root, "--json"], undefined, l => dieLines.push(l));
  await Promise.race([
    waitConnected.promise,
    waiting.then(code => { throw new Error(`WAIT_EXITED_EARLY code=${code} output=${dieLines.join(" ")}`); }),
  ]);
  stop.abort();
  assert.equal(await waiting, 1);
  assert.equal(JSON.parse(dieLines[0]).error, "SERVE_DISCONNECTED");
  await serving;
});

test("wait blocks with no lock, runs concurrently with send/find, queues across forgotten re-arms, and matches concourse-watch JSON", async t => {
  const f = fixture(); t.after(f.cleanup);
  const waitForLedger = ledgerBarrier(t, f);
  f.server.inbox = [];
  const stop = new AbortController();
  const ready = deferred<void>();
  const serving = main(
    ["serve", "--profile", f.root, "--json"],
    undefined,
    line => { if (JSON.parse(line).phase === "serving") ready.resolve(); },
    { fetchImpl: f.server.fetch, signal: stop.signal },
  );
  t.after(async () => { stop.abort(); await serving; });
  await ready.promise;
  await f.server.signal("inbox").promise;

  // Transparent Unix socket tap to confirm zero tokens cross the wire during wait + send + find.
  const backendSock = join(f.base, "wait-backend.sock");
  renameSync(f.sock, backendSock);
  const wireChunks: string[] = [];
  let waitFrames = 0;
  const firstWaitSeen = deferred<void>();
  const tap = net.createServer(client => {
    const upstream = net.createConnection(backendSock);
    client.on("data", chunk => {
      const text = chunk.toString("utf8");
      wireChunks.push(text);
      if (text.includes('"op":"wait"')) { waitFrames++; firstWaitSeen.resolve(); }
      upstream.write(chunk);
    });
    upstream.on("data", chunk => { wireChunks.push(chunk.toString("utf8")); client.write(chunk); });
    client.on("end", () => upstream.end());
    upstream.on("end", () => client.end());
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  });
  await new Promise<void>(resolve => tap.listen(f.sock, () => { chmodSync(f.sock, 0o600); resolve(); }));
  t.after(async () => { await new Promise<void>(resolve => tap.close(() => resolve())); });

  // Arm wait #1 while inbox is empty.
  const wait1Lines: string[] = [];
  let wait1Done = false;
  const wait1 = main(["wait", "--profile", f.root], undefined, l => wait1Lines.push(l)).then(code => { wait1Done = true; return code; });
  await Promise.race([
    firstWaitSeen.promise,
    wait1.then(code => { throw new Error(`WAIT1_EXITED_EARLY code=${code} output=${wait1Lines.join(" ")}`); }),
  ]);

  // Two clients at once: while wait #1 is blocked on serve.sock, find and send succeed immediately.
  const forbiddenFetch: typeof fetch = async () => { throw new Error("DIRECT_FETCH_FORBIDDEN"); };
  const inputPath = join(f.base, "wait-send.json");
  writeFileSync(inputPath, JSON.stringify({ parts: [{ text: "question while wait blocked" }], expectReply: true }));
  const [found, sent] = await Promise.all([
    executeCommand(["find", "--profile", f.root, "--query", "peer"], forbiddenFetch) as Promise<{ agents: unknown[] }>,
    executeCommand(["send", "--profile", f.root, "--recipient", "other/sender", "--input", inputPath], forbiddenFetch) as Promise<{ messageId: string }>,
  ]);
  assert.equal(found.agents.length, 1);
  assert.ok(sent.messageId);
  assert.equal(wait1Done, false, "send/find must not unblock an idle wait");

  // Push an incoming message via doorbell: wait #1 wakes, prints exact concourse-watch JSON shape, and exits 0.
  f.server.inbox = [task("TASK_STATE_SUBMITTED", ["m-incoming-1"])];
  f.server.ping();
  assert.equal(await wait1, 0);
  const delivery1 = JSON.parse(wait1Lines[0]);
  assert.equal(delivery1.event, "concourse_delivery");
  assert.equal(delivery1.count, 1);
  assert.equal(delivery1.items.length, 1);
  assert.deepEqual(delivery1.items[0].profile, f.root);
  assert.equal(delivery1.items[0].organization, config.organization);
  assert.equal(delivery1.items[0].agent, `${config.owner}/${config.agent}`);
  assert.equal(delivery1.items[0].kind, "incoming");
  assert.equal(delivery1.items[0].details.taskId, "00000000-0000-4000-8000-000000000001");
  assert.deepEqual(delivery1.items[0].details.messageIds, ["m-incoming-1"]);
  assert.equal(typeof delivery1.items[0].details.sessionId, "string");
  assert.match(delivery1.items[0].content, /A2A message from .*task 00000000-0000-4000-8000-000000000001/);

  // Forgotten re-arm: NO wait client is connected while two more deliveries arrive (one incoming, one answer).
  f.server.inbox = [
    task("TASK_STATE_SUBMITTED", ["m-incoming-1"]),
    { ...task("TASK_STATE_SUBMITTED", ["m-queued-2"]), id: "00000000-0000-4000-8000-000000000002" },
  ];
  const secondHandedOff = waitForLedger(
    l => Object.values(l.batches).some(b => b.taskId === "00000000-0000-4000-8000-000000000002" && b.phase === "queued"),
    "second incoming task handed off",
    serving,
  );
  f.server.ping();
  await secondHandedOff;

  f.server.current = answer("a-queued-1", "TASK_STATE_COMPLETED");
  const answerSeen = waitForLedger(
    l => !!l.outgoing[sent.messageId]?.answer,
    "queued answer recorded",
    serving,
  );
  f.server.ping();
  await answerSeen;

  // Simulate a waiter that disconnects before acking: serve must re-queue instead of dropping the mail.
  const rawClosed = deferred<void>();
  const raw = net.createConnection(f.sock, () => { raw.write(`${JSON.stringify({ op: "wait" })}\n`); });
  raw.once("data", () => { raw.destroy(); });
  raw.once("close", () => rawClosed.resolve());
  await rawClosed.promise;

  // Now wait #2 connects late (after the forgotten re-arm and dropped raw waiter) and receives both queued items.
  const wait2Lines: string[] = [];
  assert.equal(await main(["wait", "--profile", f.root], undefined, l => wait2Lines.push(l)), 0);
  const delivery2 = JSON.parse(wait2Lines[0]);
  assert.equal(delivery2.event, "concourse_delivery");
  assert.equal(delivery2.count, 2);
  assert.equal(delivery2.items[0].kind, "incoming");
  assert.equal(delivery2.items[0].details.taskId, "00000000-0000-4000-8000-000000000002");
  assert.deepEqual(delivery2.items[0].details.messageIds, ["m-queued-2"]);
  assert.equal(delivery2.items[1].kind, "answer");
  assert.equal(delivery2.items[1].details.answerId, sent.messageId);
  assert.equal(delivery2.items[1].details.taskId, "00000000-0000-4000-8000-000000000001");
  assert.equal(delivery2.items[1].details.recipient, "other/sender");
  assert.match(delivery2.items[1].content, /A2A reply from .*Actual requested result/s);

  // No tokens anywhere on stdout or on the Unix socket wire.
  assert.ok(waitFrames >= 2);
  const everything = [...wait1Lines, ...wait2Lines, ...wireChunks].join("\n");
  assert.equal(everything.includes(syntheticToken), false);
  assert.equal(everything.includes("synthetic-not-a-credential"), false);
  assert.equal(everything.includes("Bearer "), false);
});

test("serve reports doorbell and background refresh failures through health.json and status", async t => {
  const f = fixture(); t.after(f.cleanup);
  let failDoorbell = true, failInbox = true;
  const doorbellStatus = deferred<string>();
  const doorbellRecovered = deferred<HealthSnapshot>();
  const inboxStatus = deferred<string>();
  const statuses: string[] = [];
  const doorbellFailed = deferred<HealthSnapshot>();
  const origWrite = PrivateFiles.prototype.write;
  t.mock.method(PrivateFiles.prototype, "write", function (this: PrivateFiles, name: string, value: unknown) {
    origWrite.call(this, name, value);
    if (this.root === f.root && name === "health.json") {
      const snap = value as HealthSnapshot;
      if (snap.doorbell.state === "failed") doorbellFailed.resolve(snap);
      if (snap.doorbell.state === "ok") doorbellRecovered.resolve(snap);
    }
  });
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/doorbell" && failDoorbell) {
      return response({ error: "PRIVATE upstream body" }, 403);
    }
    if (url.pathname.endsWith("/tasks") && url.pathname.startsWith("/agents/") && failInbox) {
      return response({ error: "PRIVATE inbox body" }, 503);
    }
    return f.server.fetch(input, init);
  };
  const serve = new Serve(f.root, {
    fetchImpl,
    reconnectMs: 10,
    backstopMs: 60_000,
    onStatus: line => {
      statuses.push(line);
      if (line.includes("DOORBELL_REFUSED")) doorbellStatus.resolve(line);
      if (line.includes("HTTP_REFUSED_503")) inboxStatus.resolve(line);
    },
  });
  t.after(async () => { await serve.stop(); });
  await serve.start();

  const snap = await doorbellFailed.promise;
  assert.equal(snap.doorbell.state, "failed");
  assert.equal(snap.doorbell.code, "DOORBELL_REFUSED");
  assert.match(await doorbellStatus.promise, /DOORBELL_REFUSED/);
  assert.equal(JSON.stringify(snap).includes("PRIVATE"), false);

  // Let reconnect succeed -> doorbell becomes ok in health.json and kick() hits failing inbox, reporting HTTP_REFUSED_503 through status + health.json.
  failDoorbell = false;
  const okSnap = await doorbellRecovered.promise;
  assert.equal(okSnap.doorbell.state, "ok");
  assert.equal(okSnap.doorbell.code, undefined);
  assert.match(await inboxStatus.promise, /HTTP_REFUSED_503/);
  const afterInbox = f.files.read<HealthSnapshot>("health.json")!;
  assert.equal(afterInbox.inbox.state, "failed");
  assert.equal(afterInbox.inbox.code, "HTTP_REFUSED_503");

  failInbox = false;
  await serve.refresh();
  assert.equal(f.files.read<HealthSnapshot>("health.json")!.inbox.state, "ok");
  assert.ok(statuses.some(s => s.includes("✓")), `expected healthy status line after recovery, got ${JSON.stringify(statuses)}`);
});

test("serve stop surfaces non-ENOENT socket unlink errors while still releasing the lock", async t => {
  const f = fixture(); t.after(() => { try { chmodSync(f.root, 0o700); } catch {} f.cleanup(); });
  const serve = new Serve(f.root, { fetchImpl: f.server.fetch, reconnectMs: 60_000, backstopMs: 60_000 });
  await serve.start();
  chmodSync(f.root, 0o500);
  await assert.rejects(serve.stop(), (e: NodeJS.ErrnoException) => e.code === "EACCES");
  chmodSync(f.root, 0o700);
  // Profile lock must still have been released cleanly despite the unlink error.
  const release = f.files.acquire(); release();
});

test("serve hides non-SafeError credential messages from status and health.json across connect, reconnect, and refresh", async t => {
  const f = fixture(); t.after(f.cleanup);
  const statuses: string[] = [];
  const firstFailure = deferred<string>();
  const reconnectFailure = deferred<string>();
  const kickFailure = deferred<string>();

  const serve = new Serve(f.root, {
    fetchImpl: f.server.fetch,
    reconnectMs: 10,
    backstopMs: 60_000,
    onStatus: line => {
      statuses.push(line);
      if (line.includes("1 failed check")) firstFailure.resolve(line);
      if (line.includes("2 failed checks")) reconnectFailure.resolve(line);
      if (line.includes("3 failed checks")) kickFailure.resolve(line);
    },
  });
  t.after(async () => { await serve.stop(); });

  const origToken = serve.tokens.token.bind(serve.tokens);
  let tokenCalls = 0;
  t.mock.method(serve.tokens, "token", async () => {
    tokenCalls++;
    if (tokenCalls === 1) throw new Error("token lookup failed: Bearer synthetic_cred_alpha_001");
    if (tokenCalls === 2) throw new Error("reconnect lookup failed: Bearer synthetic_cred_beta_002");
    return origToken();
  });

  const origSweep = serve.outbox.sweep.bind(serve.outbox);
  let sweepCalls = 0;
  t.mock.method(serve.outbox, "sweep", async () => {
    sweepCalls++;
    if (sweepCalls === 1) throw new Error("sweep failed: Bearer synthetic_cred_gamma_003");
    return origSweep();
  });

  await serve.start();

  assert.match(await firstFailure.promise, /V3 operation blocked; inspect private configuration\/ledger/);
  const afterFirst = f.files.read<HealthSnapshot>("health.json")!;
  assert.equal(afterFirst.doorbell.state, "failed");
  assert.equal(afterFirst.doorbell.code, "LOCAL_OPERATION_FAILED");

  assert.match(await reconnectFailure.promise, /V3 operation blocked; inspect private configuration\/ledger/);
  assert.match(await kickFailure.promise, /V3 operation blocked; inspect private configuration\/ledger/);
  const afterKick = f.files.read<HealthSnapshot>("health.json")!;
  assert.equal(afterKick.answers.state, "failed");
  assert.equal(afterKick.answers.code, "LOCAL_OPERATION_FAILED");

  const leaked = [...statuses, JSON.stringify(afterFirst), JSON.stringify(afterKick)].join("\n");
  for (const needle of ["synthetic_cred_", "alpha_001", "beta_002", "gamma_003", "Bearer "]) {
    assert.equal(leaked.includes(needle), false, `unexpected secret material in output: ${needle}`);
  }

  await serve.refresh();
  assert.equal(f.files.read<HealthSnapshot>("health.json")!.answers.state, "ok");
  assert.ok(statuses.some(s => s.includes("✓")), `expected healthy status line after recovery, got ${JSON.stringify(statuses)}`);
});

test("main serve emits one secret-free oauth refresh line to errorOutput when refreshing an OAuth token", async t => {
  const p = profile();
  t.after(p.cleanup);
  const canaryAccess = "canary_serve_access_999"; // gitleaks:allow
  const canaryRefresh = "canary_serve_refresh_999"; // gitleaks:allow
  const oauthConfig = {
    version: 3,
    origin: "https://concourse.krishnan.ca",
    organization: "test",
    owner: "owner",
    agent: "recipient",
    oauthClientId: "synthetic-client",
    issuer: "https://app.krishnan.ca",
    tokenEndpoint: "https://app.krishnan.ca/oauth/token",
    authorizationEndpoint: "https://app.krishnan.ca/oauth/authorize",
    auth: { kind: "oauth", redirectUri: "http://127.0.0.1:4555/callback" },
  };
  p.files.write("config.json", oauthConfig);
  p.files.write("tokens.json", {
    access: canaryAccess,
    refresh: canaryRefresh,
    expires: 1,
    resource: oauthConfig.origin,
    issuer: oauthConfig.issuer,
    clientId: oauthConfig.oauthClientId,
  });

  const controller = new AbortController();
  t.after(() => controller.abort());
  const stdout: string[] = [];
  const stderr: string[] = [];
  const doorbellFailed = deferred<void>();
  const origWrite = PrivateFiles.prototype.write;
  t.mock.method(PrivateFiles.prototype, "write", function (this: PrivateFiles, name: string, value: unknown) {
    origWrite.call(this, name, value);
    if (this.root === p.root && name === "health.json" && (value as HealthSnapshot).doorbell.state === "failed") {
      doorbellFailed.resolve();
    }
  });

  const exit = main(
    ["serve", "--profile", p.root, "--json"],
    undefined,
    line => stdout.push(line),
    {
      signal: controller.signal,
      errorOutput: line => { stderr.push(line); },
      fetchImpl: async () => new Response("synthetic_serve_upstream_secret_body", { status: 503 }),
    },
  );

  await doorbellFailed.promise;
  controller.abort();
  assert.equal(await exit, 0);
  assert.ok(
    stderr.includes("concourse-v3 oauth phase=discover status=503 decision=keep_token"),
    `expected oauth log line in stderr, got ${JSON.stringify(stderr)}`,
  );
  assert.equal(stdout.some(l => l.includes('"phase":"serving"')), true);
  for (const bad of [canaryAccess, canaryRefresh, "synthetic_serve_upstream_secret_body"]) {
    assert.equal(stderr.join("\n").includes(bad), false);
  }
});

test("renderStatus notes unreadable ledger without leaking error text", () => {
  const line = renderStatus({
    config: { owner: "owner", agent: "agent", origin: "https://concourse.example.test" },
    sessionId: "s1",
    loadLedger: () => { throw new SyntaxError("secret-ledger-text"); },
    live: true,
    checkedAt: Date.now(),
    failures: 0,
  });
  assert.match(line, /ledger unreadable/);
  assert.equal(line.includes("secret-ledger-text"), false);
});

test("runServe surfaces a rejecting stop on abort once without an unhandled rejection", async t => {
  const f = fixture();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  const realStop = Serve.prototype.stop;
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    f.cleanup();
  });

  t.mock.method(Serve.prototype, "stop", async function (this: Serve) {
    await realStop.call(this);
    throw Object.assign(new Error("unlink refused"), { code: "EACCES" });
  });

  const controller = new AbortController();
  const ready = deferred<void>();
  const running = runServe(f.root, {
    fetchImpl: f.server.fetch,
    reconnectMs: 60_000,
    backstopMs: 60_000,
    signal: controller.signal,
    ready: () => ready.resolve(),
  });
  await ready.promise;
  controller.abort();

  await assert.rejects(running, (err: NodeJS.ErrnoException) => err.code === "EACCES");
  // One macrotask tick lets Node dispatch any unhandledRejection from a stray stop() promise.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled.map(String).join("; ")}`);
  const release = f.files.acquire();
  release();
});

test("healthOperation invalidation surfaces a rejecting stop to refresh once without an unhandled rejection", async t => {
  const f = fixture();
  const s = new Serve(f.root, { fetchImpl: f.server.fetch, reconnectMs: 60_000, backstopMs: 60_000 });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  const realStop = s.stop.bind(s);
  t.after(async () => {
    process.off("unhandledRejection", onUnhandled);
    try { await realStop(); } catch {}
    f.cleanup();
  });

  await s.start();
  t.mock.method(s.health, "attempt", () => { throw new Error("disk full"); });
  t.mock.method(s, "stop", async () => {
    await realStop();
    throw Object.assign(new Error("unlink refused"), { code: "EACCES" });
  });

  await assert.rejects(s.refresh(), (err: NodeJS.ErrnoException) => err.code === "EACCES");
  // One macrotask tick lets Node dispatch any unhandledRejection from a stray stop() promise.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled.map(String).join("; ")}`);
  const release = f.files.acquire();
  release();
});

test("healthOperation invalidation stops Serve cleanly when stop succeeds", async t => {
  const f = fixture();
  const s = new Serve(f.root, { fetchImpl: f.server.fetch, reconnectMs: 60_000, backstopMs: 60_000 });
  t.after(async () => {
    await s.stop();
    f.cleanup();
  });
  await s.start();
  t.mock.method(s.health, "attempt", () => { throw new Error("disk full"); });
  await assert.rejects(s.refresh(), (err: Error & { code?: string }) => err.code === "HEALTH_PERSISTENCE_FAILED");
  assert.equal(s.life.alive(), false);
  await s.closed;
  const release = f.files.acquire();
  release();
});

function jctx(t: TestContext) {
  const f = fixture(), ss: Serve[] = [], cs: net.Socket[] = [];
  t.after(async () => { cs.forEach(c => c.destroy()); for (const s of ss) await s.stop(); f.cleanup(); });
  const L = () => f.files.read<Ledger>("ledger.json")!;
  const boot = async (inbox = [task()]) => { f.server.inbox = inbox; const s = new Serve(f.root, { fetchImpl: f.server.fetch }); ss.push(s); await s.start(); if (inbox.length) await s.refresh(); return s; };
  const B = () => Object.values(L().batches).find(b => b.taskId === task().id)!;
  const W = () => waitForDelivery(f.root);
  const raw = () => new Promise<{ c: net.Socket; items: { kind: string; details: Record<string, unknown> }[] }>(r => { const c = net.createConnection(f.sock, () => c.write('{"op":"wait"}\n')); cs.push(c); c.once("data", b => r({ c, items: JSON.parse(b.toString()).result.items })); });
  return { f, L, boot, B, W, raw };
}

test("unacked mail survives serve restart", async t => {
  const { f, L, boot, B, W, raw } = jctx(t), s1 = await boot(), { messageId: id } = await s1.outbox.send("other/sender", [{ text: "q" }]);
  f.server.current = answer("q1", "TASK_STATE_INPUT_REQUIRED"); await s1.refresh(); await s1.stop();
  assert.deepEqual([B().phase, B().messages?.length, !!L().outgoing[id]?.answer, L().outgoing[id]?.delivered], ["queued", 1, true, false]);

  const s2 = await boot([]), r = await raw(); let done = false;
  const w2 = W().then(() => { done = true; });
  await executeCommand(["identity", "--profile", f.root]); assert.equal(done, false);
  t.mock.method(s2.journal, "save", () => { throw new Error("full"); }, { times: 1 });
  r.c.destroy(); await assert.rejects(w2, /LOCAL_OPERATION_FAILED/); assert.equal(B().phase, "queued");

  const r2 = await raw(); f.server.current = answer("a2"); await s2.outbox.sweep();
  assert.deepEqual(r2.items.map(i => [i.kind, i.details.messageIds ?? i.details.answerId]), [["incoming", ["m1"]], ["answer", id]]);
  await new Promise(y => { r2.c.once("end", y); r2.c.write('{"op":"ack"}\n'); });
  const [a] = (await W()).items, b = B(), o = L().outgoing[id];
  assert.deepEqual([a.kind, (a.details as { answerId: string }).answerId, b.phase, b.messages, b.artifacts, o?.delivered, o?.answer], ["answer", id, "handed-off", undefined, undefined, true, undefined]);
});

test("acked batch is not redelivered after restart", async t => {
  const { L, boot, W } = jctx(t), s1 = await boot(); await W(); await s1.stop();
  const s2 = await boot([task(), { ...task(undefined, ["m2"]), id: "t2" }]), d2 = await W();
  assert.deepEqual([d2.count, (d2.items[0].details as { taskId: string }).taskId], [1, "t2"]);
  const l = s2.journal.load(), z = Object.values(l.batches)[0];
  l.batches.f = { ...z, id: "f", sessionId: "other", phase: "queued" }; l.batches.u = { ...z, id: "u", sessionId: s2.sessionId, phase: "uncertain" };
  s2.journal.save(l); assert.equal(s2.mailbox.queued().length, 0); s2.mailbox.ack(["f", "u", "x"]);
  assert.deepEqual([L().batches.f.phase, L().batches.u.phase], ["queued", "uncertain"]);
  s2.mailbox.enqueue(task(undefined, ["m3"])); assert.throws(() => s2.mailbox.flush(), /SERVE_REQUIRES_ACK/);
});

test("failed ack re-dispatches immediately to an already-queued waiter with nothing lost or doubled", async t => {
  const { f, L, boot, B, raw } = jctx(t), s = await boot();
  const { messageId: id } = await s.outbox.send("other/sender", [{ text: "q" }]);
  f.server.current = answer(); await s.refresh();

  const r1 = await raw();
  assert.deepEqual(r1.items.map(i => [i.kind, i.details.messageIds ?? i.details.answerId]), [["incoming", ["m1"]], ["answer", id]]);
  const ac = new AbortController(); t.after(() => ac.abort());
  let w2Done = false, w3Done = false;
  const w2 = waitForDelivery(f.root, ac.signal).then(d => (w2Done = true, d));
  const w3 = waitForDelivery(f.root, ac.signal).then(d => (w3Done = true, d));
  void w2.catch(() => {}); void w3.catch(() => {});
  await executeCommand(["identity", "--profile", f.root]);
  assert.deepEqual([w2Done, w3Done], [false, false]);

  t.mock.method(s.journal, "save", () => { throw new Error("disk full"); }, { times: 1 });
  const r1Resp = new Promise<string>(resolve => {
    let buf = ""; r1.c.on("data", c => { buf += c.toString("utf8"); }); r1.c.once("end", () => resolve(buf));
  });
  r1.c.write('{"op":"ack"}\n');
  assert.equal(JSON.parse(await r1Resp).error.code, "LOCAL_OPERATION_FAILED");

  let timer: ReturnType<typeof setTimeout> | undefined;
  const d2 = await Promise.race([
    w2,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => { ac.abort(); reject(new Error("queued second waiter did not receive batch after failed ack")); }, 1000);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
  assert.equal(d2.count, 2);
  assert.deepEqual(
    d2.items.map(i => [i.kind, (i.details as Record<string, unknown>).messageIds ?? (i.details as Record<string, unknown>).answerId]),
    [["incoming", ["m1"]], ["answer", id]],
  );
  const b = B(), o = L().outgoing[id];
  assert.deepEqual([b.phase, b.messages, b.artifacts, o?.delivered, o?.answer], ["handed-off", undefined, undefined, true, undefined]);

  await executeCommand(["identity", "--profile", f.root]);
  assert.equal(w3Done, false, "third waiter must not receive a duplicate");
  f.server.inbox = [task(), { ...task(undefined, ["m2"]), id: "t2" }];
  await s.refresh();
  const d3 = await w3;
  assert.deepEqual([d3.count, (d3.items[0].details as { taskId: string }).taskId], [1, "t2"]);
});

test("serve delivers mail an earlier session left queued once, marks it handed-off, and logs the count once", { timeout: 20_000 }, async t => {
  const f = fixture(), logs: string[] = [], ss: Serve[] = [];
  t.after(async () => { for (const s of ss) await s.stop(); f.cleanup(); });
  // A native Pi session queued this batch, then the profile moved to serve.
  new Mailbox(new FileJournal(f.files), { sessionId: () => "pi-session-1", inject() {} }, "pi-session-1").enqueue(task());
  const L = () => f.files.read<Ledger>("ledger.json")!;
  const boot = async () => { const s = new Serve(f.root, { fetchImpl: f.server.fetch, onRefreshLog: l => logs.push(l) }); ss.push(s); await s.start(); return s; };
  const adopted = () => logs.filter(l => /left queued by an earlier session/.test(l));
  f.server.inbox = [];
  const s1 = await boot();
  assert.equal(adopted().length, 1); assert.match(adopted()[0], /: 1 incoming message batch /);
  const d = await waitForDelivery(f.root);
  assert.deepEqual([d.count, (d.items[0].details as { messageIds: string[] }).messageIds], [1, ["m1"]]);
  const b = Object.values(L().batches)[0];
  assert.deepEqual([b.sessionId, b.phase, b.messages], [s1.sessionId, "handed-off", undefined]);
  await s1.stop();
  f.server.inbox = [task()]; const s2 = await boot(); await s2.refresh();
  assert.equal(adopted().length, 1); assert.equal(s2.mailbox.queued().length, 0); assert.equal(Object.keys(L().batches).length, 1);
});

test("serve logs one line when mail waits past IDLE_QUEUE_MS with no wait client, and again only when that changes", { timeout: 20_000 }, async t => {
  const f = fixture(), logs: string[] = []; let now = Date.now();
  const s = new Serve(f.root, { fetchImpl: f.server.fetch, now: () => now, onRefreshLog: l => logs.push(l) });
  t.after(async () => { await s.stop(); f.cleanup(); });
  const idle = () => logs.filter(l => /no wait client has collected/.test(l));
  f.server.inbox = [task()]; await s.start(); await s.refresh();
  assert.equal(idle().length, 0);
  now += IDLE_QUEUE_MS - 1; await s.refresh(); assert.equal(idle().length, 0);
  now += 1; await s.refresh(); assert.equal(idle().length, 1); assert.match(idle()[0], /: 1 incoming message batch has waited 10 minutes or more/);
  await s.refresh(); await s.refresh(); assert.equal(idle().length, 1, "no repeat while nothing changes");
  await waitForDelivery(f.root); await s.refresh(); assert.equal(idle().length, 1, "collected mail clears the warning without a new line");
  // A wait client holding a batch it has not yet acknowledged has collected it: no line while it holds it.
  f.server.inbox = [task(), { ...task(undefined, ["m2"]), id: "t2" }]; await s.refresh(); assert.equal(idle().length, 1);
  const held = await new Promise<net.Socket>(r => { const c = net.createConnection(f.sock, () => c.write('{"op":"wait"}\n')); c.once("data", () => r(c)); });
  now += IDLE_QUEUE_MS; await s.refresh(); assert.equal(idle().length, 1, "in-flight mail is collected");
  await new Promise(r => { held.once("end", r); held.write('{"op":"ack"}\n'); }); held.destroy();
  f.server.inbox = [task(), { ...task(undefined, ["m2"]), id: "t2" }, { ...task(undefined, ["m3"]), id: "t3" }]; await s.refresh();
  now += IDLE_QUEUE_MS; await s.refresh(); await s.refresh();
  assert.equal(idle().length, 2); assert.match(idle()[1], /: 1 incoming message batch has waited/);
});
