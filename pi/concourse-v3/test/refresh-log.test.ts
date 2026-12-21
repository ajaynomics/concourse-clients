import test from "node:test";
import assert from "node:assert/strict";
import { TokenClient, type Config } from "../src/auth.ts";
import { SafeError } from "../src/http.ts";
import { MAX_DISPATCHES } from "../src/refresh.ts";
import { config, identity, profile, response } from "./helpers.ts";

const canonical: Config = {
  ...config,
  origin: "https://concourse.krishnan.ca",
  issuer: "https://app.krishnan.ca",
  tokenEndpoint: "https://app.krishnan.ca/oauth/token",
  authorizationEndpoint: "https://app.krishnan.ca/oauth/authorize",
  auth: { kind: "oauth", redirectUri: "http://127.0.0.1:4555/callback" },
};
const unmarkedConfig: Config = {
  ...config,
  authorizationEndpoint: "https://issuer.invalid/authorize",
  auth: { kind: "oauth", redirectUri: "http://127.0.0.1:4555/callback" },
};
const CANARY_ACCESS = "canary_access_token_xyzzy"; // gitleaks:allow
const CANARY_REFRESH = "canary_refresh_token_xyzzy"; // gitleaks:allow
const CANARY_BODY = "canary_upstream_error_body_xyzzy";

const capability = () => ({
  version: 1,
  header: "Idempotency-Key",
  key_format: "sf-string-uuid-v4",
  dispatch_header: "Concourse-Refresh-Dispatch",
  window_seconds: 86400,
  max_dispatches_per_exchange: 8,
  max_reissues: 3,
  max_conflict_retries: 4,
  mode: "replace_unconsumed_successor",
  successor_consumption: "refresh_token_rotation",
  late_request_behavior: "reject_without_family_revocation",
  scope: "concourse",
  resources: [canonical.origin, `${canonical.origin}/mcp`],
});
const metadata = () => ({ issuer: canonical.issuer, token_endpoint: canonical.tokenEndpoint, concourse_refresh_idempotency: capability() });
const oldTokens = (c = canonical) => ({
  access: CANARY_ACCESS,
  refresh: CANARY_REFRESH,
  expires: 1,
  resource: c.origin,
  clientId: c.oauthClientId,
  issuer: c.issuer,
});

function assertNoSecrets(lines: string[]) {
  for (const line of lines) {
    assert.equal(line.includes(CANARY_ACCESS), false, `access token leaked in log: ${line}`);
    assert.equal(line.includes(CANARY_REFRESH), false, `refresh token leaked in log: ${line}`);
    assert.equal(line.includes(CANARY_BODY), false, `body leaked in log: ${line}`);
  }
}

test("discovery 503 and network failure each log one secret-free keep_token line", async () => {
  const p = profile();
  const logs: string[] = [];
  try {
    p.files.acquire();
    p.files.write("tokens.json", oldTokens());

    let mode: "http503" | "netdrop" = "http503";
    const client = new TokenClient(
      canonical,
      p.files,
      async () => {
        if (mode === "http503") return new Response(CANARY_BODY, { status: 503 });
        throw Object.assign(new TypeError(`connect failed: ${CANARY_BODY}`), { cause: { code: "ECONNRESET" } });
      },
      () => 1_000_000,
      () => {},
      async () => {},
      line => logs.push(line),
    );

    await assert.rejects(client.token(), /HTTP_REFUSED_503/);
    assert.deepEqual(logs, ["concourse-v3 oauth phase=discover status=503 decision=keep_token"]);

    mode = "netdrop";
    logs.length = 0;
    await assert.rejects(client.token(), /TRANSPORT_FAILED/);
    assert.deepEqual(logs, ["concourse-v3 oauth phase=discover network=ECONNRESET decision=keep_token"]);
    assertNoSecrets(logs);
  } finally {
    p.cleanup();
  }
});

