import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "../src/client.ts";
import { SafeError } from "../src/http.ts";
import { taskPage } from "../src/page.ts";
import { config, identity, response } from "./helpers.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const huge = (id: string, c: string) => ({ messageId: id, role: "ROLE_USER", parts: [{ text: c.repeat(30_000) }] });

// A few huge items: even last 1 is too large while every page repeats the status
// message and artifacts. A history-only read leaves both out and names them.
function server(honours: boolean) {
  const calls: URL[] = [];
  const client = new Client(config, async () => "synthetic", async input => {
    const url = new URL(String(input)); calls.push(url);
    if (url.pathname === "/api/identity") return response(identity);
    const only = honours && url.searchParams.get("historyOnly") === "true";
    const before = url.searchParams.get("historyBefore");
    const history = [before === "h2" ? huge("h1", "b") : huge("h2", "c")];
    return response({
      id: ID, status: { state: "TASK_STATE_WORKING", timestamp: "2026-12-06T10:00:00.000Z", ...(only ? {} : { message: huge("s", "s") }) },
      history, ...(only ? {} : { artifacts: [{ artifactId: "a1", parts: [{ text: "d".repeat(50_000) }] }] }),
      metadata: { "concourse.history": { returned: 1, total: 3, truncated: true, before: history[0].messageId, newest: "h2",
        ...(only ? { historyOnly: true, statusMessageId: "s", artifactCount: 1 } : {}) } },
    });
  });
  return { client, calls };
}

test("a history-only read pages a task of a few huge items one message at a time", async () => {
  const s = server(true);
  await assert.rejects(s.client.historyPage(ID, { last: 1 }).then(taskPage), (e: unknown) => e instanceof SafeError && e.code === "OVER_LIMIT" && /history_only/.test(e.message));
  const first = taskPage(await s.client.historyPage(ID, { last: 1, historyOnly: true }));
  assert.equal(s.calls.at(-1)!.search, "?historyLength=1&historyOnly=true");
  assert.deepEqual(first.history!.map(m => m.messageId), ["h2"]);
  assert.equal(first.artifacts, undefined);
  assert.deepEqual({ historyOnly: first.page.historyOnly, statusMessageId: first.page.statusMessageId, artifactCount: first.page.artifactCount },
    { historyOnly: true, statusMessageId: "s", artifactCount: 1 });
  const older = taskPage(await s.client.historyPage(ID, { last: 1, before: first.page.older!, historyOnly: true }));
  assert.deepEqual(older.history!.map(m => m.messageId), ["h1"]);
});

test("a server that ignores historyOnly is refused rather than read as history only", async () => {
  await assert.rejects(server(false).client.historyPage(ID, { last: 1, historyOnly: true }),
    (e: unknown) => e instanceof SafeError && e.code === "HISTORY_PAGE_UNSUPPORTED");
});
