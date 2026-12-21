import { readFileSync as rd } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { CommandError, executeSessionAction as run } from "../src/commands.ts";
import { SafeError } from "../src/http.ts";
import { Replies } from "../src/replies.ts";
import { Runtime } from "../src/runtime.ts";
import { Serve } from "../src/serve.ts";
import { attention, statusLine } from "../src/status.ts";
import { emptyLedger } from "../src/storage.ts";
import type { ReplyIntent } from "../src/types.ts";
import { config, deferred, Memory, profile, task } from "./helpers.ts";
import { syntheticToken as tok, WireFixture } from "./sdk-seams-fixture-20261012.ts";

const T = task().id, O = T.replace(/1$/, "2"), W = "TASK_STATE_WORKING", T1 = "1970-01-01T00:01:00.000Z";
const no = () => {}, out = (text: string) => ({ state: W, parts: [{ text }] });
const eq = (a: unknown, b: unknown) => assert.deepEqual(a, b), rej = assert.rejects;
const wb = <V>(p: Promise<V>, l: string, ms = 1500): Promise<V> => {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<never>((_, r) => { t = setTimeout(() => r(new Error(`timeout ${ms}ms: ${l}`)), ms); })]).finally(() => clearTimeout(t));
};
const se = (n?: number, u = !n) => new SafeError(n ? `H${n}` : "TO", u, n);
const st = (r: ReplyIntent) => [r.phase, r.outcome !== undefined, r.settled_at];
const rec = (id: string, phase: ReplyIntent["phase"], idSent?: boolean, taskId = T): ReplyIntent =>
  ({ id, taskId, outcome: out(id), phase, ...(idSent ? { idSent } : {}) });

function fx() {
  const j = new Memory(), calls: string[] = [], seen = new Set<string>();
  const s = { err: undefined as ((id: string) => unknown) | undefined, now: 0 };
  const c = { reply: async (id: string, o: { state: string }, _?: unknown, m?: string) => {
    const k = `${id}:${m ?? calls.length}`; calls.push(k); const e = s.err?.(id);
    if (!e || e === "to") seen.add(k);
    if (e) throw e === "to" ? se() : e;
    return { ...task(o.state), id };
  } };
  return { j, c, r: new Replies(j, c, no, () => s.now), calls, seen, s, by: (id: string) => j.value.replies![id], ids: () => Object.keys(j.value.replies!) };
}

test("reconcile resends messageId, strips outcome on settle, holds 5xx/401/403/429, fences task", async () => {
  const { r, s, by, ids, calls, seen, j, c } = fx();
  s.err = () => "to"; await rej(r.send(T, out("hi")), /REPLY_UNCONFIRMED/);
  const [id] = ids(), fn = (e: unknown) => e instanceof SafeError && e.code === "REPLY_UNCERTAIN_PENDING" && !e.uncertain && e.details.replyId === id;
  eq([st(by(id)), by(id).idSent], [["uncertain", true, undefined], true]);
  s.err = t => t === T ? se(503, false) : undefined;
  await rej(r.send(T, out("2")), fn); eq([calls, ids(), st(by(id))], [[`${T}:${id}`, `${T}:${id}`], [id], ["uncertain", true, undefined]]);
  await rej(run({ client: c as never, journal: j as never, guard: no }, "reply", { "task-id": T }, out("3")), e => e instanceof CommandError && fn(e));
  await r.send(O, out("ok"));
  s.err = undefined; s.now = 6e4; await r.send(T, out("2"));
  eq([calls.at(-2), seen.size, st(by(id))], [`${T}:${id}`, 3, ["accepted", false, T1]]);
  s.now = 0; s.err = () => se(503, true); await rej(r.send(O, { state: W }), /REPLY_UNCONFIRMED/);
  const sid = ids().at(-1)!;
  for (const e of [se(401), se(403), se(429), se(502, false), se()]) { s.err = () => e; await r.reconcile(O); eq(st(by(sid)), ["uncertain", true, undefined]); }
  s.err = () => se(422); s.now = 6e4; eq([await r.reconcile(O), st(by(sid))], [true, ["refused", false, T1]]);
});