test("marked refresh logs exact secret-free status, network, dispatch, and decision across ok, retry_eligible, conflict, refused, and fenced", async () => {
  const p = profile();
  const logs: string[] = [];
  try {
    p.files.acquire();
    p.files.write("tokens.json", oldTokens());

    let nextPost: (headers: Headers) => Promise<Response> | Response = async () => new Response(CANARY_BODY, { status: 503 });
    const client = new TokenClient(
      canonical,
      p.files,
      async (url, init) => {
        const href = String(url);
        if (href.endsWith("/.well-known/oauth-authorization-server")) return response(metadata());
        if (href === `${canonical.origin}/api/identity`) {
          return response({ ...identity, organization: canonical.organization, owner: canonical.owner, handle: canonical.agent });
        }
        return nextPost(new Headers(init?.headers));
      },
      () => 1_000_000,
      () => {},
      async () => {},
      line => logs.push(line),
    );

    // 1. Marked POST 503 -> dispatch=1 retry_eligible
    await assert.rejects(client.token(), /HTTP_REFUSED_503/);
    assert.deepEqual(logs.splice(0), ["concourse-v3 oauth phase=refresh status=503 dispatch=1 decision=retry_eligible"]);

    // 2. Marked POST network drop -> dispatch=2 retry_eligible
    nextPost = async () => { throw Object.assign(new TypeError(CANARY_BODY), { cause: { code: "ECONNRESET" } }); };
    await assert.rejects(client.token(), /TRANSPORT_FAILED/);
    assert.deepEqual(logs.splice(0), ["concourse-v3 oauth phase=refresh network=ECONNRESET dispatch=2 decision=retry_eligible"]);

    // 3. Marked POST 409 conflict -> dispatch=3 conflict
    nextPost = headers => {
      const key = JSON.parse(headers.get("Idempotency-Key")!);
      return new Response(
        JSON.stringify({
          type: "urn:ajent:oauth:refresh-idempotency-in-progress",
          title: "Refresh exchange is processing",
          status: 409,
          error: "concourse_refresh_in_progress",
          concourse_refresh_idempotency: { version: 1, key, dispatch: 3 },
        }),
        { status: 409, headers: { "content-type": "application/problem+json", "cache-control": "no-store", "retry-after": "1" } },
      );
    };
    await assert.rejects(client.token(), /REFRESH_IN_PROGRESS/);
    assert.deepEqual(logs.splice(0), ["concourse-v3 oauth phase=refresh status=409 dispatch=3 decision=conflict"]);

    // 4. Marked POST 200 ok -> dispatch=4 ok
    nextPost = headers => {
      const key = JSON.parse(headers.get("Idempotency-Key")!);
      const dispatch = Number(headers.get("Concourse-Refresh-Dispatch"));
      return response({
        access_token: "new.access.token",
        refresh_token: "new.refresh.token",
        token_type: "Bearer",
        expires_in: 3600,
        scope: "concourse",
        concourse_refresh_idempotency: { version: 1, key, dispatch, generation: 1, expires_at: 2_000_000 },
      });
    };
    assert.equal(await client.token(), "new.access.token");
    assert.deepEqual(logs.splice(0), ["concourse-v3 oauth phase=refresh status=200 dispatch=4 decision=ok"]);
  } finally {
    assertNoSecrets(logs);
    p.cleanup();
  }
});

