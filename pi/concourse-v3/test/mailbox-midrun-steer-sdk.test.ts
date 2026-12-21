import assert from "node:assert/strict";
import test from "node:test";
import { nativeFixture, toolCall } from "./sdk-native-fixture-20261012.ts";
import { deferred, task } from "./helpers.ts";
import { Handoffs } from "../src/handoff.ts";

// A stop order must reach a working agent before its run ends. Mail that arrives mid-run is a
// steer: Pi hands it to the very next model request after the current tool calls, instead of
// holding it until the agent has nothing left to do.
test("A2A mail that arrives mid-run reaches the next model request of the same run", async t => {
  const entered = deferred<void>(), release = deferred<void>();
  const f = await nativeFixture((_context, index) => {
    if (!index) { entered.resolve(); return { calls: [toolCall("synthetic_missing_tool", {})], gate: release }; }
    return { text: "Run finished" };
  }, { inboxEmpty: true });
  t.after(async () => { release.resolve(); await f.cleanup(); });
  const run = f.session.prompt("Long human task");
  await entered.promise;
  const mail = task();
  mail.history![0].parts = [{ text: "Stop order  exact\n spacing" }];
  f.server.inbox = [mail];
  await f.session.prompt("/concourse-v3 refresh");
  release.resolve(); await run; await f.session.waitForIdle();
  assert.match(JSON.stringify(f.contexts[1]), /Stop order  exact/, "mid-run mail is in the run's next model request");
  assert.equal(f.contexts.length, 2, "no extra model request was needed to deliver it");
  await f.session.prompt("/concourse-v3 refresh"); await f.session.waitForIdle();
  assert.equal(f.contexts.length, 2, "a repeated inbox observation never replays it");
  assert.equal(f.aborted, 0);
  assert.equal(f.guard.forbidden, 0);
  assert.deepEqual(f.errors, []);
});

// A steer only inside agent_start..agent_end. Before it (a human prompt still preparing) and after
// it (retry backoff, compaction, settle hooks) mail stays a follow-up, as before.
test("hand-off delivery: steer only between agent_start and agent_end", () => {
  const modes: unknown[] = [];
  const pi = { sendMessage: (_m: never, options: { deliverAs?: string }) => { modes.push(options.deliverAs); } } as unknown as ConstructorParameters<typeof Handoffs>[0];
  const h = new Handoffs(pi, ["concourse-v3.delivery"]);
  const message = (id: string) => ({ customType: "concourse-v3.delivery", display: true, content: id, details: { id } });
  h.send(message("preparing"), true);
  h.started(); h.send(message("mid-run"), true);
  h.ended(); h.send(message("after-end"), true);
  h.started(); h.reset(); h.send(message("after-reset"), true);
  assert.deepEqual(modes, ["followUp", "steer", "followUp", "followUp"]);
});
