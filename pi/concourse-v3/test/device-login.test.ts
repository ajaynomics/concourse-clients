import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main, parseArgs } from "../cli.ts";
import { TokenClient, type Config } from "../src/auth.ts";
import { Loopback } from "../src/loopback.ts";
import { config, identity, profile, response } from "./helpers.ts";
import type { Fetch } from "../src/http.ts";

// Synthetic issuer only (RFC 8628). Every value below is a fixture, never a credential.
const DEVICE_CODE = "synthetic-device-code-not-a-credential";
const ACCESS = "synthetic-device-access", REFRESH = "synthetic-device-refresh";
const DEVICE_ENDPOINT = `${config.issuer}/oauth/device_authorization`;
const LINK = `${config.issuer}/oauth/device?user_code=ABCD2345`;
const SECRETS = /synthetic-device-(?:code|access|refresh)|synthetic-old-(?:access|refresh)/;
const noProcess = async () => { throw new Error("No child processes in device login tests"); };
const pending = () => response({ error: "authorization_pending" }, 400);
const slowDown = () => response({ error: "slow_down" }, 400);
const success = () => response({ access_token: ACCESS, refresh_token: REFRESH, token_type: "Bearer", expires_in: 3600 });
type Poll = () => Response | Promise<Response>;

async function fixture(polls: Poll[], options: { expiresIn?: number; identity?: Record<string, unknown> } = {}) {
  const p = profile(), port = await freePort();
  const c: Config = { ...config, authorizationEndpoint: `${config.issuer}/authorize`, auth: { kind: "oauth", redirectUri: `http://127.0.0.1:${port}/callback` } };
  const oldTokens = { access: "synthetic-old-access", refresh: "synthetic-old-refresh", expires: 1, resource: c.origin, clientId: c.oauthClientId, issuer: c.issuer };
  p.files.write("config.json", c); p.files.write("tokens.json", oldTokens); p.files.write("oauth-exchange.json", true);
  const snapshot = () => readFileSync(join(p.root, "tokens.json"), "utf8");
  const before = snapshot();
  let clock = 1_000_000;
  const sleeps: number[] = [], polledAt: number[] = [], calls: string[] = [];
  const controller = new AbortController();
  const fetchImpl: Fetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input); calls.push(url);
    if (url === `${c.origin}/.well-known/oauth-protected-resource`) return response({ resource: c.origin, authorization_servers: [c.issuer] });
    if (url === `${c.issuer}/.well-known/oauth-authorization-server`) return response({ issuer: c.issuer, token_endpoint: c.tokenEndpoint, authorization_endpoint: c.authorizationEndpoint, device_authorization_endpoint: DEVICE_ENDPOINT });
    if (url === DEVICE_ENDPOINT) {
      const form = new URLSearchParams(String(init.body));
      assert.equal(init.method, "POST"); assert.equal(form.get("client_id"), c.oauthClientId); assert.equal(form.get("resource"), c.origin); assert.equal(form.get("scope"), "concourse");
      return response({ device_code: DEVICE_CODE, user_code: "ABCD-2345", verification_uri: `${c.issuer}/oauth/device`, verification_uri_complete: LINK, expires_in: options.expiresIn ?? 600, interval: 5 });
    }
    if (url === c.tokenEndpoint) {
      const form = new URLSearchParams(String(init.body));
      assert.equal(init.method, "POST");
      assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
      assert.equal(form.get("device_code"), DEVICE_CODE); assert.equal(form.get("client_id"), c.oauthClientId); assert.equal(form.get("resource"), c.origin);
      assert.equal(form.get("code"), null); assert.equal(form.get("redirect_uri"), null);
      polledAt.push(clock);
      const next = polls.shift(); assert.ok(next, "no unexpected poll"); return next();
    }
    if (url === `${c.origin}/api/identity`) {
      assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${ACCESS}`);
      assert.equal(snapshot(), before, "identity is accepted before tokens are replaced");
      return response({ ...identity, ...options.identity });
    }
    throw new Error(`UNSUPPORTED_SYNTHETIC_HTTP ${url}`);
  };
  const output: string[] = [];
  // The loopback port stays taken: device login must never bind a listener.
  const blocker = new Loopback(); await blocker.bind(port);
  const run = (argv = ["login", "--profile", p.root, "--device", "--no-open", "--json"]) => main(argv, noProcess, line => { output.push(line); }, {
    fetchImpl, signal: controller.signal, now: () => clock,
    sleep: async (ms: number, signal: AbortSignal) => { sleeps.push(ms); if (signal.aborted) throw new Error("aborted"); clock += ms; },
    open: async () => { assert.fail("--no-open must not launch a browser"); },
  });
  const last = () => JSON.parse(output.at(-1)!);
  const cleanup = async () => { await blocker.close(); p.cleanup(); };
  const assertReleased = () => { const release = p.files.acquire(); release(); };
  return { ...p, c, run, output, sleeps, polledAt, calls, controller, last, snapshot, before, cleanup, assertReleased, start: clock, polls };
}
async function freePort(): Promise<number> { const l = new Loopback(); await l.bind(); const port = l.port; await l.close(); return port; }

test("device login: one authorization_pending, then approval stores tokens through the verified code commit", async () => {
  const f = await fixture([pending, success]);
  try {
    assert.equal(await f.run(), 0);
    assert.deepEqual(f.output.map(line => JSON.parse(line).phase), ["authorization", "complete"]);
    const shown = JSON.parse(f.output[0]);
    assert.equal(shown.actionUrl, LINK);
    assert.match(shown.instructions, /any browser/);
    assert.deepEqual(f.sleeps, [5000, 5000]);
    assert.equal(f.calls.filter(url => url === f.c.tokenEndpoint).length, 2);
    const saved = f.files.read<{ access: string; refresh: string; codeCommit: { identity: unknown } }>("tokens.json")!;
    assert.equal(saved.access, ACCESS); assert.equal(saved.refresh, REFRESH);
    const { network_agent: _network, ...verified } = identity;
    assert.deepEqual(saved.codeCommit.identity, verified);
    assert.equal(f.files.read("oauth-code-exchange.json"), false);
    assert.equal(f.files.read("oauth-exchange.json"), false, "the old uncertain refresh fence is settled by the new grant");
    assert.equal(new TokenClient(f.c, f.files).exchangeState(), "clear");
    assert.doesNotMatch(f.output.join("\n"), SECRETS);
    f.assertReleased();
  } finally { await f.cleanup(); }
});

test("device login: --json is optional and the human output shows only the link", async () => {
  const f = await fixture([success]);
  try {
    assert.equal(await f.run(["login", "--profile", f.root, "--device", "--no-open"]), 0);
    assert.match(f.output[0], new RegExp(LINK.replace(/[?]/g, "\\?")));
    assert.doesNotMatch(f.output.join("\n"), SECRETS);
  } finally { await f.cleanup(); }
});

for (const [answer, code] of [["access_denied", "DEVICE_ACCESS_DENIED"], ["expired_token", "DEVICE_CODE_EXPIRED"], ["invalid_grant", "DEVICE_GRANT_REFUSED"]] as const) {
  test(`device login: ${answer} stops with ${code} and writes no token`, async () => {
    const f = await fixture([pending, () => response({ error: answer, error_description: "synthetic-device-code private detail" }, 400)]);
    try {
      assert.equal(await f.run(), 1);
      assert.equal(f.last().phase, "blocked"); assert.equal(f.last().error, code); assert.equal(f.last().uncertain, false);
      assert.equal(f.polls.length, 0); assert.equal(f.polledAt.length, 2, "no poll after a final answer");
      assert.equal(f.snapshot(), f.before);
      // A definite refusal issued no token, so no code fence is left behind.
      assert.notEqual(f.files.read<{ phase?: string }>("oauth-code-exchange.json")?.phase, "dispatch-uncertain");
      assert.doesNotMatch(f.output.join("\n"), SECRETS);
      f.assertReleased();
    } finally { await f.cleanup(); }
  });
}

test("device login: the local deadline stops polling before expires_in, loudly", async () => {
  const f = await fixture([pending, pending, pending, pending], { expiresIn: 12 });
  try {
    assert.equal(await f.run(), 1);
    assert.equal(f.last().error, "DEVICE_CODE_EXPIRED");
    assert.ok(f.polledAt.length >= 1);
    for (const at of f.polledAt) assert.ok(at < f.start + 12_000, "never polls at or past expires_in");
    assert.equal(f.snapshot(), f.before);
    f.assertReleased();
  } finally { await f.cleanup(); }
});

test("device login: slow_down adds 5 seconds to the poll interval", async () => {
  const f = await fixture([slowDown, pending, success]);
  try {
    assert.equal(await f.run(), 0);
    assert.deepEqual(f.sleeps, [5000, 10_000, 10_000]);
  } finally { await f.cleanup(); }
});

test("device login: an abort while waiting stops at once, loudly, with no further poll", async () => {
  const f = await fixture([() => { f.controller.abort(); return pending(); }, success]);
  try {
    assert.equal(await f.run(), 1);
    assert.equal(f.last().error, "SETUP_CANCELLED");
    assert.equal(f.polledAt.length, 1);
    assert.equal(f.snapshot(), f.before);
    f.assertReleased();
  } finally { await f.cleanup(); }
});

test("device login: an unclear token answer is loud and keeps the code fence", async () => {
  const f = await fixture([() => response({ private: "synthetic-device-access" }, 500)]);
  try {
    assert.equal(await f.run(), 1);
    assert.equal(f.last().error, "HTTP_REFUSED_500"); assert.equal(f.last().uncertain, true);
    assert.equal(f.files.read<{ phase: string }>("oauth-code-exchange.json")!.phase, "dispatch-uncertain");
    assert.equal(new TokenClient(f.c, f.files).exchangeState(), "fenced");
    assert.equal(f.snapshot(), f.before);
    assert.doesNotMatch(f.output.join("\n"), SECRETS);
  } finally { await f.cleanup(); }
});

for (const field of ["owner", "organization", "handle"] as const) {
  test(`device login: refuses a ${field} identity mismatch without replacing tokens`, async () => {
    const f = await fixture([success], { identity: { [field]: "different" } });
    try {
      assert.equal(await f.run(), 1);
      assert.equal(f.last().error, "V3_IDENTITY_REFUSED");
      assert.equal(f.snapshot(), f.before);
      assert.equal(new TokenClient(f.c, f.files).exchangeState(), "fenced");
      assert.doesNotMatch(f.output.join("\n"), SECRETS);
      f.assertReleased();
    } finally { await f.cleanup(); }
  });
}

test("device login: an issuer without a same-origin device endpoint is refused before any POST", async () => {
  const f = await fixture([]);
  try {
    const mismatched: Fetch = async input => {
      const url = String(input);
      if (url.endsWith("/.well-known/oauth-protected-resource")) return response({ resource: f.c.origin, authorization_servers: [f.c.issuer] });
      if (url.endsWith("/.well-known/oauth-authorization-server")) return response({ issuer: f.c.issuer, token_endpoint: f.c.tokenEndpoint, device_authorization_endpoint: "https://elsewhere.invalid/device" });
      throw new Error(`UNEXPECTED ${url}`);
    };
    assert.equal(await main(["login", "--profile", f.root, "--device", "--no-open", "--json"], noProcess, line => { f.output.push(line); }, { fetchImpl: mismatched }), 1);
    assert.equal(f.last().error, "ISSUER_METADATA_REFUSED");
    assert.equal(f.snapshot(), f.before);
  } finally { await f.cleanup(); }
});

test("--device is a login-only flag and is in the help", async () => {
  assert.equal(parseArgs(["login", "--profile", "/p", "--device"]).options.device, true);
  assert.equal(parseArgs(["login", "--profile", "/p"]).options.device, undefined);
  for (const command of ["signup", "join", "doctor", "callback"]) assert.throws(() => parseArgs([command, "--profile", "/p", "--agent", "a", "--device"]), /INVALID_CLI_OPTION/);
  const output: string[] = [];
  await main(["help"], noProcess, line => { output.push(line); });
  assert.match(output.join("\n"), /login --profile \S+ --device/);
});