test("marked refresh logs refused on 400 and fenced on 422 and dispatch exhaustion", async () => {
  for (const [status, expectedDecision, errMatch] of [
    [400, "refused", /OPERATOR_OAUTH_REQUIRED/],
    [422, "fenced", /HTTP_REFUSED_422/],
  ] as const) {
    const p = profile();
    const logs: string[] = [];
    try {
      p.files.acquire();
      p.files.write("tokens.json", oldTokens());
      const client = new TokenClient(
        canonical,
        p.files,
        async url => String(url).endsWith("/.well-known/oauth-authorization-server")
          ? response(metadata())
          : new Response(CANARY_BODY, { status }),
        () => 1_000_000,
        () => {},
        async () => {},
        line => logs.push(line),
      );
      await assert.rejects(client.token(), errMatch);
      assert.deepEqual(logs, [`concourse-v3 oauth phase=refresh status=${status} dispatch=1 decision=${expectedDecision}`]);
      assertNoSecrets(logs);
    } finally {
      p.cleanup();
    }
  }

  // Dispatch 8 exhaustion logs dispatch=8 decision=fenced
  const p = profile();
  const logs: string[] = [];
  try {
    p.files.acquire();
    p.files.write("tokens.json", oldTokens());
    const client = new TokenClient(
      canonical,
      p.files,
      async url => String(url).endsWith("/.well-known/oauth-authorization-server")
        ? response(metadata())
        : new Response(CANARY_BODY, { status: 503 }),
      () => 1_000_000,
      () => {},
      async () => {},
      line => logs.push(line),
    );
    for (let i = 1; i < MAX_DISPATCHES; i++) {
      await assert.rejects(client.token(), (e: unknown) => e instanceof SafeError && e.code === "HTTP_REFUSED_503");
    }
    await assert.rejects(client.token(), /OAUTH_EXCHANGE_UNCERTAIN/);
    assert.equal(logs.length, MAX_DISPATCHES);
    assert.equal(logs.at(-1), `concourse-v3 oauth phase=refresh status=503 dispatch=${MAX_DISPATCHES} decision=fenced`);
    assertNoSecrets(logs);
  } finally {
    p.cleanup();
  }
});

test("unmarked refresh logs keep_token on 503 and fenced on 500", async () => {
  for (const [status, expectedDecision] of [[503, "keep_token"], [500, "fenced"]] as const) {
    const p = profile();
    const logs: string[] = [];
    try {
      p.files.acquire();
      p.files.write("tokens.json", oldTokens(unmarkedConfig));
      const client = new TokenClient(
        unmarkedConfig,
        p.files,
        async () => new Response(CANARY_BODY, { status }),
        () => 1_000_000,
        () => {},
        async () => {},
        line => logs.push(line),
      );
      await assert.rejects(client.token(), (e: unknown) => e instanceof SafeError && e.code === `HTTP_REFUSED_${status}`);
      assert.deepEqual(logs, [`concourse-v3 oauth phase=refresh status=${status} decision=${expectedDecision}`]);
      assertNoSecrets(logs);
    } finally {
      p.cleanup();
    }
  }
});

test("marked refresh logs retry_eligible on an edge 530 and a redirect", async () => {
  const p = profile(), logs: string[] = [];
  let status = 530;
  try {
    p.files.acquire(); p.files.write("tokens.json", oldTokens());
    const client = new TokenClient(canonical, p.files, async url => String(url).endsWith("/.well-known/oauth-authorization-server")
      ? response(metadata()) : new Response(CANARY_BODY, { status, headers: { location: "https://edge.example.test/" } }),
    () => 1_000_000, () => {}, async () => {}, line => logs.push(line));
    await assert.rejects(client.token(), /HTTP_REFUSED_530/);
    status = 302; await assert.rejects(client.token(), /REDIRECT_REFUSED/);
    assert.deepEqual(logs, ["concourse-v3 oauth phase=refresh status=530 dispatch=1 decision=retry_eligible", "concourse-v3 oauth phase=refresh dispatch=2 decision=retry_eligible"]);
    assertNoSecrets(logs);
  } finally { p.cleanup(); }
});

// The issuer may serve other hosts too (it lists them all); only this client's two are its business.
const ours = () => [canonical.origin, `${canonical.origin}/mcp`];
const others = ["https://concourse.example.test", "https://concourse.example.test/mcp"];
const UNMARKED = (missing: string) => `concourse-v3 oauth phase=discover missing=${missing}: the issuer offers no refresh recovery for this resource, so this refresh has no replay key and a lost answer will need a new sign-in`;
// resources: the capability's list; undefined, no capability; a number, that HTTP status for the metadata.
function discoveredClient(p: ReturnType<typeof profile>, resources: string[] | undefined | number, posts: Headers[], log?: (line: string) => void) {
  return new TokenClient(
    canonical,
    p.files,
    async (url, init) => {
      if (String(url).endsWith("/.well-known/oauth-authorization-server")) {
        if (typeof resources === "number") return new Response("gone", { status: resources });
        return response(resources ? { ...metadata(), concourse_refresh_idempotency: { ...capability(), resources } } : { issuer: canonical.issuer, token_endpoint: canonical.tokenEndpoint });
      }
      posts.push(new Headers(init?.headers));
      return new Response(CANARY_BODY, { status: 503 });
    },
    () => 1_000_000,
    () => {},
    async () => {},
    log,
  );
}