test("legacy replies become unknown without outcome, stay kept, count apart, no fence", async () => {
  const { r, s, by, calls, j } = fx(); s.now = 6e4;
  j.value.replies = { p: rec("p", "prepared"), u: rec("u", "uncertain"), b: { id: "b", taskId: T, phase: "uncertain" } as ReplyIntent };
  eq([await r.reconcile(), calls.length], [true, 0]);
  for (const id of ["p", "u", "b"]) eq(st(by(id)), ["unknown", false, T1]);
  const a = attention(j.load(), "s1"), ln = statusLine({ handle: "a/b", host: "h", live: true, failures: 0 }, a);
  eq([a, /unknown|unconfirmed/.test(ln)], [{ mail: 0, unconfirmed: 0, blocked: 0 }, false]);
  await r.send(T, out("f")); j.value.replies!.o = rec("o", "uncertain", false, O);
  await r.send(O, out("n")); eq([st(by("o")), calls.length], [["unknown", false, T1], 2]);
});

test("Runtime and Serve startup reconcile", async () => {
  for (const [k, p1, p2] of [["rt", "prepared", "uncertain"], ["sv", "uncertain", "prepared"]] as const) {
    const p = profile(), srv = new WireFixture(), ok = deferred<void>(), l = `${k}l`, f = p.files; srv.inbox = [];
    f.write("config.json", config); f.write("tokens.json", { access: tok, expires: 9e12, resource: config.origin, issuer: config.issuer, clientId: config.oauthClientId });
    f.write("ledger.json", { ...emptyLedger(), replies: { [k]: rec(k, p1, true), [l]: rec(l, p2) } });
    const on = (s?: string) => s?.includes("checked") && !s.includes("unconfirmed") && ok.resolve();
    const inst = k === "rt"
      ? new Runtime({ fetchImpl: srv.fetch, current: () => true, labelled: () => false, handOff: no }, { sessionManager: { getSessionId: () => "s1" }, ui: { setStatus: (_: string, s?: string) => on(s), notify: no } } as never, f, config, "k")
      : new Serve(p.root, { fetchImpl: srv.fetch, now: () => 6e4, onStatus: on });
    try {
      await inst.start(); await wb(srv.signal("reply:confirmed").promise, `${k} reconcile`); await wb(ok.promise, `${k} status`);
      const a = inst.journal.load().replies!, x = a[k], y = a[l];
      eq([x.phase, x.outcome, y.phase, y.outcome, !!(x.settled_at && y.settled_at), srv.calls.find(c => c.method === "PATCH")!.body.message.messageId], ["accepted", undefined, "unknown", undefined, true, k]);
      inst.journal.save({ ...inst.journal.load(), replies: { x: rec("x", "uncertain", true) } });
      eq(await inst.replies.reconcile(undefined, false), false);
    } finally { await inst.stop(); p.cleanup(); }
  }
});

function boot(k: "rt" | "sv", l: ReturnType<typeof emptyLedger>, onS: (s: string) => void) {
  const p = profile(), s = new WireFixture(), logs: string[] = [], pf = p.files, pr = Object.getPrototypeOf(pf), ow = pr.write; let w = 0;
  pf.write("config.json", config); pf.write("ledger.json", l); pf.write("tokens.json", { access: tok, expires: 9e12, resource: config.origin, issuer: config.issuer, clientId: config.oauthClientId });
  pr.write = function (n: string, v: unknown) { if (n === "ledger.json") w++; return ow.call(this, n, v); };
  const f: typeof s.fetch = async (i, o = {}) => `${i}`.includes("/agents/1/tasks") ? (s.calls.push({ url: `${i}`, method: "GET", headers: {} as Headers }), Response.json({ tasks: [], nextPageToken: "", pageSize: 50 })) : s.fetch(i, o);
  const i = k === "rt" ? new Runtime({ fetchImpl: f, current: () => true, labelled: () => false, handOff: no }, { sessionManager: { getSessionId: () => "s1" }, ui: { setStatus: (_: string, x?: string) => x && onS(x), notify: (m: string) => logs.push(m) } } as never, pf, config, "k") : new Serve(p.root, { fetchImpl: f, now: () => 6e4, onStatus: onS, onRefreshLog: m => logs.push(m) });
  return { i, s, c: s.calls, logs, lp: `${p.root}/ledger.json`, w: () => w, close: async () => { pr.write = ow; await i.stop(); p.cleanup(); } };
}

