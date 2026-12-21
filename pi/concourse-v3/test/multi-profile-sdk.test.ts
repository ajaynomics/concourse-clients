import assert from "node:assert/strict";
import test from "node:test";
import { nativeFixture, toolCall } from "./sdk-native-fixture-20261012.ts";
import { deferred } from "./sdk-seams-fixture-20261012.ts";
import { PrivateFiles } from "../src/storage.ts";

test("real Pi SDK holds two profiles: each mail is labelled and the reply returns only to its server", async t => {
  const firstTurn = deferred<void>();
  let replied = false, confirmed = false;
  let reached!: Promise<void>, accepted!: Promise<void>, release!: () => void;
  const f = await nativeFixture((context, index) => {
    // Reply once the second server's mail is in the conversation; routing comes from that profile's ledger.
    if (!replied && JSON.stringify(context).includes("00000000-0000-4000-8000-000000000002")) { replied = true; return { calls: [toolCall("concourse_v3_reply", { task_id: "00000000-0000-4000-8000-000000000002", state: "TASK_STATE_COMPLETED", parts: [{ text: "Answer for the second server" }] })] }; }
    // Keep the first turn active through the startup sweep so the second delivery cannot fall between idle checks.
    return { text: "No reply", gate: index === 0 ? firstTurn : undefined };
  }, { second: { beforeStart(server) {
    reached = server.signal("reply").promise;
    accepted = server.signal("reply:confirmed").promise.then(() => { confirmed = true; });
    release = server.hold("reply").resolve;
  } } });
  t.after(() => f.cleanup());
  const idle = f.session.waitForIdle();
  firstTurn.resolve();
  assert.equal(await Promise.race([reached.then(() => "PATCH"), idle.then(() => "idle")]), "PATCH", "Pi settled without sending the reply to the second server");
  assert.equal(replied, true);
  assert.equal(confirmed, false, "receiving a PATCH does not confirm a held reply");
  assert.equal(f.second!.server.current.status.state, "TASK_STATE_SUBMITTED");
  release();
  assert.equal(await Promise.race([accepted.then(() => "accepted"), idle.then(() => "idle")]), "accepted", "Pi settled without the second server accepting the reply");
  await idle;
  const mail = (f.observed as { customType: string; content: string; details: { profile?: string } }[]).filter(m => m.customType === "concourse-v3.delivery");
  assert.deepEqual(mail.map(m => m.details.profile).sort(), ["concourse.invalid/owner/recipient", "second.invalid/owner/second"]);
  assert.ok(mail.some(m => m.content.startsWith("[concourse.invalid · owner/recipient] A2A message from")));
  assert.ok(mail.some(m => m.content.startsWith("[second.invalid · owner/second] A2A message from")));
  assert.equal(f.server.calls.filter(c => c.method === "PATCH").length, 0, "nothing written to the first server");
  assert.equal(f.second!.server.calls.filter(c => c.method === "PATCH").length, 1, "one explicit reply to the second server");
  assert.equal(f.second!.server.current.status.state, "TASK_STATE_COMPLETED", "the second server accepted the requested terminal outcome");
  const result = f.session.messages.find(m => m.role === "toolResult" && m.toolName === "concourse_v3_reply");
  assert.ok(result?.role === "toolResult", "Pi reported the reply tool's result");
  assert.equal(result.isError, false, "the reply tool completed successfully");
  assert.equal(Object.values(f.second!.journal.load().replies ?? {})[0]?.phase, "accepted", "the second profile recorded acceptance");
  assert.equal(f.journal.load().replies, undefined);
  assert.equal(f.aborted, 0); assert.deepEqual(f.errors, []);

  await f.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  for (const root of [f.root, f.second!.root]) { const files = new PrivateFiles(root); files.acquire()(); files.close(); }
});