test("a refresh stays marked when the issuer also lists resources for other hosts", async () => {
  for (const resources of [[...ours(), ...others], [...others, ...ours().reverse()]]) {
    const p = profile();
    const logs: string[] = [], posts: Headers[] = [];
    try {
      p.files.acquire();
      p.files.write("tokens.json", oldTokens());
      await assert.rejects(discoveredClient(p, resources, posts, line => logs.push(line)).token(), /HTTP_REFUSED_503/);
      assert.equal(posts.length, 1);
      assert.match(posts[0].get("idempotency-key") ?? "", /^"[0-9a-f-]{36}"$/);
      assert.equal(p.files.read<{ phase: string }>("oauth-exchange.json")?.phase, "retry-eligible");
      assert.deepEqual(logs, ["concourse-v3 oauth phase=refresh status=503 dispatch=1 decision=retry_eligible"]);
    } finally {
      p.cleanup();
    }
  }
});

test("an unmarked refresh first says, in one line, which resource the issuer's recovery lacks", async () => {
  const cases: [string[] | undefined | number, string][] = [
    [[canonical.origin, ...others], `${canonical.origin}/mcp`],
    [[`${canonical.origin}/mcp`, ...others], canonical.origin],
    [[...ours(), canonical.origin], canonical.origin],
    [undefined, "concourse_refresh_idempotency"],
    [404, "concourse_refresh_idempotency"],
    [410, "concourse_refresh_idempotency"],
  ];
  for (const [resources, missing] of cases) {
    const p = profile();
    const logs: string[] = [], posts: Headers[] = [];
    try {
      p.files.acquire();
      p.files.write("tokens.json", oldTokens());
      await assert.rejects(discoveredClient(p, resources, posts, line => logs.push(line)).token(), /HTTP_REFUSED_503/);
      assert.equal(posts.length, 1);
      assert.equal(posts[0].get("idempotency-key"), null);
      assert.deepEqual(logs, [UNMARKED(missing), "concourse-v3 oauth phase=refresh status=503 decision=keep_token"]);
      assertNoSecrets(logs);
    } finally {
      p.cleanup();
    }
  }
});

test("with no log hook, the unmarked refresh line goes to stderr", async () => {
  const p = profile();
  const written: string[] = [], posts: Headers[] = [];
  const write = process.stderr.write;
  try {
    p.files.acquire();
    p.files.write("tokens.json", oldTokens());
    process.stderr.write = ((chunk: string) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
    await assert.rejects(discoveredClient(p, [canonical.origin, ...others], posts).token(), /HTTP_REFUSED_503/);
  } finally {
    process.stderr.write = write;
    p.cleanup();
  }
  assert.deepEqual(written, [`${UNMARKED(`${canonical.origin}/mcp`)}\n`]);
});

test("a bare true fence is an unknown refresh: no request, and one plain line asking for a new sign-in", async () => {
  const p = profile();
  let calls = 0;
  try {
    p.files.acquire();
    p.files.write("tokens.json", oldTokens());
    p.files.write("oauth-exchange.json", true);
    const client = new TokenClient(canonical, p.files, async () => { calls++; return new Response(CANARY_BODY, { status: 503 }); }, () => 1_000_000, () => {}, async () => {});
    await assert.rejects(client.token(), (e: unknown) => {
      assert.ok(e instanceof SafeError);
      assert.equal(e.code, "OAUTH_EXCHANGE_UNCERTAIN");
      assert.equal(e.hint, "This profile's last token refresh went without a replay key and its answer was lost, so the issuer may already have replaced the token. Sign in again: script/concourse-v3 login --profile <this-profile-directory>");
      assert.equal(e.hint.includes("\n"), false);
      return true;
    });
    assert.equal(calls, 0);
    assert.equal(p.files.read("oauth-exchange.json"), true);
  } finally {
    p.cleanup();
  }
});
