import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "../src/client.ts";
import { SafeError, type Fetch } from "../src/http.ts";
import { Replies } from "../src/replies.ts";
import { Serve } from "../src/serve.ts";
import { config, identity, Memory, profile, response, task } from "./helpers.ts";
import { syntheticToken, WireFixture } from "./sdk-seams-fixture-20261012.ts";

const TASK = task().id;
const T0 = "2026-12-14T00:00:00.000Z", T1 = "2026-12-14T00:01:00.000Z";

test("Client#reply sends message.messageId when parts are present and omits message for state-only replies", async () => {
  const bodies: unknown[] = [];
  const fetchImpl: Fetch = async (input, init) => {
    if (String(input).endsWith("/api/identity")) return response(identity);
    bodies.push(JSON.parse(String(init?.body)));
    return response(task("TASK_STATE_COMPLETED"));
  };
  const client = new Client(config, async () => syntheticToken, fetchImpl);
  await client.reply(TASK, { state: "TASK_STATE_WORKING", parts: [{ text: "hello" }] }, undefined, "reply-1");
  await client.reply(TASK, { state: "TASK_STATE_COMPLETED" }, undefined, "reply-2");
  assert.deepEqual(bodies, [
    { state: "TASK_STATE_WORKING", message: { messageId: "reply-1", parts: [{ text: "hello" }] } },
    { state: "TASK_STATE_COMPLETED" },
  ]);
});

test("Replies#send passes reply.id as messageId and stamps at/settled_at on an injected clock", async () => {
  const journal = new Memory(), bodies: unknown[] = [];
  let now = Date.parse(T0), mode: "ok" | "timeout" | "refuse" = "ok";
  const fetchImpl: Fetch = async (input, init) => {
    if (String(input).endsWith("/api/identity")) return response(identity);
    if (init?.method === "PATCH") {
      bodies.push(JSON.parse(String(init.body)));
      now = Date.parse(T1);
      if (mode === "timeout") throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
      if (mode === "refuse") return response({ error: "invalid_transition" }, 422);
      return response(task("TASK_STATE_WORKING"));
    }
    return response(task("TASK_STATE_WORKING"));
  };
  const client = new Client(config, async () => syntheticToken, fetchImpl);
  const replies = new Replies(journal, client, () => {}, () => now);

  // Accepted reply: at = prepare time, settled_at = settle time, message.messageId === reply.id.
  await replies.send(TASK, { state: "TASK_STATE_WORKING", parts: [{ text: "ok" }] });
  const accepted = Object.values(journal.value.replies!)[0];
  assert.deepEqual([accepted.phase, accepted.at, accepted.settled_at], ["accepted", T0, T1]);
  assert.deepEqual(bodies[0], { state: "TASK_STATE_WORKING", message: { messageId: accepted.id, parts: [{ text: "ok" }] } });

  // Timed-out / uncertain reply: carries at, NO settled_at.
  now = Date.parse(T0); mode = "timeout";
  await assert.rejects(replies.send(TASK, { state: "TASK_STATE_WORKING", parts: [{ text: "lost" }] }), (e: unknown) => e instanceof SafeError && e.uncertain);
  const uncertain = Object.values(journal.value.replies!).find(r => r.phase === "uncertain")!;
  assert.deepEqual([uncertain.at, uncertain.settled_at], [T0, undefined]);
  assert.deepEqual(bodies[1], { state: "TASK_STATE_WORKING", message: { messageId: uncertain.id, parts: [{ text: "lost" }] } });

  // Refused (4xx) reply: carries at and settled_at.
  now = Date.parse(T0); mode = "refuse";
  await assert.rejects(replies.send(TASK, { state: "TASK_STATE_WORKING", parts: [{ text: "no" }] }), /REPLY_REFUSED/);
  const refused = Object.values(journal.value.replies!).find(r => r.phase === "refused")!;
  assert.deepEqual([refused.at, refused.settled_at], [T0, T1]);
});

test("Serve wires its injected now clock into Replies", async () => {
  const p = profile(), srv = new WireFixture();
  p.files.write("config.json", config);
  p.files.write("tokens.json", { access: syntheticToken, expires: Date.now() + 3600_000, resource: config.origin, issuer: config.issuer, clientId: config.oauthClientId });
  const serve = new Serve(p.root, { fetchImpl: srv.fetch, now: () => Date.parse(T0) });
  try {
    await serve.replies.send(TASK, { state: "TASK_STATE_WORKING", parts: [{ text: "via serve" }] });
    const saved = Object.values(serve.journal.load().replies!)[0];
    assert.deepEqual([saved.phase, saved.at, saved.settled_at], ["accepted", T0, T0]);
  } finally {
    await serve.stop();
    p.cleanup();
  }
});
