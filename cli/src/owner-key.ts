import { spawn } from "node:child_process";
import { boundedBytes, httpsUrl, json, safeFetch, SafeError, type Fetch } from "../../pi/concourse-v3/src/http.ts";
import { AUTOMATIC_V3_ORIGIN, EXPECTED_ISSUER } from "../../pi/concourse-v3/src/onboarding.ts";
import { object } from "../../pi/concourse-v3/src/types.ts";

// One owner key for one organization (server docs/owner-agents-grant.md), by device
// sign-in (RFC 8628) so the person approves in any browser while the token stays here.
// The token response goes only to the custodian's writer on its stdin: never printed,
// logged, saved or put in an error. One code per sitting; nothing unclear is retried.
export const SCOPE = "concourse:owner:agents";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const ENTRY_ID = /^[A-Za-z0-9-]{1,64}$/;

export interface WriterResult { code: number; stdout: string }
export type Writer = (path: string, input: string) => Promise<WriterResult>;
export interface OwnerKeyIo {
  fetchImpl: Fetch; writer: Writer; approve(url: string): void;
  sleep(ms: number, signal: AbortSignal): Promise<unknown>; now(): number; signal: AbortSignal;
}
export type OwnerKeyResult = { result: "stored"; id: string };
// The key was issued but the writer did not confirm storing it. The cause is a
// fixed code, never the writer's own output or an error message.
type WriteCause = { cause: "WRITER_NOT_STARTED"; errno?: string } | { cause: "WRITER_EXITED"; exit: number } |
  { cause: "WRITER_OUTPUT_NOT_JSON" } | { cause: "WRITER_NO_ENTRY_ID" };
export class OwnerKeyWriteError extends SafeError {
  constructor(why: WriteCause) {
    super("OWNER_KEY_WRITE_FAILED", true, undefined, { result: "failed", ...why },
      "The key was issued, but the writer did not confirm storing it. Do not sign in again; check the vault first.");
  }
}

export async function ownerKeyLogin(organizationId: number, clientId: string, writerPath: string, io: OwnerKeyIo): Promise<OwnerKeyResult> {
  const { device, token } = await endpoints(io.fetchImpl);
  const issuer = safeFetch(EXPECTED_ISSUER, io.fetchImpl);
  const started = await json(await issuer(device, { method: "POST", headers: form, body: new URLSearchParams({ client_id: clientId, scope: SCOPE,
    resource: AUTOMATIC_V3_ORIGIN, authorization_details: JSON.stringify([{ type: "concourse_owner_agents", organization_id: organizationId }]) }).toString() }));
  if (!object(started) || typeof started.device_code !== "string" || !started.device_code || typeof started.verification_uri_complete !== "string" ||
    !Number.isSafeInteger(started.expires_in) || (started.expires_in as number) <= 0 || httpsUrl(started.verification_uri_complete.split("?")[0]).origin !== EXPECTED_ISSUER) throw new SafeError("OWNER_KEY_DEVICE_REFUSED");
  // Only the approval link is shown; it holds the short user code, never the device code.
  io.approve(started.verification_uri_complete);
  const deadline = io.now() + (started.expires_in as number) * 1000;
  let interval = Number.isSafeInteger(started.interval) && (started.interval as number) > 0 ? (started.interval as number) * 1000 : 5000;
  const poll = new URLSearchParams({ grant_type: DEVICE_GRANT, device_code: started.device_code, client_id: clientId }).toString();
  for (;;) {
    await io.sleep(interval, io.signal);
    if (io.now() >= deadline) throw new SafeError("OWNER_KEY_EXPIRED", false, undefined, {}, "The approval code expired. Start a new sitting.");
    const answer = await exchange(token, poll, io.fetchImpl);
    if (answer === "authorization_pending") continue;
    if (answer === "slow_down") { interval += 5000; continue; }
    return store(answer, organizationId, writerPath, io.writer);
  }
}

const form = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
async function endpoints(fetchImpl: Fetch): Promise<{ device: string; token: string }> {
  const resource = await json(await safeFetch(AUTOMATIC_V3_ORIGIN, fetchImpl)(`${AUTOMATIC_V3_ORIGIN}/.well-known/oauth-protected-resource`));
  if (!object(resource) || resource.resource !== AUTOMATIC_V3_ORIGIN || !Array.isArray(resource.authorization_servers) || resource.authorization_servers.length !== 1 ||
    resource.authorization_servers[0] !== EXPECTED_ISSUER) throw new SafeError("RESOURCE_METADATA_REFUSED");
  const issuer = await json(await safeFetch(EXPECTED_ISSUER, fetchImpl)(`${EXPECTED_ISSUER}/.well-known/oauth-authorization-server`));
  if (!object(issuer) || issuer.issuer !== EXPECTED_ISSUER || typeof issuer.token_endpoint !== "string" || typeof issuer.device_authorization_endpoint !== "string" ||
    httpsUrl(issuer.token_endpoint).origin !== EXPECTED_ISSUER || httpsUrl(issuer.device_authorization_endpoint).origin !== EXPECTED_ISSUER) throw new SafeError("ISSUER_METADATA_REFUSED");
  return { device: issuer.device_authorization_endpoint, token: issuer.token_endpoint };
}