const U = "uncertain" as const, K = "unknown" as const, js = JSON.stringify, d = deferred, keys = Object.keys;
const unk = (m: Record<string, ReplyIntent>) => Object.values(m).filter(x => x.phase === K && !x.outcome && x.settled_at).length;
const acc: ReplyIntent = { id: "a", taskId: T, outcome: { state: "TASK_STATE_COMPLETED" }, phase: "accepted" }, sa = js(acc);
const ib = (c: WireFixture["calls"]) => c.filter(x => x.url.includes("/agents/1/")).length;
const pf = (c: WireFixture["calls"]) => c.filter(x => x.method === "PATCH" || x.url.includes("/api/tasks")).length;

function l12k(ul: boolean) {
  const l = emptyLedger(), b0 = { id: "0", taskId: T, sessionId: "s1", messageIds: [], caller: null, phase: "handed-off" as const }, u0 = { id: "0", taskId: T, phase: K, settled_at: T1 } as ReplyIntent;
  l.replies = {};
  for (let i = 0; i < 12e3; i++) { l.batches[i] = b0; l.replies[i] = i < 247 ? (ul ? rec(`${i}`, U) : u0) : acc; if (i < 3) l.outgoing[i] = { messageId: `${i}`, recipient: "a/b", expectReply: true, phase: U }; }
  return l;
}

test("settled legacy entry is unchanged by reconcile", async () => {
  const { j, r, s, calls, by } = fx(); s.now = 6e4; j.value.replies = { a: { ...acc } };
  eq([await r.reconcile(), j.writes, calls.length, js(by("a"))], [false, 0, 0, sa]);
  j.value.replies.l0 = rec("l0", U); eq([await r.reconcile(), js(by("a"))], [true, sa]);
});

test("zero writes and identical ledger bytes when nothing changes", async () => {
  const { j, r, s } = fx(); j.value.replies = { h: rec("h", U, true) }; s.err = () => se(503, false);
  eq([await r.reconcile(), j.writes], [false, 0]);
  const dn = d<void>(), h = boot("sv", l12k(false), x => { if (/ch.*3 unc/.test(x)) dn.resolve(); }), r0 = rd(h.lp);
  try {
    await h.i.start(); await wb(dn.promise, "0-write"); await Promise.resolve();
    eq([pf(h.c), ib(h.c), h.w(), rd(h.lp).equals(r0)], [0, 1, 0, true]);
  } finally { await h.close(); }
});

test("legacy unknown replies are not counted in attention or footer", async () => {
  for (const [k, ul, mw] of [["rt", true, 1], ["sv", false, 0]] as const) {
    const dn = d<void>(); let last = "", bad = false;
    const h = boot(k, l12k(ul), x => { last = x; bad ||= !ul && /247|250/.test(x); if (/ch.*3 unc/.test(x)) dn.resolve(); });
    try {
      await h.i.start(); await wb(dn.promise, `${k} 12k status`); await Promise.resolve();
      const cur = h.i.journal.load();
      eq([pf(h.c), ib(h.c), h.w(), unk(cur.replies!), attention(cur, "s1"), !/247|250/.test(last) && !bad], [0, 1, mw, 247, { mail: 12e3, unconfirmed: 3, blocked: 0 }, true]);
    } finally { await h.close(); }
  }
});

test("fresh 2b unknown replies from reconcile are counted in attention and footer", async () => {
  const { j, r, s } = fx(), sl = (a: ReturnType<typeof attention>) => statusLine({ handle: "a/b", host: "h", live: true, failures: 0 }, a);
  s.now = 6e4;
  j.value.replies = { leg: { id: "leg", taskId: T, phase: K, settled_at: T1 } as ReplyIntent, f1: { id: "f1", taskId: T, idSent: true, phase: U } as ReplyIntent };
  eq(await r.reconcile(), true);
  const a1 = attention(j.load(), "s1"), l1 = sl(a1);
  eq([a1, /1 unknown reply\b/.test(l1), /legacy/.test(l1)], [{ mail: 0, unconfirmed: 0, blocked: 0, unknown: 1 }, true, false]);
  j.value.replies!.f2 = { id: "f2", taskId: O, idSent: true, phase: U } as ReplyIntent;
  eq(await r.reconcile(), true);
  const a2 = attention(j.load(), "s1"); eq([a2, /2 unknown replies\b/.test(sl(a2))], [{ mail: 0, unconfirmed: 0, blocked: 0, unknown: 2 }, true]);
});

