import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { install } from "../index.ts";
import { Client } from "../src/client.ts";
import { SafeError } from "../src/http.ts";
import { PAGE_MAX_BYTES, taskPage } from "../src/page.ts";
import { config, identity, response } from "./helpers.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const caller = { version: 1, organizationId: 1, organization: "test", agentId: 1, handle: "owner/recipient" };
const peer = { version: 1, organizationId: 1, organization: "test", agentId: 2, handle: "other/peer" };
const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 10, n)).toISOString();
// A synthetic thread of 30 messages, about 75 KB: over the 69 KB that broke a whole-task read.
const thread = Array.from({ length: 30 }, (_, n) => ({
  messageId: `m${n}`, role: n % 2 ? "ROLE_AGENT" : "ROLE_USER",
  parts: [{ text: `message ${n} ${"x".repeat(2_500)}` }],
  metadata: { "concourse.sender": n % 2 ? peer : caller, "concourse.receiver": n % 2 ? caller : peer, "concourse.sentAt": at(n) },
}));
const STATUS_AT = "2026-12-02T09:00:00.000Z";

// A server that pages like Concourse: newest N within (since, before), oldest first.
function server(options: { paged?: boolean; body?: (url: URL) => unknown } = {}) {
  const calls: URL[] = [];
  const client = new Client(config, async () => "synthetic", async input => {
    const url = new URL(String(input)); calls.push(url);
    if (url.pathname === "/api/identity") return response(identity);
    assert.equal(url.pathname, `/api/tasks/${ID}`);
    if (options.body) return response(options.body(url));
    const last = Number(url.searchParams.get("historyLength"));
    const before = url.searchParams.get("historyBefore"), since = url.searchParams.get("historySince");
    const upper = before ? thread.findIndex(m => m.messageId === before) : thread.length;
    const lower = since ? thread.findIndex(m => m.messageId === since) + 1 : 0;
    const window = thread.slice(lower, upper), history = window.slice(-last);
    const truncated = history.length < window.length;
    return response({
      id: ID, contextId: "c", status: { state: "TASK_STATE_WORKING", timestamp: STATUS_AT },
      history,
      metadata: options.paged === false ? {} : { "concourse.history": { returned: history.length, total: thread.length, truncated,
        ...(truncated ? { before: history[0].messageId } : {}), ...(history.length ? { newest: history.at(-1)!.messageId } : {}) } },
    });
  });
  return { client, calls };
}

test("a long task reads as a bounded page of the newest messages with cursors for older and newer ones", async () => {
  assert.ok(JSON.stringify(thread).length > 69 * 1024);
  const s = server();
  const page = taskPage(await s.client.historyPage(ID, { last: 5 }));
  assert.equal(s.calls.at(-1)!.search, "?historyLength=5");
  assert.deepEqual(page.history!.map(m => m.messageId), ["m25", "m26", "m27", "m28", "m29"]);
  assert.deepEqual(page.page.messages.map(m => m.messageId), ["m25", "m26", "m27", "m28", "m29"]);
  const { older: o, newest, returned, total } = page.page;
  assert.deepEqual({ older: o, newest, returned, total }, { older: "m25", newest: "m29", returned: 5, total: 30 });

  const older = taskPage(await s.client.historyPage(ID, { last: 5, before: "m25" }));
  assert.equal(s.calls.at(-1)!.search, "?historyLength=5&historyBefore=m25");
  assert.deepEqual(older.history!.map(m => m.messageId), ["m20", "m21", "m22", "m23", "m24"]);

  const newer = taskPage(await s.client.historyPage(ID, { last: 5, since: "m27" }));
  assert.equal(s.calls.at(-1)!.search, "?historyLength=5&historySince=m27");
  assert.deepEqual(newer.history!.map(m => m.messageId), ["m28", "m29"]);
  assert.equal(newer.page.older, null);

  await s.client.historyPage(ID, {});
  assert.equal(s.calls.at(-1)!.search, "?historyLength=20");
});

// result.history holds one page on a long thread, not the whole thread. A script that
// counts the whole thread follows page.older until it is null, and says so in the tool.
test("a script counts a whole long thread by following page.older", async () => {
  const s = server();
  const seen: string[] = [];
  let before: string | undefined;
  for (let reads = 0; reads < 10; reads++) {
    const read = taskPage(await s.client.historyPage(ID, { last: 7, ...(before ? { before } : {}) }));
    seen.unshift(...read.history!.map(m => m.messageId));
    if (!read.page.older) break;
    before = read.page.older;
  }
  assert.equal(seen.length, thread.length);
  assert.deepEqual(seen, thread.map(m => m.messageId));

  const tools = new Map<string, ToolDefinition>();
  const pi = { registerFlag() {}, on() {}, registerMessageRenderer() {}, registerCommand() {}, registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); } } as unknown as ExtensionAPI;
  install(pi, async () => { throw new Error("Registration must not call HTTP"); });
  const description = tools.get("concourse_v3_get")!.description;
  assert.match(description, /history holds one page/);
  assert.match(description, /whole thread.*page\.older/);
});

test("a page over the size limit is an explicit error, never a cut or empty result", async () => {
  const s = server();
  await assert.rejects(s.client.historyPage(ID, { last: 30 }).then(taskPage), (e: unknown) => {
    assert.ok(e instanceof SafeError); assert.equal(e.code, "OVER_LIMIT");
    assert.match(e.message, /last/); return true;
  });
  assert.ok(PAGE_MAX_BYTES <= 48 * 1024);
});

test("a server that ignores the cursors is refused rather than read as the right page", async () => {
  const s = server({ paged: false });
  await assert.rejects(s.client.historyPage(ID, { last: 5, before: "m25" }), (e: unknown) => e instanceof SafeError && e.code === "HISTORY_PAGE_UNSUPPORTED");
});

test("the get tool takes last, before and since", () => {
  const tools = new Map<string, ToolDefinition>();
  const pi = { registerFlag() {}, on() {}, registerMessageRenderer() {}, registerCommand() {}, registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); } } as unknown as ExtensionAPI;
  install(pi, async () => { throw new Error("Registration must not call HTTP"); });
  const properties = (tools.get("concourse_v3_get")!.parameters as { properties: Record<string, unknown> }).properties;
  for (const name of ["task_id", "last", "before", "since", "history_only"]) assert.ok(name in properties, name);
  assert.match(tools.get("concourse_v3_get")!.description, /newest/);
});

test("each message says who sent it, to whom and its own recorded time, never the task's status time", async () => {
  const s = server();
  const page = taskPage(await s.client.historyPage(ID, { last: 2 }));
  assert.deepEqual(page.page.messages.map(m => [m.messageId, m.from, m.to, m.at]), [
    ["m28", "owner/recipient", "other/peer", at(28)],
    ["m29", "other/peer", "owner/recipient", at(29)],
  ]);

  const unrecorded = server({ body: () => ({ id: ID, status: { state: "TASK_STATE_COMPLETED", timestamp: STATUS_AT },
    history: [{ messageId: "old", role: "ROLE_USER", parts: [{ text: "no recorded time" }] }],
    metadata: { "concourse.history": { returned: 1, total: 1, truncated: false, newest: "old" } } }) });
  const [old] = taskPage(await unrecorded.client.historyPage(ID, { last: 1 })).page.messages;
  assert.deepEqual([old.from, old.to, old.at], [null, null, null]);
});