// RFC 8628 §3.5 errors arrive as 400 bodies, which safeFetch discards, so this one POST
// reads them itself. Only the error name is kept; a token-bearing body is never echoed.
async function exchange(endpoint: string, body: string, fetchImpl: Fetch): Promise<"authorization_pending" | "slow_down" | string> {
  let response: Response;
  try { response = await fetchImpl(endpoint, { method: "POST", headers: form, body, redirect: "error", signal: AbortSignal.timeout(15_000) }); }
  catch { throw uncertain(); }
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(await boundedBytes(response, 32 * 1024)); } catch { throw uncertain(); }
  if (response.status === 400) {
    let error: unknown;
    try { error = (JSON.parse(text) as { error?: unknown }).error; } catch { /* below */ }
    if (error === "authorization_pending" || error === "slow_down") return error;
    if (error === "expired_token") throw new SafeError("OWNER_KEY_EXPIRED", false, undefined, {}, "The approval code expired. Start a new sitting.");
    if (error === "access_denied") throw new SafeError("OWNER_KEY_DENIED", false, undefined, {}, "The approval was declined.");
    throw new SafeError("OWNER_KEY_REFUSED", false, 400, typeof error === "string" && /^[a-z_]{1,40}$/.test(error) ? { reason: error } : {});
  }
  // Any other answer may mean a key was issued, so the code is spent either way.
  if (response.status !== 200) throw uncertain(response.status);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw uncertain(200); }
  if (!object(parsed) || typeof parsed.access_token !== "string" || typeof parsed.refresh_token !== "string" || String(parsed.token_type).toLowerCase() !== "bearer") throw uncertain(200);
  return text;
}
const uncertain = (status?: number) => new SafeError("OWNER_KEY_EXCHANGE_UNCERTAIN", true, status, {}, "A key may have been issued. Do not start another code; ask the issuer to revoke the grant if needed.");

// The writer is the custodian's: it names, shares and checks the vault entry.
async function store(response: string, organizationId: number, writerPath: string, writer: Writer): Promise<OwnerKeyResult> {
  const stored = await write(writer, writerPath, { op: "store", organization_id: organizationId, uri: AUTOMATIC_V3_ORIGIN, password: response });
  const id = object(stored) ? stored.id : undefined;
  if (typeof id !== "string" || !ENTRY_ID.test(id)) throw new OwnerKeyWriteError({ cause: "WRITER_NO_ENTRY_ID" });
  return { result: "stored", id };
}
async function write(writer: Writer, path: string, request: object): Promise<unknown> {
  let result: WriterResult;
  try { result = await writer(path, JSON.stringify(request)); } catch (e) { throw new OwnerKeyWriteError({ cause: "WRITER_NOT_STARTED", ...errno(e) }); }
  if (result.code !== 0) throw new OwnerKeyWriteError({ cause: "WRITER_EXITED", exit: result.code });
  try { return JSON.parse(result.stdout); } catch { throw new OwnerKeyWriteError({ cause: "WRITER_OUTPUT_NOT_JSON" }); }
}
function errno(e: unknown): { errno?: string } {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z0-9]{1,15}$/.test(code) ? { errno: code } : {};
}
// The writer reads one request on stdin and prints JSON; its stderr is not shown,
// so nothing it says about a request can reach the terminal.
export const spawnWriter: Writer = (path, input) => new Promise((resolve, reject) => {
  const child = spawn(path, [], { stdio: ["pipe", "pipe", "ignore"], shell: false });
  const chunks: Buffer[] = []; let size = 0;
  child.stdout.on("data", (chunk: Buffer) => { size += chunk.length; if (size <= 64 * 1024) chunks.push(chunk); else child.kill(); });
  child.once("error", reject);
  child.once("close", code => resolve({ code: size > 64 * 1024 ? 1 : code ?? 1, stdout: Buffer.concat(chunks).toString("utf8") }));
  child.stdin.on("error", () => {});
  child.stdin.end(input);
});
