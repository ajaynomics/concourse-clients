import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { Fetch } from "../../pi/concourse-v3/src/http.ts";
import { cli, json, noNetwork } from "./fixture.ts";

// Synthetic issuer only. The token values are fixtures, never credentials.
const ISSUER = "https://app.krishnan.ca", ORIGIN = "https://concourse.krishnan.ca";
const DEVICE = `${ISSUER}/oauth/device_authorization`, TOKEN = `${ISSUER}/oauth/token`;
const DEVICE_CODE = "synthetic-device-code-not-a-credential";
const LINK = `${ISSUER}/oauth/device?user_code=ABCD2345`;
const ACCESS = "synthetic-owner-access-not-a-credential", REFRESH = "synthetic-owner-refresh-not-a-credential";
const SUCCESS = JSON.stringify({ access_token: ACCESS, token_type: "Bearer", expires_in: 3600, refresh_token: REFRESH, scope: "concourse:owner:agents" });
const ENTRY = "synthetic-entry-1";
const WRITER = "/opt/synthetic/vault-writer";

type Poll = () => Response | Promise<Response>;
function setup(t: TestContext, polls: Poll[], writes: Array<(input: any) => { code: number; stdout: string; stderr?: string }> = []) {
  noNetwork(t);
  const requests: Array<{ url: string; body: URLSearchParams; redirect?: string }> = [], writerInputs: string[] = [];
  const fetchImpl: Fetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${ORIGIN}/.well-known/oauth-protected-resource`) return json({ resource: ORIGIN, authorization_servers: [ISSUER] });
    if (url === `${ISSUER}/.well-known/oauth-authorization-server`) return json({ issuer: ISSUER, token_endpoint: TOKEN, device_authorization_endpoint: DEVICE });
    const body = new URLSearchParams(String(init.body));
    requests.push({ url, body, redirect: init.redirect });
    if (url === DEVICE) return json({ device_code: DEVICE_CODE, user_code: "ABCD-2345", verification_uri: `${ISSUER}/oauth/device`, verification_uri_complete: LINK, expires_in: 600, interval: 5 });
    if (url === TOKEN) { const next = polls.shift(); assert.ok(next, "no unexpected poll"); return next(); }
    throw new Error(`UNSUPPORTED_SYNTHETIC_HTTP ${url}`);
  };
  const writer = async (path: string, input: string) => {
    assert.equal(path, WRITER);
    writerInputs.push(input);
    const next = writes.shift(); assert.ok(next, "no unexpected writer call");
    return next(JSON.parse(input));
  };
  const run = (argv: string[]) => cli(argv, { home: "/nonexistent-home", fetchImpl, writer } as never);
  return { requests, writerInputs, run };
}
const pending = () => json({ error: "authorization_pending" }, 400);
const success = () => new Response(SUCCESS, { status: 200, headers: { "content-type": "application/json" } });
const stored = () => ({ code: 0, stdout: `${JSON.stringify({ id: ENTRY })}\n` });
const argv = ["owner-key", "login", "--organization-id", "6", "--client-id", "owner-key-client", "--writer", WRITER, "--json"];
function assertNoSecret(result: { out: string[]; err: string[] }) {
  for (const line of [...result.out, ...result.err]) for (const secret of [ACCESS, REFRESH, DEVICE_CODE]) assert.ok(!line.includes(secret), "no token or device code is shown");
}

test("owner-key login binds one organization, shows only the approval link and pipes the response to the writer", async t => {
  const f = setup(t, [pending, success], [stored]);
  const result = await f.run(argv);
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.out[0]), { phase: "approve", url: LINK });
  assert.deepEqual(result.last(), { phase: "complete", command: "owner-key", result: "stored", id: ENTRY });
  assertNoSecret(result);

  const [device, ...tokenPolls] = f.requests;
  assert.equal(device.url, DEVICE);
  assert.deepEqual(Object.fromEntries(device.body), { client_id: "owner-key-client", scope: "concourse:owner:agents", resource: ORIGIN,
    authorization_details: JSON.stringify([{ type: "concourse_owner_agents", organization_id: 6 }]) });
  assert.equal(tokenPolls.length, 2);
  for (const poll of tokenPolls) {
    assert.equal(poll.url, TOKEN); assert.equal(poll.redirect, "error");
    assert.deepEqual(Object.fromEntries(poll.body), { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: DEVICE_CODE, client_id: "owner-key-client" });
  }
  assert.equal(f.writerInputs.length, 1);
  assert.deepEqual(JSON.parse(f.writerInputs[0]), { op: "store", organization_id: 6, uri: ORIGIN, password: SUCCESS });
});

test("one code per sitting: expiry or denial stops without a new code or a write", async t => {
  for (const [error, code] of [["expired_token", "OWNER_KEY_EXPIRED"], ["access_denied", "OWNER_KEY_DENIED"]]) {
    const f = setup(t, [pending, () => json({ error }, 400)]);
    const result = await f.run(argv);
    assert.equal(result.code, 1);
    assert.equal(result.last().error, code);
    assert.equal(f.requests.filter(r => r.url === DEVICE).length, 1);
    assert.deepEqual(f.writerInputs, []);
    assertNoSecret(result);
  }
});

test("an unclear exchange stops after one attempt and never shows the token", async t => {
  const lost = setup(t, [() => { throw new TypeError("socket closed"); }]);
  const unknown = await lost.run(argv);
  assert.equal(unknown.code, 1);
  assert.deepEqual([unknown.last().error, unknown.last().uncertain], ["OWNER_KEY_EXCHANGE_UNCERTAIN", true]);
  assert.equal(lost.requests.filter(r => r.url === TOKEN).length, 1);

  const garbled = setup(t, [() => new Response(`{"access_token":"${ACCESS}"`, { status: 200 })]);
  const broken = await garbled.run(argv);
  assert.deepEqual([broken.last().error, broken.last().uncertain], ["OWNER_KEY_EXCHANGE_UNCERTAIN", true]);
  assert.deepEqual(garbled.writerInputs, []);
  assertNoSecret(unknown); assertNoSecret(broken);
});

test("a writer failure reports failed, says why by code, and never echoes the token or the writer's words", async t => {
  const unstartable = () => { throw Object.assign(new Error(`spawn ${WRITER} ${ACCESS}`), { code: "ENOENT" }); };
  for (const [answer, why] of [
    [() => ({ code: 3, stdout: "", stderr: `writer: ${ACCESS}` }), { cause: "WRITER_EXITED", exit: 3 }],
    [() => ({ code: 0, stdout: "{}" }), { cause: "WRITER_NO_ENTRY_ID" }],
    [() => ({ code: 0, stdout: ACCESS }), { cause: "WRITER_OUTPUT_NOT_JSON" }],
    [unstartable, { cause: "WRITER_NOT_STARTED", errno: "ENOENT" }],
    [() => { throw Object.assign(new Error("refused"), { code: `writer said ${ACCESS}` }); }, { cause: "WRITER_NOT_STARTED" }],
  ] as const) {
    const f = setup(t, [success], [answer as never]);
    const result = await f.run(argv);
    assert.equal(result.code, 1);
    const last = result.last();
    assert.deepEqual([last.phase, last.result, last.error, last.uncertain], ["blocked", "failed", "OWNER_KEY_WRITE_FAILED", true]);
    assert.deepEqual(Object.fromEntries(["cause", "exit", "errno"].filter(k => last[k] !== undefined).map(k => [k, last[k]])), why);
    assertNoSecret(result);
    for (const line of [...result.out, ...result.err]) assert.ok(!line.includes("writer:") && !line.includes(`spawn ${WRITER}`), "the writer's own words are not shown");
  }
});

test("arguments are checked before any request", async t => {
  for (const bad of [["--organization-id", "0"], ["--organization-id", "6x"], ["--writer", "relative/writer"]]) {
    const args = [...argv]; args[args.indexOf(bad[0]) + 1] = bad[1];
    const f = setup(t, []);
    assert.equal((await f.run(args)).code, 64);
    assert.deepEqual(f.requests, []);
  }
});
