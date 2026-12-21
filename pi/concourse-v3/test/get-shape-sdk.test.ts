import assert from "node:assert/strict";
import test from "node:test";
import { nativeFixture, toolCall } from "./sdk-native-fixture-20261012.ts";
import { task } from "./helpers.ts";

// Review of 36589b7: scripts written against the Task result (id, status, history,
// metadata) must keep working; paging is added beside it, never in its place.
test("an existing codemode script that reads result.history still counts the messages", async t => {
  const code = `
const read = await tools.concourse_v3_get({ task_id: "00000000-0000-4000-8000-000000000001" });
const result = read.result;
text(JSON.stringify({ count: (result.history ?? []).length, ids: (result.history ?? []).map(m => m.messageId),
  id: result.id, state: result.status && result.status.state, context: result.contextId, paged: typeof result.page }));`;
  const f = await nativeFixture((_ctx, index) => !index ? { calls: [toolCall("codemode", { code })] } : { text: "Done" }, { inboxEmpty: true, toolLoadout: "codemode", pollInbox: false });
  t.after(() => f.cleanup());
  f.server.current = task("TASK_STATE_WORKING", ["m1", "m2", "m3"]);
  await f.session.prompt("Count the messages on the task");
  const result = f.session.messages.find(m => m.role === "toolResult" && m.toolName === "codemode");
  assert.ok(result?.role === "toolResult"); assert.equal(result.isError, false);
  const output = result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
  const line = output.split("\n").find(l => l.startsWith("{\"count\""));
  assert.ok(line, output);
  assert.deepEqual(JSON.parse(line), { count: 3, ids: ["m1", "m2", "m3"], id: "00000000-0000-4000-8000-000000000001",
    state: "TASK_STATE_WORKING", context: "context1", paged: "object" });
  assert.deepEqual(f.errors, []);
});
