import assert from "node:assert/strict";
import test from "node:test";
import { answer } from "../src/format.ts";
import { taskPage } from "../src/page.ts";
import type { Task } from "../src/types.ts";

const stamp = "2026-12-06T10:00:00.000Z";
const closed = (state: string, output: { messageIds?: string[]; artifactIds?: string[] } = {}, extra: Partial<Task> = {}): Task => ({
  id: "00000000-0000-4000-8000-000000000001", status: { state, timestamp: stamp },
  metadata: { "concourse.recipient": "other/peer", "concourse.output": { statusTimestamp: stamp, messageIds: output.messageIds ?? [], artifactIds: output.artifactIds ?? [] } },
  ...extra,
});

test("a closure with no message or result says so plainly", () => {
  for (const [state, words] of [["TASK_STATE_COMPLETED", "Closed as completed, with no message or result."],
    ["TASK_STATE_FAILED", "Closed as failed, with no reason given."], ["TASK_STATE_REJECTED", "Declined, with no reason given."]]) {
    const reply = answer(closed(state));
    assert.match(reply, new RegExp(words.replace(/[.,]/g, "\\$&")), state);
    assert.doesNotMatch(reply, /\(no message\)/);
    assert.deepEqual(taskPage(closed(state)).page.closure, { attached: "none", text: words });
  }
});

test("an artifact-only result, a message or an open task carries no closure label", () => {
  const artifact = closed("TASK_STATE_COMPLETED", { artifactIds: ["a1"] }, { artifacts: [{ artifactId: "a1", parts: [{ text: "the report" }] }] });
  assert.match(answer(artifact), /the report/);
  assert.doesNotMatch(answer(artifact), /Closed as/);
  assert.equal(taskPage(artifact).page.closure, undefined);
  const said = closed("TASK_STATE_COMPLETED", { messageIds: ["m1"] }, { status: { state: "TASK_STATE_COMPLETED", timestamp: stamp, message: { messageId: "m1", role: "ROLE_AGENT", parts: [{ text: "done" }] } } });
  assert.doesNotMatch(answer(said), /Closed as/);
  assert.equal(taskPage(said).page.closure, undefined);
  assert.equal(taskPage(closed("TASK_STATE_WORKING")).page.closure, undefined);
});
