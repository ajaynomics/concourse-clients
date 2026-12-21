import test from "node:test";
import assert from "node:assert/strict";
import { Runtime } from "../src/runtime.ts";

const RECEIVED = "6dc807eb-e0ac-4aa7-abeb-56fa5d0fd8dc", SENT = "34a201a9-ef0f-45f4-8e11-44eb5aff68b7";
function runtime(): Runtime {
  const r = Object.create(Runtime.prototype);
  r.journal = { load: () => ({ batches: { a: { taskId: RECEIVED } }, outgoing: { m: { taskId: SENT }, n: {} } }) };
  return r;
}

test("a miscopied task ID names the ledger's task that starts the same way", () => {
  assert.equal(runtime().similarTask("6dc807eb-e0ac-4aa7-abeb-1bad137e4f48"), RECEIVED);
  assert.equal(runtime().similarTask("34A201A9-0000-4000-8000-000000000000"), SENT);
});

test("an exact or unrelated task ID gets no suggestion", () => {
  assert.equal(runtime().similarTask(RECEIVED), undefined);
  assert.equal(runtime().similarTask("ffffffff-e0ac-4aa7-abeb-56fa5d0fd8dc"), undefined);
});
