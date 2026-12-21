import { boundedBytes, httpsUrl, json, safeFetch, SafeError, type Fetch } from "./http.ts";
import { object } from "./types.ts";
import type { Config } from "./auth.ts";

// Device sign-in (RFC 8628) for a configured OAuth profile: the person approves in any
// browser, nothing moves between machines, and this computer polls the token endpoint.
// The device code and tokens are never printed, logged or put in an error.
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export interface DeviceStart { deviceCode: string; link: string; expiresIn: number; interval: number }
const form = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
const opaque = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 4096 && !/[\x00-\x20\x7f]/.test(v);

// RFC 9728 then RFC 8414, pinned to the saved issuer and its saved token endpoint.
export async function deviceEndpoint(config: Config, fetchImpl: Fetch): Promise<string> {
  const resource = await json(await safeFetch(config.origin, fetchImpl)(`${config.origin}/.well-known/oauth-protected-resource`));
  if (!object(resource) || resource.resource !== config.origin || !Array.isArray(resource.authorization_servers) || resource.authorization_servers.length !== 1 || resource.authorization_servers[0] !== config.issuer) throw new SafeError("RESOURCE_METADATA_REFUSED");
  const issuer = await json(await safeFetch(config.issuer, fetchImpl)(`${config.issuer}/.well-known/oauth-authorization-server`));
  if (!object(issuer) || issuer.issuer !== config.issuer || issuer.token_endpoint !== config.tokenEndpoint || typeof issuer.device_authorization_endpoint !== "string" ||
    httpsUrl(issuer.device_authorization_endpoint).origin !== new URL(config.issuer).origin) throw new SafeError("ISSUER_METADATA_REFUSED");
  return issuer.device_authorization_endpoint;
}

export async function startDevice(endpoint: string, config: Config, fetchImpl: Fetch): Promise<DeviceStart> {
  const body = new URLSearchParams({ client_id: config.oauthClientId, scope: "concourse", resource: config.origin }).toString();
  const r = await json(await safeFetch(config.issuer, fetchImpl)(endpoint, { method: "POST", headers: form, body }));
  // Only the approval link is shown; it holds the short user code, never the device code.
  if (!object(r) || !opaque(r.device_code) || typeof r.verification_uri_complete !== "string" || r.verification_uri_complete.length > 2048 ||
    httpsUrl(r.verification_uri_complete.split("?")[0]).origin !== new URL(config.issuer).origin ||
    !Number.isSafeInteger(r.expires_in) || (r.expires_in as number) <= 0) throw new SafeError("DEVICE_AUTHORIZATION_REFUSED");
  const interval = Number.isSafeInteger(r.interval) && (r.interval as number) > 0 ? (r.interval as number) : 5;
  return { deviceCode: r.device_code, link: r.verification_uri_complete, expiresIn: r.expires_in as number, interval };
}

// RFC 8628 §3.5 answers arrive as 400 bodies, which safeFetch discards. This wrapper
// reads only those, keeps only the error name, and lets every other answer through.
const ANSWERS: Record<string, [string, string?]> = {
  authorization_pending: ["DEVICE_AUTHORIZATION_PENDING"],
  slow_down: ["DEVICE_SLOW_DOWN"],
  expired_token: ["DEVICE_CODE_EXPIRED", "The approval link expired. Run login --device again."],
  access_denied: ["DEVICE_ACCESS_DENIED", "The approval was declined in the browser."],
};
export const definiteDeviceAnswer = (e: unknown): boolean =>
  e instanceof SafeError && e.status === 400 && /^DEVICE_(?:AUTHORIZATION_PENDING|SLOW_DOWN|CODE_EXPIRED|ACCESS_DENIED|GRANT_REFUSED)$/.test(e.code);
export function deviceAnswers(fetchImpl: Fetch): Fetch {
  return async (input, init) => {
    const r = await fetchImpl(input, init);
    if (r.status !== 400) return r;
    let error: unknown;
    try { error = (JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await boundedBytes(r, 32 * 1024))) as { error?: unknown }).error; } catch { /* below */ }
    const known = typeof error === "string" && Object.hasOwn(ANSWERS, error) ? ANSWERS[error] : undefined;
    if (known) throw new SafeError(known[0], false, 400, {}, known[1]);
    throw new SafeError("DEVICE_GRANT_REFUSED", false, 400, typeof error === "string" && /^[a-z_]{1,40}$/.test(error) ? { reason: error } : {});
  };
}

export interface PollClock { now(): number; sleep(ms: number, signal: AbortSignal): Promise<unknown>; signal: AbortSignal; guard(): void }
// Polls until one exchange returns. Never polls at or past the deadline; every exit throws or returns.
export async function pollDevice<T>(start: DeviceStart, windowMs: number, clock: PollClock, exchange: () => Promise<T>): Promise<T> {
  const deadline = clock.now() + Math.min(start.expiresIn * 1000, windowMs);
  let interval = start.interval * 1000;
  for (;;) {
    try { await clock.sleep(interval, clock.signal); } catch { clock.guard(); throw new SafeError("SETUP_CANCELLED"); }
    clock.guard();
    if (clock.now() >= deadline) throw new SafeError("DEVICE_CODE_EXPIRED", false, undefined, {}, ANSWERS.expired_token[1]);
    try { return await exchange(); }
    catch (e) {
      if (!(e instanceof SafeError) || e.status !== 400) throw e;
      if (e.code === "DEVICE_SLOW_DOWN") interval += 5000;
      else if (e.code !== "DEVICE_AUTHORIZATION_PENDING") throw e;
    }
  }
}
