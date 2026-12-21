import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { PrivateFiles } from "./storage.ts";
import { httpsUrl, json, refreshFetch, safeFetch, SafeError, validOrganizationSlug, type Fetch } from "./http.ts";
import { object } from "./types.ts";
import { Client } from "./client.ts";
import { withBackoff } from "./backoff.ts";
import { DEVICE_GRANT, definiteDeviceAnswer, deviceAnswers } from "./device.ts";
import { committed, commitReceipt, fingerprint, keepUnmarkedRefreshStatus, markRequest, newExchange, parseExchange, manuallyRecoverable, refreshBinding, reserveDispatch, responseReceipt, resumable, sameExchange, supportsRecovery, transientRefreshStatus, validatedConflict, validBearer, validRefresh, type RecoveryCapability, type RefreshCommit, type RefreshExchange, type VerifiedIdentity } from "./refresh.ts";
export interface AuthConfig {
  version: 3; origin: string; oauthClientId: string;
  issuer: string; tokenEndpoint: string; authorizationEndpoint?: string;
  auth: { kind: "client_credentials"; clientSecret: string } | { kind: "oauth"; redirectUri: string };
}
export interface Config extends AuthConfig { organization: string; owner: string; agent: string }
export function validateAuthConfig(c: AuthConfig): AuthConfig {
  if (!c || c.version !== 3) throw new SafeError("INVALID_V3_CONFIG");
  const origin = httpsUrl(c.origin), issuer = httpsUrl(c.issuer);
  if (origin.origin !== c.origin) throw new SafeError("EXPECTED_EXACT_ORIGIN");
  if (httpsUrl(c.tokenEndpoint).origin !== issuer.origin) throw new SafeError("TOKEN_ORIGIN_REFUSED");
  if (typeof c.oauthClientId !== "string" || !c.oauthClientId || c.oauthClientId.length > 2048 || /[\x00-\x20\x7f]/.test(c.oauthClientId)) throw new SafeError("INVALID_CLIENT_ID");
  if (c.auth?.kind === "oauth") {
    const match = /^http:\/\/127\.0\.0\.1:(\d+)\/callback$/.exec(c.auth.redirectUri);
    if (!c.authorizationEndpoint || httpsUrl(c.authorizationEndpoint).origin !== issuer.origin || !match || Number(match[1]) < 1024 || Number(match[1]) > 65535) throw new SafeError("INVALID_OAUTH_CONFIG");
  } else if (c.auth?.kind !== "client_credentials" || !c.auth.clientSecret) throw new SafeError("INVALID_AUTH_CONFIG");
  return structuredClone(c);
}
export function validateConfig(c: Config): Config {
  validateAuthConfig(c);
  if (!validOrganizationSlug(c.organization)) throw new SafeError("INVALID_EXPECTED_IDENTITY");
  for (const s of [c.owner, c.agent]) if (typeof s !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(s)) throw new SafeError("INVALID_EXPECTED_IDENTITY");
  return structuredClone(c);
}
interface CodeCommit { version: 1; id: string; ownerEpoch: string; bindingFingerprint: string; fenceFingerprint: string; accessFingerprint: string; successorFingerprint: string; expires: number; identity?: VerifiedIdentity }
interface CodeExchange { version: 1; id: string; ownerEpoch: string; bindingFingerprint: string; fenceFingerprint: string; phase: "dispatch-uncertain" | "committing"; commit?: CodeCommit }
interface Tokens { access: string; refresh?: string; expires: number; resource: string; clientId: string; issuer: string; refreshExpiresAt?: number; refreshCommit?: RefreshCommit; codeCommit?: CodeCommit }
const validExpiry = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
function expiresFromSeconds(seconds: unknown, since: number): number | undefined {
  if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds < 0) return;
  const end = since + seconds * 1000;
  if (validExpiry(end)) return end;
}
const unresolved = (fence: unknown): boolean => fence !== undefined && fence !== false;
const snapshot = (value: unknown): string => fingerprint(JSON.stringify(value ?? null));
const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/.test(value);
// A bare true fence is an unmarked refresh whose answer never landed: the issuer may have replaced
// the token, and an unmarked refresh has no replay, so only a sign-in settles it.
const UNKNOWN_REFRESH = "This profile's last token refresh went without a replay key and its answer was lost, so the issuer may already have replaced the token. Sign in again: script/concourse-v3 login --profile <this-profile-directory>";
const NO_KEY_RECOVERY = "This profile's last token refresh went without a replay key, so recover-refresh has nothing to resume. It needs a new sign-in: script/concourse-v3 login --profile <this-profile-directory>";
const signInRequired = (status?: number) => new SafeError("OPERATOR_OAUTH_REQUIRED", false, status, {}, "The issuer refused this refresh token. Sign in again with script/concourse-v3 login");
// Long enough for a human to read, sign in and approve, possibly from another computer.
export const AUTHORIZATION_WINDOW_MS = 15 * 60_000;
interface Pending { state: string; verifier: string; expires: number; resource: string; clientId: string; issuer: string; redirectUri: string; fresh?: true }
type OAuthResponseStep = "response" | "processing-journal" | "parse" | "token" | "receipt" | "identity" | "save" | "settle";
// Keep only a fixed step, without changing what the caller catches or logs.
const oauthResponseSteps = new WeakMap<object, OAuthResponseStep>();
export const oauthResponseStep = (error: unknown): OAuthResponseStep | undefined =>
  typeof error === "object" && error !== null ? oauthResponseSteps.get(error) : undefined;
