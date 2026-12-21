import test from "node:test";
import assert from "node:assert/strict";
import { safeFetch } from "../src/http.ts";

test("safeFetch lets freshDispatcher Agent construction errors throw instead of silently degrading", async t => {
  const syms = [Symbol.for("undici.globalDispatcher.2"), Symbol.for("undici.globalDispatcher.1")];
  const globals = globalThis as Record<symbol, unknown>;
  const originals = syms.map(sym => [sym, globals[sym]] as const);
  t.after(() => {
    for (const [sym, original] of originals) {
      if (original === undefined) delete globals[sym];
      else globals[sym] = original;
    }
  });

  class Agent {
    constructor() {
      throw new Error("synthetic agent boom");
    }
  }
  for (const sym of syms) globals[sym] = Object.create(Agent.prototype);

  let called = 0;
  const fetchImpl: typeof fetch = async () => {
    called++;
    return new Response("{}", { status: 200 });
  };
  const bounded = safeFetch("https://concourse.invalid", fetchImpl);
  await assert.rejects(bounded("https://concourse.invalid/api/test", { method: "POST" }), /synthetic agent boom/);
  assert.equal(called, 0, "must not fall back to shared dispatcher and send write when fresh Agent throws");
});
