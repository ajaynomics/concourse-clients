import assert from "node:assert/strict";
import test from "node:test";
import { answer } from "../src/format.ts";
import { stateOnlyClosure } from "../src/output.ts";
import type { Task } from "../src/types.ts";

// Review of c6a1362: "no message or result" is a claim about what the close carried.
// Make it only when the server's output record for this status lists two explicitly
// empty ID lists. Anything else that shows nothing reads as unknown.
const stamp = "2026-12-06T10:00:00.000Z";
const closed = (output: unknown, extra: Partial<Task> = {}): Task => ({
  id: "00000000-0000-4000-8000-000000000001", status: { state: "TASK_STATE_COMPLETED", timestamp: stamp },
  metadata: { "concourse.recipient": "other/peer", ...(output === undefined ? {} : { "concourse.output": output }) } as Task["metadata"], ...extra,
});

test("only two explicitly empty ID lists on the matching record prove nothing was attached", () => {
  const empty = closed({ statusTimestamp: stamp, messageIds: [], artifactIds: [] });
  assert.deepEqual(stateOnlyClosure(empty), { attached: "none", text: "Closed as completed, with no message or result." });
  assert.match(answer(empty), /with no message or result/);
});

test("malformed, stale, missing or dangling output records read as unknown, never as empty", () => {
  const cases: Record<string, Task> = {
    "no message list": closed({ statusTimestamp: stamp, artifactIds: [] }),
    "no artifact list": closed({ statusTimestamp: stamp, messageIds: [] }),
    "a list that is not a list": closed({ statusTimestamp: stamp, messageIds: "m1", artifactIds: [] }),
    "a record for an older status": closed({ statusTimestamp: "2026-12-05T10:00:00.000Z", messageIds: [], artifactIds: [] }),
    "no record at all": closed(undefined),
    "a message the snapshot lacks": closed({ statusTimestamp: stamp, messageIds: ["m9"], artifactIds: [] }),
    "an artifact the snapshot lacks": closed({ statusTimestamp: stamp, messageIds: [], artifactIds: ["a9"] }),
  };
  for (const [name, task] of Object.entries(cases)) {
    const closure = stateOnlyClosure(task);
    assert.equal(closure?.attached, "unknown", name);
    assert.doesNotMatch(closure!.text, /no message or result|no reason given/, name);
    const reply = answer(task);
    assert.doesNotMatch(reply, /no message or result|\(no message\)/, name);
    assert.match(reply, /can't tell/, name);
  }
});

test("a close whose attached items are in the snapshot carries no closure label", () => {
  const withArtifact = closed({ statusTimestamp: stamp, messageIds: [], artifactIds: ["a1"] }, { artifacts: [{ artifactId: "a1", parts: [{ text: "the report" }] }] });
  assert.equal(stateOnlyClosure(withArtifact), undefined);
  assert.match(answer(withArtifact), /the report/);
});