test("reconcile runs after the first inbox read", async () => {
  for (const k of ["rt", "sv"] as const) {
    const dn = d<void>(), l = emptyLedger(); l.replies = { u0: rec("u0", U, true) };
    const h = boot(k, l, x => { if (x.includes("ch") && !x.includes("unc")) dn.resolve(); });
    try {
      await h.i.start(); await wb(h.s.signal("reply:confirmed").promise, `${k} post-inbox reconcile`); await wb(dn.promise, `${k} post-inbox status`);
      assert.ok(h.c.findIndex(x => x.method === "PATCH") > h.c.findIndex(x => x.url.includes("/agents/1/")));
    } finally { await h.close(); }
  }
});

test("throwing reconcile logs one line and polling continues on Runtime and Serve", async () => {
  for (const [k, err, want] of [["rt", new TypeError("SEC_E"), /reconcile failed \(TypeError\)/], ["sv", new SafeError("REC_E"), /reconcile failed \(REC_E\)/]] as const) {
    const dn = d<void>(), l = emptyLedger(); l.replies = { u0: rec("SEC_F", U, true) };
    const h = boot(k, l, x => { if (x.includes("ch")) dn.resolve(); }), r0 = rd(h.lp);
    try {
      h.i.replies.reconcile = async () => { throw err; };
      await h.i.start(); await wb(dn.promise, `${k} throw`); await new Promise(x => setImmediate(x));
      eq([h.w(), h.logs.length, rd(h.lp).equals(r0), want.test(h.logs[0]) && !/SEC_/.test(h.logs[0])], [0, 1, true, true]);
      h.i.replies.reconcile = async () => false; await h.i.refresh(); eq(ib(h.c), 2);
    } finally { await h.close(); }
  }
});

test("kick logs onCh errors separately from reconcile failures", async () => {
  for (const [e, want] of [[new TypeError("SEC_CH"), /status update failed \(TypeError\)/], [new SafeError("ST_E"), /status update failed \(ST_E\)/]] as const) {
    const { r } = fx(), lg: string[] = []; r.reconcile = async () => true;
    r.kick(fn => fn(), () => { throw e; }, m => lg.push(m)); await new Promise(x => setImmediate(x));
    eq([lg.length, want.test(lg[0]), /reconcile failed/.test(lg[0]), /SEC_/.test(lg[0])], [1, true, false, false]);
  }
});

test("reconcile caps at 10 per pass with overflow log and flushes partial progress", async () => {
  const { j, r, s, calls, by } = fx(), lg: string[] = [], rc = () => r.reconcile(undefined, false);
  r.onLog = m => { lg.push(m); }; s.now = 6e4; j.value.replies = {};
  for (let i = 0; i < 40; i++) j.value.replies[`SEC_${i}`] = rec(`SEC_${i}`, U, i >= 25);
  eq([await rc(), calls.length, j.writes, lg.length, unk(j.value.replies!), /\b5\b.*reply/i.test(lg[0]) && !/SEC/.test(lg[0])], [true, 10, 1, 1, 25, true]);
  eq([await rc(), await rc(), calls.length, j.writes, lg.length], [true, false, 15, 2, 1]);
  j.value.replies = { h: rec("h", U, true), o: rec("o", U, true, O) };
  s.err = id => id === O && new Error("boom"); await rej(r.reconcile(), /boom/); eq([j.writes, by("h").phase, by("o").phase], [3, "accepted", U]);
});

