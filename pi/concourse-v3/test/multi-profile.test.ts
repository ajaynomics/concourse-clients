import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { install } from "../index.ts";
import { FileJournal, PrivateFiles } from "../src/storage.ts";
import { Mailbox } from "../src/delivery.ts";
import type { Config } from "../src/auth.ts";
import type { Fetch } from "../src/http.ts";
import { config as base, deferred, response, task } from "./helpers.ts";

// Fake Pi and fake HTTP only: two synthetic personal servers, no network, no model.
const alpha: Config = { ...base, origin: "https://alpha.invalid", organization: "team-alpha", owner: "owner", agent: "reviews" };
const beta: Config = { ...base, origin: "https://beta.invalid", organization: "team-beta", owner: "writer", agent: "notes" };

class Server {
  readonly config: Config;
  readonly taskId: string;
  calls: { method: string; path: string }[] = []; failure?: number; doorbell: "open" | "drop" = "open"; hold?: Promise<void>; reached = deferred<void>();
  constructor(config: Config, taskId: string) {
    this.config = config;
    this.taskId = taskId;
  }
  fetch: Fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input)), method = (init.method ?? "GET").toUpperCase();
    this.calls.push({ method, path: url.pathname });
    if (this.failure) return response({}, this.failure);
    const c = this.config;
    if (url.pathname === "/api/identity") return response({ release_line: 3, organization: c.organization, owner: c.owner, handle: c.agent, oauth_client_id: c.oauthClientId, agent_id: 1, network_agent: "concourse/network-1" });
    if (url.pathname === "/api/doorbell") {
      if (this.doorbell === "drop") throw new Error("synthetic disconnect");
      const session = new Headers(init.headers).get("Concourse-Session-Id");
      let closed = false;
      return new Response(new ReadableStream({
        start: s => {
          s.enqueue(new TextEncoder().encode(`event: ready\ndata: ${JSON.stringify({ release_line: 3, sessionId: session, connectionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" })}\n\n`));
          init.signal?.addEventListener("abort", () => { if (!closed) { closed = true; s.close(); } }, { once: true });
        },
        cancel: () => { closed = true; },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    if (url.pathname === "/agents/1/tasks") return response({ tasks: url.searchParams.get("pageToken") ? [] : [{ ...task(), id: this.taskId }], nextPageToken: "" });
    if (method === "GET" && url.pathname === "/api/tasks") {
      assert.equal(url.searchParams.get("idPrefix"), "000000");
      assert.equal(url.searchParams.get("pageSize"), "50");
      return response({ idPrefix: "000000", tasks: [{ id: this.taskId, peer: "other/sender", state: "TASK_STATE_SUBMITTED", lastMessageAt: null }], nextPageToken: "", pageSize: 50 });
    }
    if (method === "PATCH" && url.pathname === `/tasks/${this.taskId}`) {
      this.reached.resolve(); await this.hold;
      return response({ ...task(JSON.parse(String(init.body)).state), id: this.taskId });
    }
    throw new Error(`UNSUPPORTED ${method} ${url.pathname}`);
  };
}

function profileDir(root: string, name: string, config: Config) {
  const dir = join(root, "concourse-v3", name); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files = new PrivateFiles(dir);
  files.write("config.json", config);
  files.write("tokens.json", { access: "synthetic", expires: Date.now() + 3600000, resource: config.origin, clientId: config.oauthClientId, issuer: config.issuer });
  files.close(); return join(dir, "config.json");
}

function session(flag: string, servers: Server[], signal: AbortSignal, idle = true) {
  const tools = new Map<string, any>(), handlers = new Map<string, any>(); let command: any;
  const sent: { message: any; options: any }[] = [], statuses = new Map<string, string>(), notes: string[] = [];
  const waiters = new Set<() => void>();
  const notifyWaiters = () => { for (const wake of [...waiters]) wake(); };
  const ctx = {
    isIdle: () => idle,
    sessionManager: { getSessionId: () => "session1" },
    ui: {
      setStatus: (k: string, v: string) => { statuses.set(k, v); notifyWaiters(); },
      notify: (m: string) => { notes.push(m); notifyWaiters(); },
    },
  };
  const pi = {
    registerFlag() {}, getFlag: () => flag, getActiveTools: () => [], registerMessageRenderer() {},
    on: (e: string, h: unknown) => handlers.set(e, h), registerCommand: (_n: string, c: unknown) => { command = c; },
    registerTool: (t: { name: string }) => tools.set(t.name, t),
    sendMessage: (message: unknown, options: unknown) => { sent.push({ message, options }); notifyWaiters(); },
  } as unknown as ExtensionAPI;
  const route: Fetch = (input, init) => servers.find(s => new URL(input instanceof Request ? input.url : String(input)).origin === s.config.origin)!.fetch(input, init);
  install(pi, route);
  const waitUntil = (done: () => boolean, label: string) => done() ? Promise.resolve() : new Promise<void>((resolve, reject) => {
    const onAbort = () => { waiters.delete(check); reject(new Error(`timed out waiting for ${label}`)); };
    const check = () => { if (!done()) return; signal.removeEventListener("abort", onAbort); waiters.delete(check); resolve(); };
    signal.addEventListener("abort", onAbort, { once: true });
    waiters.add(check);
  });
  return { sent, statuses, notes, waitUntil,
    start: () => handlers.get("session_start")({}, ctx) as Promise<void>,
    emit: (event: string) => handlers.get(event)({}, ctx),
    stop: () => handlers.get("session_shutdown")() as Promise<void>,
    tool: (name: string, p: object) => tools.get(`concourse_v3_${name}`).execute("call", p, undefined, undefined, ctx),
    command: (args: string) => command.handler(args, ctx) as Promise<void> };
}

function fixture(t: { after(fn: () => unknown): void; signal: AbortSignal }, idle = true) {
  const root = mkdtempSync(join(tmpdir(), "concourse-v3-multi-")), a = new Server(alpha, "00000000-0000-4000-8000-00000000000a"), b = new Server(beta, "00000000-0000-4000-8000-00000000000b");
  const paths = { a: profileDir(root, "reviews", alpha), b: profileDir(root, "notes", beta) };
  const s = session(`${paths.a},${paths.b}`, [a, b], t.signal, idle);
  const ledger = (p: string) => { const files = new PrivateFiles(join(p, "..")); try { return new FileJournal(files).load(); } finally { files.close(); } };
  t.after(async () => { await s.stop(); rmSync(root, { recursive: true, force: true }); });
  return { root, a, b, paths, s, ledger };
}

test("two profiles: mail from each arrives labelled through normal follow-up, with one footer key per profile", async t => {
  const f = fixture(t); await f.s.start();
  await f.s.waitUntil(() => f.s.sent.length === 2, "two profile messages delivered");
  const byProfile = Object.fromEntries(f.s.sent.map(x => [x.message.details.profile, x]));
  assert.match(byProfile["alpha.invalid/owner/reviews"].message.content, /^\[alpha\.invalid · owner\/reviews\] A2A message from[^\n]*00000000-0000-4000-8000-00000000000a/);
  assert.match(byProfile["beta.invalid/writer/notes"].message.content, /^\[beta\.invalid · writer\/notes\] A2A message from[^\n]*00000000-0000-4000-8000-00000000000b/);
  for (const x of f.s.sent) assert.deepEqual(x.options, { triggerTurn: true, deliverAs: "followUp" });
  await f.s.waitUntil(() => [...f.s.statuses.values()].every(v => v.includes("checked")) && f.s.statuses.size === 2, "both profile statuses checked");
  assert.match(f.s.statuses.get("concourse-v3")!, /owner\/reviews @ alpha\.invalid/);
  assert.match(f.s.statuses.get("concourse-v3:2")!, /writer\/notes @ beta\.invalid/);
});

test("find_task requires an explicit profile when several are loaded and queries only that profile", async t => {
  const f = fixture(t); await f.s.start();
  await f.s.waitUntil(() => f.s.statuses.size === 2 && [...f.s.statuses.values()].every(v => v.includes("checked")), "both profile statuses checked");
  const before = [f.a.calls.length, f.b.calls.length];
  await assert.rejects(f.s.tool("find_task", { prefix: "000000" }), /PROFILE_REQUIRED/);
  await assert.rejects(f.s.tool("find_task", { prefix: "000000", profile: "elsewhere.invalid/x/y" }), /PROFILE_UNKNOWN/);
  await assert.rejects(f.s.tool("find_task", { prefix: "00000", profile: "beta.invalid/writer/notes" }), /INVALID_TASK_PREFIX/);
  assert.deepEqual([f.a.calls.length, f.b.calls.length], before);
  const result = await f.s.tool("find_task", { prefix: "000000", profile: "beta.invalid/writer/notes" });
  assert.deepEqual(result.structuredContent.result, {
    idPrefix: "000000", collision: false,
    tasks: [{ id: f.b.taskId, peer: "other/sender", state: "TASK_STATE_SUBMITTED", lastMessageAt: null }],
  });
  assert.equal(f.a.calls.length, before[0]);
  assert.deepEqual(f.b.calls.slice(before[1]), [{ method: "GET", path: "/api/identity" }, { method: "GET", path: "/api/tasks" }]);
});

test("two profiles: a reply goes back only to the originating server; a different or missing profile writes nothing", async t => {
  const f = fixture(t); await f.s.start(); await f.s.waitUntil(() => f.s.sent.length === 2, "two profile messages delivered");
  await assert.rejects(f.s.tool("reply", { task_id: "00000000-0000-4000-8000-00000000000b", state: "TASK_STATE_COMPLETED", parts: [{ text: "x" }], profile: "alpha.invalid/owner/reviews" }), /REPLY_PROFILE_MISMATCH/);
  await assert.rejects(f.s.tool("send", { to: "other/peer", parts: [{ text: "x" }] }), /PROFILE_REQUIRED/);
  await assert.rejects(f.s.tool("send", { to: "other/peer", parts: [{ text: "x" }], profile: "elsewhere.invalid/x/y" }), /PROFILE_UNKNOWN/);
  await assert.rejects(f.s.tool("reply", { task_id: "never-received", state: "TASK_STATE_COMPLETED", parts: [{ text: "x" }] }), /FULL_TASK_ID_REQUIRED/);
  await assert.rejects(f.s.tool("reply", { task_id: "00000000-0000-4000-8000-0000000000ff", state: "TASK_STATE_COMPLETED", parts: [{ text: "x" }] }), /PROFILE_REQUIRED/);
  for (const p of [f.paths.a, f.paths.b]) { const l = f.ledger(p); assert.equal(l.replies, undefined); assert.deepEqual(l.outgoing, {}); }
  assert.equal([...f.a.calls, ...f.b.calls].filter(c => c.method !== "GET").length, 0);

  await f.s.tool("reply", { task_id: "00000000-0000-4000-8000-00000000000b", state: "TASK_STATE_COMPLETED", parts: [{ text: "done" }] });
  assert.deepEqual(f.b.calls.filter(c => c.method === "PATCH"), [{ method: "PATCH", path: "/tasks/00000000-0000-4000-8000-00000000000b" }]);
  assert.equal(f.a.calls.filter(c => c.method === "PATCH").length, 0);
  assert.equal(Object.values(f.ledger(f.paths.b).replies!)[0].phase, "accepted");
  assert.equal(f.ledger(f.paths.a).replies, undefined);
});

for (const failure of [401, 503, "disconnect"] as const) {
  test(`failure isolation: a profile ${failure === "disconnect" ? "losing its doorbell" : `returning ${failure}`} does not block the other`, async t => {
    const f = fixture(t);
    if (failure === "disconnect") f.b.doorbell = "drop"; else f.b.failure = failure;
    await f.s.start();
    await f.s.waitUntil(() => f.s.sent.length === 1, "healthy profile message delivered");
    assert.equal(f.s.sent[0].message.details.profile, "alpha.invalid/owner/reviews");
    if (failure !== "disconnect") {
      await f.s.waitUntil(() => /⚠/.test(f.s.statuses.get("concourse-v3:2") ?? ""), "failing profile warning status");
      await f.s.command("refresh");
      assert.ok(f.s.notes.some(n => n.startsWith("[beta.invalid · writer/notes] HTTP_REFUSED")));
      assert.equal(f.s.sent.length, 1);
    } else {
      await f.s.tool("check", { profile: "beta.invalid/writer/notes" });
      await f.s.waitUntil(() => f.s.sent.length === 2, "second profile message delivered after check");
    }
    assert.match(f.s.statuses.get("concourse-v3")!, /✓ owner\/reviews/);
  });
}

test("locks: a second session cannot take held profiles; shutdown releases every lock and fences late writes", async t => {
  const f = fixture(t); await f.s.start(); await f.s.waitUntil(() => f.s.sent.length === 2, "two profile messages delivered");
  const other = session(`${f.paths.a},${f.paths.b}`, [f.a, f.b], t.signal); await other.start();
  assert.equal(other.notes.length, 2); await assert.rejects(other.tool("check", {}), /V3_NOT_CONNECTED/);

  const hold = deferred<void>(); f.b.hold = hold.promise;
  const reply = f.s.tool("reply", { task_id: "00000000-0000-4000-8000-00000000000b", state: "TASK_STATE_WORKING" }).catch((e: Error) => e);
  await f.b.reached.promise;
  const stopped = f.s.stop(); hold.resolve(); await stopped; await reply;
  assert.equal(Object.values(f.ledger(f.paths.b).replies!)[0].phase, "prepared", "no late write after release");
  for (const p of [f.paths.a, f.paths.b]) { const files = new PrivateFiles(join(p, "..")); files.acquire()(); files.close(); }
});

test("LEGACY staging and subdomains, the default profile and duplicate identities are refused; other profiles still load", async t => {
  const root = mkdtempSync(join(tmpdir(), "concourse-v3-refuse-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const good = new Server(alpha, "00000000-0000-4000-8000-00000000000a");
  const refused = [
    profileDir(root, "staging", { ...alpha, origin: "https://concourse.example.com" }),
    profileDir(root, "default", { ...alpha, agent: "other" }),
    profileDir(root, "staging-subdomain", { ...alpha, origin: "https://nested.concourse.example.com", organization: "legacy", agent: "third" }),
  ];
  const s = session([profileDir(root, "good", alpha), ...refused, profileDir(root, "copy", alpha)].join(","), [good], t.signal);
  t.after(() => s.stop());
  await s.start(); await s.waitUntil(() => s.sent.length === 1, "good profile message delivered");
  assert.deepEqual(s.notes, ["LEGACY_PROFILE_REFUSED", "LEGACY_PROFILE_REFUSED", "LEGACY_PROFILE_REFUSED", "DUPLICATE_PROFILE_IDENTITY"]);
  // A lone remaining profile behaves exactly as a single profile: no label, no profile detail.
  assert.match(s.sent[0].message.content, /^A2A message from/); assert.equal(s.sent[0].message.details.profile, undefined);
  for (const p of refused) { const files = new PrivateFiles(join(p, "..")); files.acquire()(); files.close(); }
});

test("fresh V3 known-organization profile receives normal follow-up and replies on its own authenticated route", async t => {
  const root = mkdtempSync(join(tmpdir(), "concourse-v3-team-"));
  const config: Config = { ...base, origin: "https://concourse.krishnan.ca", organization: "legacy", owner: "owner", agent: "operator" };
  const server = new Server(config, "00000000-0000-4000-8000-0000000000e0"), path = profileDir(root, "operator", config);
  const s = session(path, [server], t.signal);
  t.after(async () => { await s.stop(); rmSync(root, { recursive: true, force: true }); });
  await s.start(); await s.waitUntil(() => s.sent.length === 1, "operator profile message delivered");
  assert.deepEqual(s.notes, []);
  assert.deepEqual(s.sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
  await s.waitUntil(() => s.statuses.get("concourse-v3")?.includes("✓ owner/operator") === true, "operator status ready");
  await s.tool("reply", { task_id: "00000000-0000-4000-8000-0000000000e0", state: "TASK_STATE_COMPLETED", parts: [{ text: "synthetic reply" }] });
  assert.deepEqual(server.calls.filter(c => c.method === "PATCH"), [{ method: "PATCH", path: "/tasks/00000000-0000-4000-8000-0000000000e0" }]);
});

// Loaded through index.ts, so the agent_start and agent_end wiring is what decides the mode.
test("busy session: mail mid-run is a steer, mail after agent_end is a follow-up", async t => {
  const f = fixture(t, false);
  f.a.doorbell = "drop"; f.b.doorbell = "drop";
  await f.s.start();
  assert.equal(f.s.sent.length, 0);
  f.s.emit("agent_start");
  await f.s.tool("check", { profile: "alpha.invalid/owner/reviews" });
  await f.s.waitUntil(() => f.s.sent.length === 1, "mid-run message delivered");
  assert.deepEqual(f.s.sent[0].options, { triggerTurn: true, deliverAs: "steer" });
  f.s.emit("agent_end");
  await f.s.tool("check", { profile: "beta.invalid/writer/notes" });
  await f.s.waitUntil(() => f.s.sent.length === 2, "after-end message delivered");
  assert.deepEqual(f.s.sent[1].options, { triggerTurn: true, deliverAs: "followUp" });
});

test("a Pi session delivers mail a serve session left queued on its profile once, and says how many", { timeout: 20_000 }, async t => {
  const f = fixture(t), orphan = "00000000-0000-4000-8000-0000000000c1";
  // serve names its session after the profile folder; the profile then moved to this Pi session.
  const files = new PrivateFiles(join(f.paths.a, ".."));
  try { new Mailbox(new FileJournal(files), { sessionId: () => "reviews", inject() {} }, "reviews").enqueue({ ...task(), id: orphan }); } finally { files.close(); }
  await f.s.start();
  await f.s.waitUntil(() => f.s.sent.length === 3, "the orphan and both profiles' new mail delivered");
  assert.equal(f.s.sent.filter(x => x.message.details.taskId === orphan).length, 1);
  const notes = f.s.notes.filter(n => /left queued by an earlier session/.test(n));
  assert.equal(notes.length, 1); assert.match(notes[0], /: 1 incoming message batch /);
  const b = Object.values(f.ledger(f.paths.a).batches).find(x => x.taskId === orphan)!;
  assert.deepEqual([b.sessionId, b.phase, b.messages], ["session1", "handed-off", undefined]);
});
