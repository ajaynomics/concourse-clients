import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { request } from "node:http";
import { signup, doctor, EXPECTED_ISSUER, type Draft, type SetupEvent, type SetupDependencies } from "../src/onboarding.ts";
import { PrivateFiles } from "../src/storage.ts";
import { SafeError, type Fetch } from "../src/http.ts";
import type { Config } from "../src/auth.ts";
import { callbackClock, cancelOnCallbackFailure, expireCallback } from "./callback-clock.ts";
import { deferred } from "./helpers.ts";

const origin = "https://concourse.krishnan.ca";
const endpoint = `${EXPECTED_ISSUER}/oauth/concourse_v3/registrations`;
const clientId = "synthetic-fresh-native-client";
const access = "synthetic.access", refresh = "synthetic.refresh";
function callback(url: URL): Promise<number> {
  return new Promise((resolve, reject) => {
    assert.equal(url.hostname, "127.0.0.1");
    const req = request(url, res => { res.resume(); res.once("end", () => resolve(res.statusCode!)); });
    req.once("error", reject); req.end();
  });
}
function fixture(t: TestContext) {
  const clock = callbackClock(t);
  const base = mkdtempSync(join(tmpdir(), "concourse-auto-signup-")), profile = join(base, "concourse-v3", "synthetic");
  const calls: string[] = [], events: SetupEvent[] = [];
  const state = { status: 201, lost: false, badJson: false, badDiscovery: false, pause: false, denied: false, tokenLost: false, admitted: false, admissionReason: undefined as string | undefined, admitBrowser: true, named: false, wrongClient: false, body: (value: Record<string, unknown>): unknown => value };
  function read<T>(name: string): T | undefined { const files = new PrivateFiles(profile); try { return files.read<T>(name); } finally { files.close(); } }
  const fetchImpl: Fetch = async (input, init) => {
    const url = new URL(String(input)); calls.push(url.href);
    assert.ok([origin, EXPECTED_ISSUER].includes(url.origin), "synthetic transport never contacts another host");
    assert.equal(init?.redirect, "error");
    if (url.pathname.startsWith("/.well-known/")) {
      assert.equal(new Headers(init?.headers).has("authorization"), false);
      return Response.json(url.origin === origin ? { resource: state.badDiscovery ? "wrong" : origin, authorization_servers: [EXPECTED_ISSUER] } : {
        issuer: EXPECTED_ISSUER, authorization_endpoint: `${EXPECTED_ISSUER}/oauth/authorize`, token_endpoint: `${EXPECTED_ISSUER}/oauth/token`,
        // Deliberately legacy: automatic signup must use only the negotiated route.
        registration_endpoint: `${EXPECTED_ISSUER}/oauth/register`, code_challenge_methods_supported: ["S256"], authorization_response_iss_parameter_supported: true, token_endpoint_auth_methods_supported: ["none"]
      });
    }
    if (url.href === endpoint) {
      assert.equal(init?.method, "POST");
      const draft = read<Draft>("onboarding.json")!;
      assert.equal(draft.version, 3); assert.equal(draft.registration, "uncertain"); assert.equal(draft.oauthClientId, undefined);
      assert.equal(new Headers(init?.headers).has("authorization"), false);
      assert.equal(new Headers(init?.headers).get("content-type"), "application/json");
      assert.deepEqual(JSON.parse(String(init?.body)), { client_name: "Concourse v3 synthetic", redirect_uris: [draft.redirectUri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope: "concourse" });
      assert.ok(Buffer.byteLength(String(init?.body)) <= 8192);
      if (state.lost) throw new Error("synthetic registration response lost");
      if (state.status >= 300 && state.status < 400) return new Response(null, { status: state.status, headers: { location: "https://attacker.invalid/register" } });
      if (state.badJson) return new Response("not JSON", { status: state.status });
      return Response.json(state.body({ client_id: clientId, client_name: "Concourse v3 synthetic", redirect_uris: [draft.redirectUri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope: "concourse", client_id_issued_at: 1_790_000_000, application_type: "native" }), { status: state.status });
    }
    if (url.pathname === "/oauth/register") assert.fail("never fall back to ordinary DCR");
    if (url.pathname === "/oauth/token") {
      const body = new URLSearchParams(String(init?.body));
      assert.equal(body.get("client_id"), clientId); assert.equal(body.get("resource"), origin); assert.equal(body.get("scope"), "concourse");
      assert.equal(body.get("redirect_uri"), read<Draft>("onboarding.json")!.redirectUri);
      assert.equal(body.get("code_verifier")?.length, 43); assert.equal(body.has("client_secret"), false);
      assert.equal(read("oauth-exchange.json"), undefined);
      assert.equal(read<{ phase: string }>("oauth-code-exchange.json")!.phase, "dispatch-uncertain");
      assert.equal(read("oauth-pending.json"), null);
      if (state.tokenLost) throw new Error("synthetic code exchange lost");
      return Response.json({ access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600, scope: "concourse" });
    }
    assert.equal(url.origin, origin); assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${access}`);
    assert.equal(new Headers(init?.headers).get("Concourse-Organization"), "example-team");
    if (url.pathname === "/api/identity") {
      if (!state.admitted) return Response.json({ error: "not_a_member", ...(state.admissionReason ? { reason: state.admissionReason } : {}) }, { status: 403 });
      return Response.json({ release_line: 3, owner: "synthetic-owner", organization: "example-team", agent_id: 42, oauth_client_id: state.wrongClient ? "other-client" : clientId, handle: state.named ? "synthetic" : null, network_agent: "concourse/network-4" });
    }
    assert.equal(url.pathname, "/api/card"); assert.equal(init?.method, "PATCH");
    assert.deepEqual(JSON.parse(String(init?.body)), { handle: "synthetic", name: "synthetic", harness: "pi" });
    state.named = true; return Response.json({});
  };
  const open = async (url: string) => {
    const action = new URL(url);
    if (action.origin === EXPECTED_ISSUER) {
      assert.equal(action.pathname, "/oauth/authorize"); assert.equal(action.searchParams.get("client_id"), clientId);
      assert.equal(action.searchParams.get("resource"), origin); assert.equal(action.searchParams.get("scope"), "concourse");
      assert.equal(action.searchParams.get("code_challenge_method"), "S256");
      assert.equal(read<Draft>("onboarding.json")!.registration, "registered");
      if (state.pause) return;
      const target = new URL(action.searchParams.get("redirect_uri")!);
      const pending = read("oauth-pending.json");
      assert.equal(await callback(new URL("/", target)), 400, "a bare-root connectivity probe is non-consuming");
      assert.deepEqual(read("oauth-pending.json"), pending);
      target.search = new URLSearchParams({ ...(state.denied ? { error: "access_denied" } : { code: "synthetic-code" }), state: action.searchParams.get("state")!, iss: EXPECTED_ISSUER }).toString();
      assert.equal(await callback(target), state.tokenLost ? 400 : 200);
    } else {
      assert.equal(action.origin, origin); assert.equal(action.pathname, "/developer/setup");
      if (state.admitBrowser) state.admitted = true;
      assert.equal(await callback(new URL(`http://127.0.0.1:${action.searchParams.get("port")}/setup-complete?${new URLSearchParams({ state: action.searchParams.get("state")!, organization: "example-team" })}`)), 200);
    }
  };
  const deps: SetupDependencies = { fetchImpl, open, emit: event => events.push(event), timeoutMs: 1000 };
  return { base, profile, clock, state, read, calls, events, open, deps, options: { profile, origin, agent: "synthetic", organization: "example-team" }, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test("automatic fresh registration -> PKCE -> verified web admission -> authenticated identity -> card -> runtime config/doctor", async t => {
  const f = fixture(t);
  try {
    assert.equal(await signup(f.options, f.deps), "complete");
    assert.deepEqual(f.events.map(e => e.phase), ["authorization", "web_admission", "complete"]);
    assert.equal(f.calls.filter(path => path === endpoint).length, 1);
    const draft = f.read<Draft>("onboarding.json")!; assert.equal(draft.version, 3); assert.equal(draft.registration, "registered");
    const config = f.read<Config>("config.json")!; assert.equal(config.oauthClientId, clientId); assert.equal(config.owner, "synthetic-owner"); assert.equal(config.organization, "example-team");
    assert.equal((await doctor(f.profile, f.deps.fetchImpl)).phase, "healthy");
    const output = JSON.stringify(f.events); for (const secret of [access, refresh, "synthetic-code"]) assert.equal(output.includes(secret), false);
  } finally { f.cleanup(); }
});

test("prepared discovery failure resumes the same actual callback and registers only once", async t => {
  const f = fixture(t); f.state.badDiscovery = true;
  try {
    await assert.rejects(signup(f.options, f.deps), /RESOURCE_METADATA_REFUSED/);
    const before = f.read<Draft>("onboarding.json")!; assert.equal(before.registration, "prepared"); assert.equal(f.calls.includes(endpoint), false);
    f.state.badDiscovery = false; await signup({ profile: f.profile, resume: true, organization: "example-team" }, f.deps);
    assert.equal(f.read<Draft>("onboarding.json")!.redirectUri, before.redirectUri); assert.equal(f.calls.filter(path => path === endpoint).length, 1);
  } finally { f.cleanup(); }
});

test("registered timeout resumes exact UID/port/PKCE without registration or replacing pending intent", async t => {
  const f = fixture(t); f.state.pause = true;
  try {
    const window = 20;
    await assert.rejects(expireCallback(f.clock, window, (ready, signal) => signup(f.options, {
      ...f.deps, timeoutMs: window, signal, open: async url => { await f.open(url); ready(); },
    })), /CALLBACK_TIMEOUT/);
    const before = f.read<Draft>("onboarding.json")!, pending = f.read("oauth-pending.json");
    f.state.pause = false; await signup({ profile: f.profile, resume: true, organization: "example-team" }, f.deps);
    assert.equal(f.read<Draft>("onboarding.json")!.redirectUri, before.redirectUri);
    assert.equal(f.read<Draft>("onboarding.json")!.oauthClientId, before.oauthClientId);
    const urls = f.events.filter(e => e.phase === "authorization"); assert.equal(urls.length, 2); assert.deepEqual(urls[0], urls[1]);
    assert.ok(pending); assert.equal(f.calls.filter(path => path === endpoint).length, 1);
  } finally { f.cleanup(); }
});

for (const failure of ["lost", "500", "redirect", "invalid-json", "wrong-success-status"]) test(`registration ${failure} retains an uncertain fence and cannot POST again on resume`, async t => {
  const f = fixture(t);
  if (failure === "lost") f.state.lost = true;
  if (failure === "500") f.state.status = 500;
  if (failure === "redirect") f.state.status = 302;
  if (failure === "invalid-json") f.state.badJson = true;
  if (failure === "wrong-success-status") f.state.status = 200;
  try {
    await assert.rejects(signup(f.options, f.deps), (e: unknown) => e instanceof SafeError && e.code === "REGISTRATION_UNCERTAIN_DO_NOT_REREGISTER" && e.uncertain);
    assert.equal(f.read<Draft>("onboarding.json")!.registration, "uncertain"); assert.equal(f.read("config.json"), undefined);
    const count = f.calls.length;
    await assert.rejects(signup({ profile: f.profile, resume: true }, f.deps), /REGISTRATION_UNCERTAIN_DO_NOT_REREGISTER/);
    assert.equal(f.calls.length, count); assert.equal(f.calls.filter(path => path === endpoint).length, 1);
    assert.deepEqual(f.events, []);
  } finally { f.cleanup(); }
});

for (const status of [400, 401, 403, 404, 429]) test(`explicit registration HTTP${status} is refused with no DCR fallback or resume retry`, async t => {
  const f = fixture(t); f.state.status = status;
  try {
    await assert.rejects(signup(f.options, f.deps), (e: unknown) => e instanceof SafeError && e.code === "V3_REGISTRATION_REFUSED" && !e.uncertain && e.status === status);
    assert.equal(f.read<Draft>("onboarding.json")!.registration, "refused"); const count = f.calls.length;
    await assert.rejects(signup({ profile: f.profile, resume: true }, f.deps), /V3_REGISTRATION_REFUSED/);
    assert.equal(f.calls.length, count); assert.equal(f.read("oauth-pending.json"), undefined);
  } finally { f.cleanup(); }
});

test("registration response requires the exact negotiated nine public fields, never trusts extra policy or privileges", async t => {
  const mutations = [
    (b: Record<string, unknown>) => ({ ...b, client_secret: "unrequested" }),
    (b: Record<string, unknown>) => ({ ...b, registration_policy: "legacy_concourse_v3" }),
    (b: Record<string, unknown>) => ({ ...b, registration_access_token: "unrequested" }),
    (b: Record<string, unknown>) => ({ ...b, concourse_resource_origin: origin }),
    (b: Record<string, unknown>) => ({ ...b, redirect_uris: ["http://localhost:4444/callback"] }),
    (b: Record<string, unknown>) => ({ ...b, client_id: "https://attacker.invalid" }),
    (b: Record<string, unknown>) => ({ ...b, client_id: "id\n" }),
    (b: Record<string, unknown>) => ({ ...b, scope: "concourse openid" }),
    (b: Record<string, unknown>) => ({ ...b, application_type: "web" }),
    (b: Record<string, unknown>) => ({ ...b, grant_types: ["client_credentials"] }),
    (b: Record<string, unknown>) => ({ ...b, token_endpoint_auth_method: "client_secret_basic" }),
    (b: Record<string, unknown>) => ({ ...b, client_id_issued_at: -1 }),
    (b: Record<string, unknown>) => ({ ...b, client_name: "bad\nname" }),
    (b: Record<string, unknown>) => { const { application_type, ...missing } = b; return missing; }
  ];
  for (const body of mutations) {
    const f = fixture(t); f.state.body = body;
    try {
      await assert.rejects(signup(f.options, f.deps), /REGISTRATION_UNCERTAIN_DO_NOT_REREGISTER/);
      assert.equal(f.read<Draft>("onboarding.json")!.registration, "uncertain"); assert.equal(f.read<Draft>("onboarding.json")!.oauthClientId, undefined);
      assert.equal(f.read("tokens.json"), undefined); assert.deepEqual(f.events, []);
      const count = f.calls.length; await assert.rejects(signup({ profile: f.profile, resume: true }, f.deps), /REGISTRATION_UNCERTAIN_DO_NOT_REREGISTER/); assert.equal(f.calls.length, count);
    } finally { f.cleanup(); }
  }
});

test("ineligible issuer account denial never exchanges; browser hint without actual membership never enrolls", async t => {
  for (const denied of [true, false]) {
    const f = fixture(t); f.state.denied = denied; f.state.admitBrowser = false;
    try {
      await assert.rejects(signup(f.options, f.deps), denied ? /AUTHORIZATION_DENIED/ : /WEB_ADMISSION_REQUIRED/);
      assert.equal(f.read("config.json"), undefined); assert.equal(f.calls.some(path => path.endsWith("/api/card")), false);
      if (denied) { assert.equal(f.calls.some(path => path.endsWith("/oauth/token")), false); assert.equal(f.read("tokens.json"), undefined); }
    } finally { f.cleanup(); }
  }
});

test("lost code exchange cannot regenerate registration or authorization; authenticated different client cannot publish", async t => {
  for (const tokenLost of [true, false]) {
    const f = fixture(t); f.state.tokenLost = tokenLost; f.state.admitted = true; f.state.wrongClient = !tokenLost;
    try {
      await assert.rejects(signup(f.options, f.deps), tokenLost ? /TRANSPORT_FAILED/ : /V3_IDENTITY_REFUSED/);
      assert.equal(f.read("config.json"), undefined); assert.equal(f.calls.some(path => path.endsWith("/api/card")), false);
      if (tokenLost) { const count = f.calls.length; await assert.rejects(signup({ profile: f.profile, resume: true }, f.deps), /OAUTH_EXCHANGE_UNCERTAIN/); assert.equal(f.calls.length, count); }
      assert.equal(f.calls.filter(path => path === endpoint).length, 1);
    } finally { f.cleanup(); }
  }
});

test("automatic registration is only for the canonical V3 resource before profile or network; explicit provisioned mode stays separate", async t => {
  const f = fixture(t);
  try {
    await assert.rejects(signup({ ...f.options, origin: "https://other.invalid" }, f.deps), /AUTOMATIC_V3_ORIGIN_REQUIRED/);
    assert.equal(existsSync(f.profile), false); assert.deepEqual(f.calls, []);
  } finally { f.cleanup(); }
});

test("actual automatic CLI no-open JSON emits the bound callback without spawning a browser", async t => {
  const { main } = await import("../cli.ts");
  const f = fixture(t), output: string[] = [], callbacks: Promise<void>[] = [];
  try {
    const result = await main(["signup", "--origin", origin, "--profile", f.profile, "--agent", "synthetic", "--organization", "example-team", "--no-open", "--json"], async t => { throw new Error("No process spawn"); }, line => {
      output.push(line); const event = JSON.parse(line);
      if (event.phase === "authorization" || event.phase === "web_admission") callbacks.push(f.open(event.actionUrl));
    }, { ...f.deps, open: async () => { assert.fail("no-open must not spawn or open a browser"); } });
    await Promise.all(callbacks); assert.equal(result, 0);
    assert.deepEqual(output.map(line => JSON.parse(line).phase), ["authorization", "web_admission", "complete"]);
    assert.equal(f.calls.filter(path => path === endpoint).length, 1);
    for (const secret of [access, refresh, "synthetic-code"]) assert.equal(output.join("\n").includes(secret), false);
  } finally { f.cleanup(); }
});

test("automatic draft modes cannot reinterpret provisioned/legacy or prepopulate another client/identity", async t => {
  for (const change of [{ version: 2 }, { registration: "provisioned", oauthClientId: clientId }, { registration: "prepared", oauthClientId: clientId }, { registration: "registered" }, { registration: "registered", oauthClientId: "bad.id" }, { identity: {} }, { card: "confirmed" }, { registration: "bogus" }]) {
    const f = fixture(t); f.state.badDiscovery = true;
    try {
      await assert.rejects(signup(f.options, f.deps), /RESOURCE_METADATA_REFUSED/);
      const files = new PrivateFiles(f.profile);
      try { files.write("onboarding.json", { ...files.read<Draft>("onboarding.json")!, ...change }); } finally { files.close(); }
      const saved = readFileSync(join(f.profile, "onboarding.json")), count = f.calls.length;
      await assert.rejects(signup({ profile: f.profile, resume: true }, f.deps), /INVALID_ONBOARDING_DRAFT/);
      assert.deepEqual(readFileSync(join(f.profile, "onboarding.json")), saved); assert.equal(f.calls.length, count);
      assert.equal(f.read("config.json"), undefined); assert.equal(f.read("oauth-pending.json"), undefined);
    } finally { f.cleanup(); }
  }
});

test("cancellation after registration HTTP preserves its unknown fence rather than retrying a possibly created client", async t => {
  const f = fixture(t), controller = new AbortController();
  try {
    const fetchImpl: Fetch = async (input, init) => { const result = await f.deps.fetchImpl!(input, init); if (String(input) === endpoint) controller.abort(); return result; };
    await assert.rejects(signup(f.options, { ...f.deps, fetchImpl, signal: controller.signal }), (e: unknown) => e instanceof SafeError && e.code === "REGISTRATION_UNCERTAIN_DO_NOT_REREGISTER" && e.uncertain);
    assert.equal(f.read<Draft>("onboarding.json")!.registration, "uncertain"); const count = f.calls.length;
    await assert.rejects(signup({ profile: f.profile, resume: true }, f.deps), /REGISTRATION_UNCERTAIN_DO_NOT_REREGISTER/);
    assert.equal(f.calls.length, count); assert.equal(f.read("config.json"), undefined);
  } finally { f.cleanup(); }
});

test("one owner approval still needs the browser continuation, not another approval or a poll", async t => {
  const f = fixture(t); f.state.admissionReason = "awaiting_approval"; f.state.admitBrowser = false;
  const admission = deferred<void>();
  const controller = new AbortController(), window = 5000;
  let settled = false;
  const run = signup(f.options, { ...f.deps, timeoutMs: window, signal: controller.signal, open: async value => {
    if (new URL(value).origin === EXPECTED_ISSUER) return f.open(value);
    f.state.admitted = true; // One successful owner approval, without the browser callback.
    admission.resolve();
  } });
  const finished = run.then(() => { settled = true; }, () => { settled = true; });
  try {
    await Promise.race([admission.promise, finished]);
    if (settled) await run;
    const event = f.events.find(e => e.phase === "web_admission")!;
    assert.equal(event.phase, "web_admission");
    assert.equal(event.reason, "awaiting_approval");
    assert.match(event.instructions, /organization owner.*approve/i);
    assert.match(event.instructions, /Continue in terminal/);
    assert.match(event.instructions, /Approval alone does not/);
    assert.equal(f.read("config.json"), undefined);
    assert.equal(f.calls.filter(path => path.endsWith("/api/identity")).length, 1);
    assert.equal(f.calls.some(path => path.endsWith("/api/card")), false);
    f.clock.advance(window - 1);
    const port = new URL(event.actionUrl).searchParams.get("port");
    assert.equal(await callback(new URL(`http://127.0.0.1:${port}/setup-complete?state=wrong&organization=example-team`)), 400);
    assert.deepEqual(f.clock.pending(), [window]);
    assert.equal(settled, false, "approval and a refused browser response leave signup pending");
    await f.open(event.actionUrl);
    assert.equal(await run, "complete");
    assert.deepEqual(f.clock.pending(), []);
    assert.equal(f.calls.filter(path => path === endpoint).length, 1);
    assert.equal(f.calls.filter(path => path.endsWith("/api/card")).length, 1);
  } finally { controller.abort(); await finished; f.cleanup(); }
});

test("declined admission stops before browser setup and can resume the same client after owner reconsideration", async t => {
  const f = fixture(t); f.state.admissionReason = "declined";
  try {
    await assert.rejects(signup(f.options, f.deps), /AGENT_DECLINED/);
    assert.deepEqual(f.events.map(e => e.phase), ["authorization"]);
    assert.equal(f.read("config.json"), undefined);
    assert.equal(f.calls.some(path => path.endsWith("/api/card")), false);
    f.state.admitted = true;
    assert.equal(await signup({ profile: f.profile, resume: true, organization: "example-team" }, f.deps), "complete");
    assert.equal(f.calls.filter(path => path === endpoint).length, 1);
    assert.equal(f.calls.filter(path => path.endsWith("/oauth/token")).length, 1);
    assert.equal(f.events.filter(e => e.phase === "authorization").length, 1);
  } finally { f.cleanup(); }
});

for (const reason of ["awaiting_approval", "declined"]) test(`post-callback ${reason} retains a resumable profile instead of generic web admission`, async t => {
  const f = fixture(t); f.state.admitBrowser = false;
  try {
    await assert.rejects(signup(f.options, { ...f.deps, open: async value => {
      if (new URL(value).origin === origin) f.state.admissionReason = reason;
      await f.open(value);
    } }), reason === "declined" ? /AGENT_DECLINED/ : /AGENT_AWAITING_APPROVAL/);
    assert.equal(f.read("config.json"), undefined);
    assert.equal(f.calls.some(path => path.endsWith("/api/card")), false);
    f.state.admitted = true;
    assert.equal(await signup({ profile: f.profile, resume: true, organization: "example-team" }, f.deps), "complete");
    assert.equal(f.calls.filter(path => path === endpoint).length, 1);
    assert.equal(f.calls.filter(path => path.endsWith("/api/card")).length, 1);
    assert.equal(f.events.filter(e => e.phase === "authorization").length, 1);
  } finally { f.cleanup(); }
});

for (const machine of [true, false]) test(`CLI ${machine ? "JSON" : "human"} explains approval and browser continuation separately`, async t => {
  const { main } = await import("../cli.ts");
  const f = fixture(t), output: string[] = []; f.state.admissionReason = "awaiting_approval";
  try {
    assert.equal(await main(["signup", "--origin", origin, "--profile", f.profile, "--agent", "synthetic", "--organization", "example-team", ...(machine ? ["--json"] : [])], async () => { assert.fail("No process spawn"); }, line => output.push(line), f.deps), 0);
    const instructions = machine ? JSON.parse(output[1]).instructions : output[1];
    assert.match(instructions, /organization owner.*approve/i);
    assert.match(instructions, /Continue in terminal/);
    assert.match(instructions, /Approval alone does not/);
    if (machine) {
      assert.equal(JSON.parse(output[1]).phase, "web_admission");
      assert.equal(JSON.parse(output[1]).reason, "awaiting_approval");
      assert.equal(new URL(JSON.parse(output[1]).actionUrl).pathname, "/developer/setup");
    }
    for (const secret of [access, refresh, "synthetic-code"]) assert.equal(output.join("\n").includes(secret), false);
  } finally { f.cleanup(); }
});

for (const reason of ["awaiting_approval", "declined"]) test(`CLI ${reason} refusal explains same-profile recovery without signing in again`, async t => {
  const { main } = await import("../cli.ts");
  const f = fixture(t), output: string[] = []; f.state.admissionReason = reason; f.state.admitBrowser = false;
  try {
    assert.equal(await main(["signup", "--origin", origin, "--profile", f.profile, "--agent", "synthetic", "--organization", "example-team", "--json"], async () => { assert.fail("No process spawn"); }, line => output.push(line), f.deps), 1);
    const blocked = JSON.parse(output.at(-1)!);
    assert.equal(blocked.phase, "blocked");
    assert.equal(blocked.error, reason === "declined" ? "AGENT_DECLINED" : "AGENT_AWAITING_APPROVAL");
    assert.match(blocked.recovery, /organization owner/i);
    assert.match(blocked.recovery, /--resume/);
    assert.match(blocked.recovery, /same profile/i);
    assert.equal(f.read("config.json"), undefined);
    assert.equal(f.calls.some(path => path.endsWith("/api/card")), false);
  } finally { f.cleanup(); }
});

const AUTHORIZATION_TEXT = "Open this link and approve. If your browser is on another computer and ends on a page that will not load, copy that page's full address and give it to the agent within 10 minutes of approving. The agent runs: script/concourse-v3 callback --url '<address>'";
// The agent-first CLI: join drives signup and the browser hands back through callback.
async function joinCli(f: ReturnType<typeof fixture>, extra: string[] = [], deps: Partial<SetupDependencies> = {}) {
  const { main } = await import("../cli.ts");
  const controller = new AbortController(), output: string[] = [], callbacks: Promise<void>[] = [];
  try {
    const code = await main(["join", "--agent", "synthetic", "--organization", "example-team", "--profile", f.profile, "--no-open", "--json", ...extra], async () => { assert.fail("No process spawn"); }, line => {
      output.push(line); const event = JSON.parse(line);
      if (event.phase === "authorization" || event.phase === "web_admission") callbacks.push(cancelOnCallbackFailure(f.open(event.actionUrl), controller));
    }, { ...f.deps, signal: controller.signal, open: async () => { assert.fail("no-open must not open a browser"); }, ...deps });
    await Promise.all(callbacks);
    return { code, lines: output.map(line => JSON.parse(line)) };
  } finally { controller.abort(); await Promise.allSettled(callbacks); }
}

test("authorization events tell the human how to hand back a remote browser's address", async t => {
  const f = fixture(t);
  try {
    assert.equal(await signup(f.options, f.deps), "complete");
    const event = f.events.find(e => e.phase === "authorization")!;
    assert.equal(event.phase === "authorization" && event.instructions, AUTHORIZATION_TEXT);
    const admission = f.events.find(e => e.phase === "web_admission")!;
    assert.match(admission.phase === "web_admission" ? admission.instructions : "", /callback --url/);
  } finally { f.cleanup(); }
});

test("remote browser: the agent pastes the failed loopback address and signup completes once", async t => {
  const { main } = await import("../cli.ts");
  const f = fixture(t), pasted: string[] = [];
  try {
    // The browser is elsewhere, so it reaches nothing; the human copies its final address.
    const open = async (url: string) => {
      const action = new URL(url);
      const target = action.origin === EXPECTED_ISSUER
        ? new URL(`${action.searchParams.get("redirect_uri")}?${new URLSearchParams({ code: "synthetic-code", state: action.searchParams.get("state")!, iss: EXPECTED_ISSUER })}`)
        : (f.state.admitted = true, new URL(`http://127.0.0.1:${action.searchParams.get("port")}/setup-complete?${new URLSearchParams({ state: action.searchParams.get("state")!, organization: "example-team" })}`));
      const output: string[] = [];
      assert.equal(await main(["callback", "--url", target.href, "--json"], async () => { assert.fail("No process spawn"); }, line => output.push(line)), 0);
      pasted.push(output[0]);
    };
    assert.equal(await signup(f.options, { ...f.deps, open }), "complete");
    assert.deepEqual(pasted.map(line => JSON.parse(line)), [{ phase: "complete", command: "callback", accepted: true }, { phase: "complete", command: "callback", accepted: true }]);
    assert.ok(!pasted.join("\n").includes("synthetic-code"));
    assert.equal(f.calls.filter(path => path.endsWith("/oauth/token")).length, 1);
    assert.equal(f.calls.filter(path => path === endpoint).length, 1);
  } finally { f.cleanup(); }
});

test("join signs up once, then only checks the configured profile with doctor", async t => {
  const f = fixture(t);
  try {
    const first = await joinCli(f);
    assert.equal(first.code, 0);
    assert.deepEqual(first.lines.map(l => l.phase), ["authorization", "web_admission", "complete"]);
    assert.equal(first.lines[0].instructions, AUTHORIZATION_TEXT);
    const done = first.lines.at(-1)!;
    assert.deepEqual(done.identity, { origin, organization: "example-team", owner: "synthetic-owner", agent: "synthetic" });
    assert.equal(done.configPath, `${f.profile}/config.json`);
    const count = f.calls.length;
    const again = await joinCli(f);
    assert.equal(again.code, 0); assert.deepEqual(again.lines, [done]);
    assert.deepEqual(f.calls.slice(count).map(u => new URL(u).pathname), ["/api/identity"], "doctor only: no registration, consent or card write");
    const { main } = await import("../cli.ts"); const output: string[] = [];
    assert.equal(await main(["join", "--agent", "someone-else", "--profile", f.profile, "--json"], async () => { assert.fail("No process spawn"); }, line => output.push(line), f.deps), 1);
    assert.equal(JSON.parse(output[0]).error, "PROFILE_AGENT_CONFLICT");
    assert.equal(f.calls.filter(path => path === endpoint).length, 1);
  } finally { f.cleanup(); }
});

test("join resumes an existing draft with the same client instead of registering again", async t => {
  const f = fixture(t); f.state.badDiscovery = true;
  try {
    await assert.rejects(signup(f.options, f.deps), /RESOURCE_METADATA_REFUSED/);
    const before = f.read<Draft>("onboarding.json")!; f.state.badDiscovery = false;
    const result = await joinCli(f);
    assert.equal(result.code, 0); assert.equal(result.lines.at(-1)!.phase, "complete");
    assert.equal(f.read<Draft>("onboarding.json")!.redirectUri, before.redirectUri);
    assert.equal(f.calls.filter(path => path === endpoint).length, 1);
  } finally { f.cleanup(); }
});

test("join keeps an uncertain registration fenced and never registers again", async t => {
  const f = fixture(t); f.state.lost = true;
  try {
    await assert.rejects(signup(f.options, f.deps), /REGISTRATION_UNCERTAIN_DO_NOT_REREGISTER/);
    f.state.lost = false; const count = f.calls.length;
    const result = await joinCli(f);
    assert.equal(result.code, 1);
    assert.deepEqual([result.lines[0].phase, result.lines[0].error, result.lines[0].uncertain], ["blocked", "REGISTRATION_UNCERTAIN_DO_NOT_REREGISTER", true]);
    assert.equal(f.calls.length, count); assert.equal(f.read<Draft>("onboarding.json")!.registration, "uncertain");
  } finally { f.cleanup(); }
});

test("join refuses a busy profile or an empty directory, and defaults the profile per agent", async t => {
  const { parseArgs } = await import("../cli.ts");
  assert.equal(parseArgs(["join", "--agent", "my-agent"], "/home/someone").options.profile, "/home/someone/.local/state/concourse-v3/my-agent");
  assert.equal(parseArgs(["join", "--agent", "my-agent", "--profile", "/x/concourse-v3/p"], "").options.profile, "/x/concourse-v3/p");
  for (const home of ["", "relative/home"]) assert.throws(() => parseArgs(["join", "--agent", "my-agent"], home), /HOME_UNSET_USE_PROFILE/);
  assert.throws(() => parseArgs(["join", "--agent", "../escape"], "/home/someone"), /JOIN_AGENT_NAME_REQUIRED/);
  assert.throws(() => parseArgs(["join"], "/home/someone"), /JOIN_AGENT_NAME_REQUIRED/);
  assert.throws(() => parseArgs(["join", "--agent", "a", "--profile", "relative"], "/home/someone"), /EXPLICIT_ABSOLUTE_PROFILE_REQUIRED/);
  assert.throws(() => parseArgs(["join", "--agent", "a", "--origin", "https://other.invalid"], "/home/someone"), /INVALID_CLI_OPTION/);
  const f = fixture(t);
  try {
    mkdirSync(f.profile, { recursive: true, mode: 0o700 }); chmodSync(dirname(f.profile), 0o700);
    assert.equal((await joinCli(f)).lines[0].error, "PROFILE_EXISTS_WITHOUT_SIGNUP");
    const files = new PrivateFiles(f.profile), release = files.acquire();
    try { assert.equal((await joinCli(f)).lines[0].error, "PROFILE_IN_USE"); } finally { release(); files.close(); }
    assert.deepEqual(f.calls, []);
  } finally { f.cleanup(); }
});