test("reconcile reloads journal before flushing and skips entries settled mid-flight", async () => {
  const j = new Memory(), g = d<void>(), hit = d<void>();
  const r = new Replies(j, { reply: async (id, o) => { if (id === T) { hit.resolve(); await g.promise; } return { ...task(o.state), id }; } }, no, () => 6e4);
  const R = j.value.replies = { a: rec("a", U, true, T), b: rec("b", U, true, O) } as Record<string, ReplyIntent>;
  const p = r.reconcile(); await wb(hit.promise, "in-flight");
  R.n = rec("n", "prepared", true, O); R.a = { id: "a", taskId: T, phase: "accepted", idSent: true, settled_at: "2020-01-01T00:00:00.000Z" } as ReplyIntent;
  g.resolve(); await wb(p, "flush"); const c = j.value.replies!;
  eq([c.n?.phase, c.a.phase, c.a.settled_at, c.b.phase], ["prepared", "accepted", "2020-01-01T00:00:00.000Z", "accepted"]);
});

test("Serve saves cleared inbox cursor when no tasks are blocked", async () => {
  const dn = d<void>(), l = emptyLedger(); l.cursors.inbox = "sdk-page-2"; l.replies = { a: { ...acc } };
  const h = boot("sv", l, x => { if (x.includes("ch")) dn.resolve(); });
  try {
    await h.i.start(); await wb(dn.promise, "Serve cursor clear");
    eq([h.i.journal.load().cursors.inbox, h.w()], [undefined, 1]);
  } finally { await h.close(); }
});

test("reconcile rotates past held entries without starving later replies", async () => {
  const { j, r, s, calls, by } = fx(), rc = () => r.reconcile(undefined, false);
  r.onLog = no; s.now = 6e4; j.value.replies = {};
  for (let i = 0; i < 12; i++) j.value.replies[`r${i}`] = rec(`r${i}`, U, true, `t${i}`);
  const ord = keys(j.value.replies), k0 = keys(by("r0")).sort().join();
  s.err = id => Number(id.slice(1)) < 10 ? se(503, false) : undefined;
  eq([await rc(), calls.length, by("r10").phase, by("r11").phase], [false, 10, U, U]);
  eq([await rc(), by("r10").phase, by("r11").phase, keys(j.value.replies!), keys(by("r0")).sort().join(), keys(by("r10")).sort().join()], [true, "accepted", "accepted", ord, k0, "id,idSent,phase,settled_at,taskId"]);
  s.err = undefined; eq([await rc(), Object.values(j.value.replies!).every(x => x.phase === "accepted")], [true, true]);
});

test("reconcile marks held prepared entry uncertain when prep is true", async () => {
  const { j, r, s, by } = fx(); s.err = () => se(503, false); j.value.replies = { p: rec("p", "prepared", true) };
  eq([await r.reconcile(T, true), by("p").phase, j.writes], [true, U, 1]);
});

test("reconcile wraps rotation across 25 held entries and fills partial passes to 10", async () => {
  const { j, r, s, calls } = fx(), rc = () => r.reconcile(undefined, false);
  r.onLog = no; s.err = () => se(503, false); j.value.replies = {};
  for (let i = 0; i < 25; i++) j.value.replies[`r${i}`] = rec(`r${i}`, U, true, `t${i}`);
  const counts = new Map<string, number>();
  for (let pass = 1; pass <= 6; pass++) {
    const before = calls.length;
    await wb(rc(), `wrap pass ${pass}`);
    eq(calls.length - before, 10);
  }
  for (const c of calls) { const id = c.split(":")[1]; counts.set(id, (counts.get(id) ?? 0) + 1); }
  for (let i = 0; i < 25; i++) assert.ok((counts.get(`r${i}`) ?? 0) >= 2, `r${i} tried ${counts.get(`r${i}`) ?? 0} times`);
});

test("reconcile prunes settled IDs from rotation state", async () => {
  const { j, r, s, calls } = fx(); r.onLog = no;
  j.value.replies = { x: rec("x", U, true, "tx") }; s.err = () => se(503, false);
  await wb(r.reconcile(), "prune seed");
  j.value.replies = { y: rec("y", U, true, "ty") }; s.err = undefined;
  await wb(r.reconcile(), "prune sweep");
  j.value.replies = { x: rec("x", U, true, "tx") };
  for (let i = 0; i < 10; i++) j.value.replies[`z${i}`] = rec(`z${i}`, U, true, `tz${i}`);
  calls.length = 0; s.err = () => se(503, false);
  await wb(r.reconcile(), "prune verify");
  assert.ok(calls.some(c => c.endsWith(":x")), "pruned id x should be tried as fresh");
});