// Authentication is independently usable during onboarding; runtime identity remains strict.
export type RefreshDecision = "ok" | "keep_token" | "retry_eligible" | "conflict" | "refused" | "fenced";
export interface RefreshLogEvent {
  phase: "discover" | "refresh";
  status?: number;
  network?: string;
  dispatch?: number;
  decision: RefreshDecision;
}
const NETWORK_CODE = /^[A-Z][A-Z0-9_]{1,39}$/;
export function formatRefreshLog(event: RefreshLogEvent): string {
  const parts = [`concourse-v3 oauth phase=${event.phase}`];
  if (Number.isInteger(event.status)) parts.push(`status=${event.status}`);
  if (event.network && NETWORK_CODE.test(event.network)) parts.push(`network=${event.network}`);
  if (Number.isInteger(event.dispatch)) parts.push(`dispatch=${event.dispatch}`);
  parts.push(`decision=${event.decision}`);
  return parts.join(" ");
}
const statusOf = (error: unknown): number | undefined =>
  error instanceof SafeError && Number.isInteger(error.status) ? error.status : undefined;
const networkOf = (error: unknown): string | undefined => {
  const raw = error instanceof SafeError ? error.details.network : undefined;
  return typeof raw === "string" && NETWORK_CODE.test(raw) ? raw : undefined;
};
export class TokenClient {
  readonly config: AuthConfig;
  private files: PrivateFiles;
  private fetchImpl: Fetch;
  private now: () => number;
  private lifetime: () => void;
  private pause: (milliseconds: number) => Promise<unknown>;
  private onRefreshLog?: (line: string) => void;
  private inFlight?: Promise<string>;
  private exchanging = false;
  private poisoned = false;
  private readonly ownerEpoch?: string;
  constructor(config: AuthConfig, files: PrivateFiles, fetchImpl: Fetch = fetch, now = Date.now, lifetime: () => void = () => {}, pause: (milliseconds: number) => Promise<unknown> = wait, onRefreshLog?: (line: string) => void) {
    this.config = config;
    this.files = files;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.lifetime = lifetime;
    this.pause = pause;
    this.onRefreshLog = onRefreshLog;
    validateAuthConfig(config);
    if (config.auth.kind === "oauth" && files.ownsConsumer()) this.ownerEpoch = files.consumerEpoch();
  }
  private guard(): void {
    this.lifetime();
    if (this.ownerEpoch !== undefined && !this.files.ownsConsumer(this.ownerEpoch)) throw new SafeError("OAUTH_RESPONSE_SUPERSEDED");
    if (this.poisoned) throw new SafeError("OAUTH_STORAGE_UNCERTAIN", true);
  }
  private write(name: string, value: unknown): void {
    this.guard();
    try { this.files.write(name, value); } catch (e) { this.poisoned = true; throw e; }
    this.guard();
  }
  private expectedConfig(): Config | undefined {
    if (!("organization" in this.config) || !("owner" in this.config) || !("agent" in this.config)) return;
    return validateConfig(this.config as Config);
  }
  token({ recoverProcessing = false } = {}): Promise<string> {
    this.guard();
    if (recoverProcessing && this.inFlight) throw new SafeError("OAUTH_EXCHANGE_IN_PROGRESS");
    if (!this.inFlight) this.inFlight = this.acquire(recoverProcessing).finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }
  private matches(t: Tokens): boolean { return t.resource === this.config.origin && t.clientId === this.config.oauthClientId && t.issuer === this.config.issuer; }
  private savedResponseUsable(exchange: RefreshExchange, stored: Tokens): boolean {
    return !!exchange.response && this.matches(stored) && validRefresh(stored.refresh) &&
      exchange.parentFingerprint === fingerprint(stored.refresh) && exchange.response.expires > this.now() &&
      this.files.read("oauth-pending.json") == null;
  }
  // The one exception to identity-before-commit: a saved successor whose access
  // token died before its identity check. Its dead access token is never sent; its
  // refresh token goes only to the pinned issuer, whose next token is checked first.
  private successorOutlived(exchange: RefreshExchange, stored: Tokens): boolean {
    return exchange.phase === "received" && !!exchange.response && this.matches(stored) && validRefresh(stored.refresh) &&
      exchange.parentFingerprint === fingerprint(stored.refresh) && exchange.response.expires <= this.now() &&
      this.files.read("oauth-pending.json") == null;
  }
  // A kill between saving that successor and clearing its journal leaves this.
  private successorAdopted(exchange: RefreshExchange, stored: Tokens): boolean {
    return exchange.phase === "received" && !!exchange.response && this.matches(stored) && exchange.response.refresh === stored.refresh &&
      this.files.read("oauth-pending.json") == null;
  }
  // Health reads time only, from the same atomic record as the current grant.
  refreshExpiresAt(): number | undefined {
    if (this.config.auth.kind !== "oauth") return;
    const stored = this.files.read<Tokens>("tokens.json");
    if (stored && this.matches(stored) && validRefresh(stored.refresh) && validExpiry(stored.refreshExpiresAt)) return stored.refreshExpiresAt;
  }
  private async acquire(recoverProcessing: boolean): Promise<string> {
    this.guard(); const stored = this.files.read<Tokens>("tokens.json");
    if (stored && !this.matches(stored)) throw new SafeError("TOKEN_BINDING_MISMATCH");
    if (recoverProcessing) return this.recoverProcessing(stored);
    const cached = stored && stored.expires > this.now() + 60_000 && validBearer(stored.access);
    if (this.config.auth.kind === "client_credentials") return cached ? stored.access : this.grant({ grant_type: "client_credentials" });
    const codeFence = this.files.read<unknown>("oauth-code-exchange.json");
    const codeSettled = stored && this.codeCommitted(codeFence, stored);
    if (codeSettled) {
      this.files.consumerEpoch();
      this.write("oauth-exchange.json", false);
      this.write("oauth-code-exchange.json", false);
    }
    if (!stored?.refresh) { if (cached) return stored.access; throw new SafeError("OPERATOR_OAUTH_REQUIRED"); }
    const fence = this.files.read<unknown>("oauth-exchange.json"), expected = this.expectedConfig();
    let exchange = expected ? parseExchange(fence, refreshBinding(expected)) : undefined;
    // Only an exact commit-ready journal and atomic credentials/identity receipt
    // can settle an interrupted clear, even after that access token expires.
    const settled = exchange && committed(exchange, stored.refreshCommit, stored);
    if (settled) { this.files.consumerEpoch(); this.write("oauth-exchange.json", false); exchange = undefined; }
    if (cached) return stored.access;
    if (unresolved(codeFence) && !codeSettled) throw new SafeError("OAUTH_EXCHANGE_UNCERTAIN", true);
    if (!settled && exchange && stored && this.successorOutlived(exchange, stored)) {
      const { access, refresh, expires, refreshExpiresAt } = exchange.response!;
      const successor: Tokens = { access, refresh, expires, resource: stored.resource, clientId: stored.clientId, issuer: stored.issuer,
        ...(refreshExpiresAt ?? stored.refreshExpiresAt) !== undefined ? { refreshExpiresAt: refreshExpiresAt ?? stored.refreshExpiresAt } : {} };
      this.files.consumerEpoch();
      this.write("tokens.json", successor);
      // Clearing the journal is the same step as after a kill here.
      return this.acquire(false);
    }
    if (!settled && exchange && stored?.refresh && this.successorAdopted(exchange, stored)) {
      this.files.consumerEpoch();
      this.write("oauth-exchange.json", false);
      return this.grant({ grant_type: "refresh_token", refresh_token: stored.refresh });
    }
    if (!settled && unresolved(fence)) {
      if (fence === true) throw new SafeError("OAUTH_EXCHANGE_UNCERTAIN", true, undefined, {}, UNKNOWN_REFRESH);
      if (exchange?.phase === "refused") throw signInRequired();
      if (!exchange || !(exchange.response ? this.savedResponseUsable(exchange, stored) : resumable(exchange) && exchange.parentFingerprint === fingerprint(stored.refresh))) throw new SafeError("OAUTH_EXCHANGE_UNCERTAIN", true);
    }
    return this.grant({ grant_type: "refresh_token", refresh_token: stored.refresh }, undefined, exchange);
  }
  private async recoverProcessing(stored: Tokens | undefined): Promise<string> {
    if (this.config.auth.kind !== "oauth") throw new SafeError("NOT_OAUTH");
    this.files.consumerEpoch();
    const expected = this.expectedConfig();
    const fence = this.files.read<unknown>("oauth-exchange.json");
    const exchange = expected && parseExchange(fence, refreshBinding(expected));
    // An unkeyed fence has no exchange to resume, and the issuer may already have rotated its
    // token: a new exchange could only get invalid_grant. Only a sign-in settles it.
    if (fence === true) throw new SafeError("OAUTH_PROCESSING_RECOVERY_REFUSED", false, undefined, {}, NO_KEY_RECOVERY);
    const pending = this.files.read<unknown>("oauth-pending.json");
    // Only a sign-in still open blocks recovery. Recovery holds the profile lock, so an
    // expired intent or a leftover code exchange is not in flight and the refresh family is
    // separate from it.
    const signingIn = object(pending) && (typeof pending.expires !== "number" || pending.expires > this.now());
    if (signingIn || !validRefresh(stored?.refresh) || !exchange || !manuallyRecoverable(exchange) || exchange.parentFingerprint !== fingerprint(stored.refresh)) {
      throw new SafeError("OAUTH_PROCESSING_RECOVERY_REFUSED");
    }
    const access = await this.grant({ grant_type: "refresh_token", refresh_token: stored.refresh }, undefined, exchange, true);
    // The verified successor is saved; the stale markers would otherwise stop the next refresh.
    if (unresolved(this.files.read("oauth-code-exchange.json"))) this.write("oauth-code-exchange.json", false);
    if (pending !== undefined && pending !== null) this.write("oauth-pending.json", null);
    return access;
  }
  // Read-only view for health and warnings; it uses the same predicates as acquire().
  exchangeState(): "clear" | "resumable" | "refused" | "fenced" {
    const stored = this.files.read<Tokens>("tokens.json");
    const codeFence = this.files.read<unknown>("oauth-code-exchange.json");
    if (unresolved(codeFence)) return stored && this.codeCommitted(codeFence, stored) ? "clear" : "fenced";
    const fence = this.files.read<unknown>("oauth-exchange.json");
    if (!unresolved(fence)) return "clear";
    const expected = this.expectedConfig();
    const exchange = expected ? parseExchange(fence, refreshBinding(expected)) : undefined;
    if (exchange && stored && committed(exchange, stored.refreshCommit, stored)) return "clear";
    if (exchange?.phase === "refused") return "refused";
    if (exchange?.response) return stored && [this.savedResponseUsable, this.successorOutlived, this.successorAdopted].some(usable => usable.call(this, exchange, stored)) ? "resumable" : "fenced";
    return exchange && stored?.refresh && resumable(exchange) && exchange.parentFingerprint === fingerprint(stored.refresh) ? "resumable" : "fenced";
  }
  authorizationUrl(options: { fresh?: boolean } = {}): string {
    this.guard(); this.files.consumerEpoch();
    if (this.config.auth.kind !== "oauth" || !this.config.authorizationEndpoint) throw new SafeError("NOT_OAUTH");
    if (this.exchanging) throw new SafeError("OAUTH_EXCHANGE_IN_PROGRESS");
    if ((unresolved(this.files.read<unknown>("oauth-exchange.json")) || unresolved(this.files.read<unknown>("oauth-code-exchange.json"))) && !options.fresh) throw new SafeError("OAUTH_EXCHANGE_UNCERTAIN", true);
    const stored = this.files.read<Tokens>("tokens.json");
    if (stored && !this.matches(stored)) throw new SafeError("TOKEN_BINDING_MISMATCH");
    let pending = this.files.read<Pending>("oauth-pending.json");
    if (pending && (!this.validPending(pending) || pending.resource !== this.config.origin || pending.clientId !== this.config.oauthClientId || pending.issuer !== this.config.issuer || pending.redirectUri !== this.config.auth.redirectUri)) throw new SafeError("OAUTH_PENDING_BINDING_MISMATCH");
    if (options.fresh || !pending || pending.expires <= this.now()) {
      // Explicit sign-in supersedes the old PKCE intent, never the uncertain grant.
      // Keep its refresh/code replay fence until a new code succeeds (RFC 9700 §4.14).
      pending = { state: randomBytes(32).toString("base64url"), verifier: randomBytes(32).toString("base64url"), expires: this.now() + AUTHORIZATION_WINDOW_MS, resource: this.config.origin, clientId: this.config.oauthClientId, issuer: this.config.issuer, redirectUri: this.config.auth.redirectUri, ...(options.fresh ? { fresh: true as const } : {}) };
      this.write("oauth-pending.json", pending);
    }
    const url = new URL(this.config.authorizationEndpoint);
    for (const [k, v] of Object.entries({ response_type: "code", client_id: this.config.oauthClientId, redirect_uri: this.config.auth.redirectUri, scope: "concourse", resource: this.config.origin, state: pending.state, code_challenge: createHash("sha256").update(pending.verifier).digest("base64url"), code_challenge_method: "S256" })) url.searchParams.set(k, v);
    return url.href;
  }
  private validPending(p: Pending): boolean { return typeof p.state === "string" && /^[A-Za-z0-9_-]{43}$/.test(p.state) && typeof p.verifier === "string" && /^[A-Za-z0-9_-]{43}$/.test(p.verifier) && Number.isSafeInteger(p.expires) && (p.fresh === undefined || p.fresh === true); }
  async completeAuthorization(callback: { code: string; state: string; iss?: string }, acceptToken?: (access: string) => Promise<void>): Promise<void> {
    this.guard(); this.files.consumerEpoch();
    if (this.exchanging) throw new SafeError("OAUTH_EXCHANGE_IN_PROGRESS");
    const pending = this.files.read<Pending>("oauth-pending.json");
    if (this.config.auth.kind !== "oauth" || !pending || !this.validPending(pending) || pending.state !== callback.state || callback.iss !== this.config.issuer || pending.expires <= this.now() || pending.resource !== this.config.origin || pending.clientId !== this.config.oauthClientId || pending.issuer !== this.config.issuer || pending.redirectUri !== this.config.auth.redirectUri || typeof callback.code !== "string" || !callback.code || callback.code.length > 4096 || /[\x00-\x20\x7f]/.test(callback.code) || ((unresolved(this.files.read<unknown>("oauth-exchange.json")) || unresolved(this.files.read<unknown>("oauth-code-exchange.json"))) && !pending.fresh)) throw new SafeError("OAUTH_CALLBACK_REFUSED");
    // Consume local intent BEFORE an uncertain code exchange; never auto-retry a rotating grant.
    this.write("oauth-pending.json", null);
    this.guard(); await this.grant({ grant_type: "authorization_code", code: callback.code, code_verifier: pending.verifier, redirect_uri: this.config.auth.redirectUri }, acceptToken); this.guard();
  }
  // One device-code poll (RFC 8628). It goes through the same code fence, identity check and
  // commit as an authorization code; a definite pending/slow_down/refusal answer issued no
  // token, so grant() puts the previous fence back before the caller polls again.
  async completeDeviceAuthorization(deviceCode: string, acceptToken?: (access: string) => Promise<void>): Promise<void> {
    this.guard(); this.files.consumerEpoch();
    if (this.exchanging) throw new SafeError("OAUTH_EXCHANGE_IN_PROGRESS");
    if (this.config.auth.kind !== "oauth" || typeof deviceCode !== "string" || !deviceCode || deviceCode.length > 4096 || /[\x00-\x20\x7f]/.test(deviceCode)) throw new SafeError("NOT_OAUTH");
    const stored = this.files.read<Tokens>("tokens.json");
    if (stored && !this.matches(stored)) throw new SafeError("TOKEN_BINDING_MISMATCH");
    // A device sign-in supersedes any open PKCE intent, as a fresh loopback login does.
    if (this.files.read("oauth-pending.json") != null) this.write("oauth-pending.json", null);
    this.guard(); await this.grant({ grant_type: DEVICE_GRANT, device_code: deviceCode }, acceptToken); this.guard();
  }
  private codeCommitted(value: unknown, tokens: Tokens): boolean {
    if (!object(value) || value.version !== 1 || !uuid(value.id) || !uuid(value.ownerEpoch) || value.phase !== "committing" || !object(value.commit) || Object.keys(value).sort().join(",") !== "bindingFingerprint,commit,fenceFingerprint,id,ownerEpoch,phase,version") return false;
    const c = value.commit, expected = this.expectedConfig();
    if (value.bindingFingerprint !== snapshot(this.config) || (value.fenceFingerprint !== snapshot(this.files.read("oauth-exchange.json")) && this.files.read("oauth-exchange.json") !== false)) return false;
    if (!validBearer(tokens.access) || !validRefresh(tokens.refresh) || !Number.isSafeInteger(tokens.expires) || tokens.expires <= 0 || !isDeepStrictEqual(c, tokens.codeCommit)) return false;
    if (c.version !== 1 || c.id !== value.id || c.ownerEpoch !== value.ownerEpoch || c.bindingFingerprint !== value.bindingFingerprint || c.fenceFingerprint !== value.fenceFingerprint || c.accessFingerprint !== fingerprint(tokens.access) || c.successorFingerprint !== fingerprint(tokens.refresh) || c.expires !== tokens.expires) return false;
    const keys = "accessFingerprint,bindingFingerprint,expires,fenceFingerprint,id,ownerEpoch,successorFingerprint,version";
    if (Object.keys(c).filter(k => k !== "identity").sort().join(",") !== keys) return false;
    if (expected) {
      const id = c.identity;
      return object(id) && Object.keys(id).sort().join(",") === "agent_id,handle,oauth_client_id,organization,owner,release_line" && id.release_line === 3 && id.organization === expected.organization && id.owner === expected.owner && id.handle === expected.agent && id.oauth_client_id === expected.oauthClientId && Number.isSafeInteger(id.agent_id) && Number(id.agent_id) > 0;
    }
    return c.identity === undefined;
  }
  private async grant(fields: Record<string, string>, acceptToken?: (access: string) => Promise<void>, exchange?: RefreshExchange, recoverProcessing = false): Promise<string> {
    this.guard();
    if (this.exchanging) throw new SafeError("OAUTH_EXCHANGE_IN_PROGRESS");
    const oauth = this.config.auth.kind === "oauth", epoch = oauth ? this.files.consumerEpoch() : undefined;
    // A processing exchange was already issued, so its recovery must be a reissue.
    const reissueOnly = recoverProcessing && exchange?.phase === "processing";
    let issued = reissueOnly;
    let fence = this.files.read<unknown>("oauth-exchange.json");
    let codeFence = this.files.read<unknown>("oauth-code-exchange.json");
    let tokenSnapshot = this.files.read<unknown>("tokens.json");
    const pendingSnapshot = this.files.read<unknown>("oauth-pending.json"), configSnapshot = this.files.read<unknown>("config.json");
    // Check errors too: a late refusal must not fence a newer healthy exchange.
    const current = () => {
      this.guard();
      if (!oauth) return;
      if (this.files.consumerEpoch() !== epoch) throw new SafeError("OAUTH_RESPONSE_SUPERSEDED");
      const live = this.files.read<unknown>("oauth-exchange.json");
      const same = exchange ? sameExchange(parseExchange(live, exchange.binding), exchange) : isDeepStrictEqual(live, fence);
      if (!same || !isDeepStrictEqual(this.files.read("oauth-code-exchange.json"), codeFence) || !isDeepStrictEqual(this.files.read("tokens.json"), tokenSnapshot) || !isDeepStrictEqual(this.files.read("oauth-pending.json"), pendingSnapshot) || !isDeepStrictEqual(this.files.read("config.json"), configSnapshot)) throw new SafeError("OAUTH_RESPONSE_SUPERSEDED");
    };
    const saveExchange = (next: RefreshExchange | boolean) => {
      current();
      // Once the issuer has answered a recovery, the exchange stays processing,
      // so every later recovery must still be a reissue.
      if (recoverProcessing && issued && typeof next === "object" && next.phase === "locked") next = { ...next, phase: "processing" };
      this.write("oauth-exchange.json", next); fence = next; exchange = typeof next === "object" ? next : undefined;
    };
    const saveCode = (next: CodeExchange | false) => { current(); this.write("oauth-code-exchange.json", next); codeFence = next; };
    let step: OAuthResponseStep | undefined;
    const verifyIdentity = async (expected: Config, access: string): Promise<VerifiedIdentity> => {
      const candidate = new Client(expected, async () => { current(); return access; }, this.fetchImpl, () => { current(); return true; });
      try {
        const id = await candidate.identity(); current();
        if (!Number.isSafeInteger(id.agent_id) || id.agent_id <= 0) throw new SafeError("V3_IDENTITY_REFUSED");
        return { release_line: id.release_line, organization: id.organization, owner: id.owner, handle: id.handle, oauth_client_id: id.oauth_client_id, agent_id: id.agent_id };
      } catch (error) { current(); throw error; }
    };
    const persist = (tokens: Tokens) => {
      current(); this.write("tokens.json", tokens); tokenSnapshot = tokens;
      step = "settle";
      if (oauth) saveExchange(false);
      return tokens.access;
    };
    const finishRefresh = async (saved: RefreshExchange, expected: Config): Promise<string> => {
      const { response: staged, commit, ...journal } = saved;
      if (!staged || staged.expires <= this.now()) throw new SafeError("OAUTH_EXCHANGE_UNCERTAIN", true);
      const { receipt, ...credentials } = staged;
      step = "identity";
      let verified: VerifiedIdentity;
      try {
        verified = await verifyIdentity(expected, credentials.access);
        if (commit && !isDeepStrictEqual(commit.identity, verified)) throw new SafeError("V3_IDENTITY_REFUSED");
      } catch (error) {
        if (error instanceof SafeError && error.code === "V3_IDENTITY_REFUSED") saveExchange({ ...journal, phase: "locked" });
        throw error;
      }
      step = "save";
      const refreshCommit = commit ?? commitReceipt(saved, receipt, verified, credentials.access, credentials.refresh, credentials.expires);
      if (!commit) saveExchange({ ...saved, phase: "committing", commit: refreshCommit });
      return persist({ ...credentials, resource: expected.origin, clientId: expected.oauthClientId, issuer: expected.issuer, refreshCommit });
    };
    const isRefresh = fields.grant_type === "refresh_token", isDevice = fields.grant_type === DEVICE_GRANT;
    let refreshLog: RefreshLogEvent | undefined;
    this.exchanging = true;
    try {
      const expected = oauth ? this.expectedConfig() : undefined;
      // A saved response needs only its identity check, not another issuer POST.
      if (exchange?.response && expected) {
        const dispatch = exchange.dispatches;
        const access = await finishRefresh(exchange, expected);
        refreshLog = { phase: "refresh", status: 200, dispatch, decision: "ok" };
        return access;
      }
      const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
      const form = new URLSearchParams({ ...fields, resource: this.config.origin, scope: "concourse" });
      if (this.config.auth.kind === "client_credentials") {
        const encode = (s: string) => new URLSearchParams({ v: s }).toString().slice(2);
        headers.authorization = `Basic ${Buffer.from(`${encode(this.config.oauthClientId)}:${encode(this.config.auth.clientSecret)}`).toString("base64")}`;
      } else form.set("client_id", this.config.oauthClientId);
      let capability: RecoveryCapability | undefined;
      if (expected && isRefresh) {
        current();
        let missing: string | undefined;
        try { capability = await withBackoff(() => supportsRecovery(expected, this.fetchImpl, current, lacks => { missing = lacks; }), this.pause, current); }
        catch (e) {
          const code = e instanceof SafeError ? e.code : undefined;
          refreshLog = {
            phase: "discover",
            status: statusOf(e),
            network: networkOf(e),
            dispatch: exchange?.dispatches,
            decision: code === "SESSION_REPLACED" || code === "OAUTH_RESPONSE_SUPERSEDED" ? "fenced" : "keep_token",
          };
          throw e;
        }
        current();
        if (exchange && !capability) {
          refreshLog = { phase: "discover", dispatch: exchange.dispatches, decision: "fenced" };
          throw new SafeError("OAUTH_EXCHANGE_UNCERTAIN", true);
        }
        if (!capability && missing !== undefined) {
          const line = `concourse-v3 oauth phase=discover missing=${missing}: the issuer offers no refresh recovery for this resource, so this refresh has no replay key and a lost answer will need a new sign-in`;
          (this.onRefreshLog ?? (text => { process.stderr.write(`${text}\n`); }))(line);
        }
        if (capability) {
          // A saved conflict always waits a full second, including after restart.
          // The issuer alone decides whether its 24-hour window still permits it.
          if (exchange?.phase === "conflict") { await this.pause(1000); current(); }
          const reserved = exchange ? reserveDispatch(exchange, epoch!, recoverProcessing) : newExchange(refreshBinding(expected), fields.refresh_token, epoch!);
          saveExchange(reserved); markRequest(capability, reserved, form, headers);
        }
      }
      let code: CodeExchange | undefined;
      const priorCode = codeFence;
      if (oauth && (fields.grant_type === "authorization_code" || isDevice)) {
        code = { version: 1, id: randomUUID(), ownerEpoch: epoch!, bindingFingerprint: snapshot(this.config), fenceFingerprint: snapshot(fence), phase: "dispatch-uncertain" };
        // Retain the original refresh fence until this separate code succeeds.
        saveCode(code);
      } else if (oauth && !exchange) saveExchange(true);
      let r: Response;
      current();
      const requestedAt = this.now();
      step = "response";
      try {
        const transport = exchange ? refreshFetch(this.config.tokenEndpoint, this.fetchImpl) : safeFetch(new URL(this.config.tokenEndpoint).origin, isDevice ? deviceAnswers(this.fetchImpl) : this.fetchImpl);
        r = await transport(this.config.tokenEndpoint, { method: "POST", headers, body: form.toString() });
      } catch (e) {
        current();
        if (exchange) {
          const status = e instanceof SafeError ? e.status : undefined;
          const network = networkOf(e);
          const transportDrop = e instanceof SafeError && e.code === "TRANSPORT_FAILED" && status === undefined;
          const transientHttp = e instanceof SafeError && status !== undefined && e.code === `HTTP_REFUSED_${status}` && transientRefreshStatus(status);
          // A redirect or a broken answer refuses nothing either.
          const noTokenAnswer = e instanceof SafeError && (e.code === "REDIRECT_REFUSED" || e.code === "INVALID_REFRESH_RESPONSE");
          if (transportDrop || transientHttp || noTokenAnswer) {
            if (resumable(exchange)) {
              saveExchange({ ...exchange, phase: "retry-eligible" });
              refreshLog = { phase: "refresh", status: statusOf(e), network, dispatch: exchange.dispatches, decision: "retry_eligible" };
              if (transportDrop) {
                throw new SafeError("TRANSPORT_FAILED", false, undefined, e.details, "The token refresh resumes with the same exchange on the next request");
              }
              throw new SafeError((e as SafeError).code, false, status, {}, "The token refresh resumes with the same exchange on the next request");
            }
            saveExchange({ ...exchange, phase: "locked" });
            refreshLog = { phase: "refresh", status: statusOf(e), network, dispatch: exchange.dispatches, decision: "fenced" };
            throw new SafeError("OAUTH_EXCHANGE_UNCERTAIN", true, status);
          }
          if (status !== undefined && [400, 401, 403].includes(status)) {
            saveExchange({ ...exchange, phase: "refused" });
            refreshLog = { phase: "refresh", status, dispatch: exchange.dispatches, decision: "refused" };
            throw signInRequired(status);
          }
          saveExchange({ ...exchange, phase: "locked" });
          refreshLog = { phase: "refresh", status: statusOf(e), network, dispatch: exchange.dispatches, decision: "fenced" };
        } else if (oauth && isRefresh) {
          const status = e instanceof SafeError ? e.status : undefined;
          if (e instanceof SafeError && status !== undefined && e.code === `HTTP_REFUSED_${status}` && keepUnmarkedRefreshStatus(status)) {
            saveExchange(false);
            refreshLog = { phase: "refresh", status, decision: "keep_token" };
            throw new SafeError(`HTTP_REFUSED_${status}`, false, status);
          }
          refreshLog = { phase: "refresh", status: statusOf(e), network: networkOf(e), decision: "fenced" };
        } else if (isDevice && code && definiteDeviceAnswer(e)) {
          // No token was issued, so the earlier fence (if any) is the true state again.
          current(); this.write("oauth-code-exchange.json", priorCode ?? false); codeFence = priorCode ?? false;
        }
        throw e;
      }
      current();
      if (exchange && r.status === 409) {
        try { await validatedConflict(r, exchange); }
        catch (e) {
          current();
          saveExchange({ ...exchange, phase: "locked" });
          refreshLog = { phase: "refresh", status: 409, dispatch: exchange.dispatches, decision: "fenced" };
          throw e;
        }
        current();
        if (recoverProcessing) {
          refreshLog = { phase: "refresh", status: 409, dispatch: exchange.dispatches, decision: "fenced" };
          throw new SafeError("OAUTH_EXCHANGE_UNCERTAIN", true);
        }
        const conflict: RefreshExchange = { ...exchange, phase: "conflict" };
        if (!resumable(conflict)) {
          saveExchange({ ...exchange, phase: "locked" });
          refreshLog = { phase: "refresh", status: 409, dispatch: exchange.dispatches, decision: "fenced" };
          throw new SafeError("OAUTH_EXCHANGE_UNCERTAIN", true);
        }
        saveExchange(conflict);
        refreshLog = { phase: "refresh", status: 409, dispatch: exchange.dispatches, decision: "conflict" };
        throw new SafeError("REFRESH_IN_PROGRESS", false, 409, {}, "The next request waits before another dispatch of this same exchange");
      }
      step = "processing-journal";
      issued = true;
      if (exchange) saveExchange({ ...exchange, phase: "processing" });
      step = "parse";
      let b: unknown;
      try { b = await json(r); } catch (e) { current(); throw e; }
      current();
      step = "token";
      if (!object(b) || !validBearer(b.access_token) || typeof b.token_type !== "string" || b.token_type.toLowerCase() !== "bearer" || typeof b.expires_in !== "number" || !Number.isInteger(b.expires_in) || b.expires_in <= 0 || b.expires_in > 3600 || (b.scope !== undefined && b.scope !== "concourse") || (this.config.auth.kind === "client_credentials" && ("refresh_token" in b || "id_token" in b)) || (oauth && !validRefresh(b.refresh_token))) throw new SafeError("INVALID_TOKEN_RESPONSE");
      step = "receipt";
      const receipt = exchange ? responseReceipt(b, exchange) : undefined;
      if (recoverProcessing && (!receipt || (reissueOnly && receipt.generation === 1))) throw new SafeError("INVALID_REFRESH_EXCHANGE_RESPONSE");
      const tokens: Tokens = { access: b.access_token, expires: this.now() + b.expires_in * 1000, resource: this.config.origin, clientId: this.config.oauthClientId, issuer: this.config.issuer, ...(typeof b.refresh_token === "string" ? { refresh: b.refresh_token } : {}) };
      if (oauth) {
        const reported = expiresFromSeconds(b.refresh_token_expires_in, requestedAt);
        // A rotating refresh stays in the same family. Never push the known
        // deadline back due to clock drift, or discard it if an older issuer omits it.
        const previous = fields.grant_type === "refresh_token" && object(tokenSnapshot) ? tokenSnapshot.refreshExpiresAt : undefined;
        const expiry = validExpiry(previous) ? Math.min(previous, reported ?? previous) : reported;
        if (expiry !== undefined) tokens.refreshExpiresAt = expiry;
      }
      if (exchange && receipt && expected) {
        // Keep the old active grant until identity is verified. Make the
        // successor durable first, including through an interrupted commit.
        const staged: RefreshExchange = { ...exchange, phase: "received", response: { receipt, access: tokens.access, refresh: tokens.refresh!, expires: tokens.expires, ...(tokens.refreshExpiresAt !== undefined ? { refreshExpiresAt: tokens.refreshExpiresAt } : {}) } };
        step = "save";
        saveExchange(staged);
        const access = await finishRefresh(staged, expected);
        refreshLog = { phase: "refresh", status: 200, dispatch: staged.dispatches, decision: "ok" };
        return access;
      }
      step = "identity";
      const verified = expected && code ? await verifyIdentity(expected, tokens.access) : undefined;
      try { current(); await acceptToken?.(tokens.access); } catch (e) { current(); throw e; }
      current();
      step = "save";
      if (code) {
        tokens.codeCommit = { version: 1, id: code.id, ownerEpoch: code.ownerEpoch, bindingFingerprint: code.bindingFingerprint, fenceFingerprint: code.fenceFingerprint, accessFingerprint: fingerprint(tokens.access), successorFingerprint: fingerprint(tokens.refresh!), expires: tokens.expires, ...(verified ? { identity: verified } : {}) };
        code = { ...code, phase: "committing", commit: tokens.codeCommit }; saveCode(code);
      }
      const access = persist(tokens);
      if (code) saveCode(false);
      if (isRefresh) refreshLog = { phase: "refresh", status: 200, ...(exchange ? { dispatch: exchange.dispatches } : {}), decision: "ok" };
      return access;
    } catch (error) {
      // A 2xx that is not a token response refuses nothing: the same key may go again.
      const unusable = (step === "parse" || step === "token") && error instanceof SafeError && ["INVALID_JSON", "INVALID_TOKEN_RESPONSE"].includes(error.code);
      const next = unusable && exchange && !recoverProcessing ? { ...exchange, phase: "retry-eligible" as const } : undefined;
      if (next && resumable(next)) {
        saveExchange(next);
        refreshLog = { phase: "refresh", status: 200, dispatch: next.dispatches, decision: "retry_eligible" };
      }
      if (isRefresh && !refreshLog) {
        const post200 = step !== undefined && ["parse", "token", "receipt", "identity", "save", "settle"].includes(step);
        const identityResumable = step === "identity" && (exchange?.phase === "received" || exchange?.phase === "committing") && !this.poisoned &&
          !(error instanceof SafeError && error.code === "OAUTH_EXCHANGE_UNCERTAIN");
        refreshLog = {
          phase: step === undefined ? "discover" : "refresh",
          status: post200 ? 200 : statusOf(error),
          network: networkOf(error),
          ...(exchange ? { dispatch: exchange.dispatches } : {}),
          decision: identityResumable ? "retry_eligible" : "fenced",
        };
      }
      if (oauth && step && typeof error === "object" && error !== null) oauthResponseSteps.set(error, step);
      throw error;
    } finally {
      this.exchanging = false;
      if (isRefresh && this.onRefreshLog) {
        try {
          this.onRefreshLog(formatRefreshLog(refreshLog ?? {
            phase: step === undefined ? "discover" : "refresh",
            ...(exchange ? { dispatch: exchange.dispatches } : {}),
            decision: "fenced",
          }));
        } catch {}
      }
    }
  }
}