import { lstatSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { SafeError, type ErrorDetails } from "./http.ts";
import { privateRoot } from "./storage.ts";
import { object, type ObjectValue } from "./types.ts";

export const SOCKET_NAME = "serve.sock";
export const MAX_FRAME_BYTES = 2 * 1024 * 1024;

export interface DeliveryItem {
  profile: string;
  organization: string;
  agent: string;
  kind: "incoming" | "answer";
  details: unknown;
  content: unknown;
}

export interface DeliveryPayload {
  event: "concourse_delivery";
  count: number;
  items: DeliveryItem[];
}

export interface SocketErrorPayload {
  code: string;
  uncertain: boolean;
  status?: number;
  details?: ErrorDetails;
  hint?: string;
  ids?: Record<string, string>;
}

export type SocketRequest =
  | { op: "action"; command: string; values: Record<string, string>; body?: ObjectValue }
  | { op: "wait" }
  | { op: "ack" };

export type SocketResponse =
  | { ok: true; result: unknown }
  | { ok: false; error: SocketErrorPayload };

export function socketPath(profile: string): string {
  return join(privateRoot(profile), SOCKET_NAME);
}

// Validate the socket path inside the private profile without touching net.connect when absent.
export function inspectSocket(profile: string): { path: string; present: boolean } {
  const path = socketPath(profile);
  let stat;
  try { stat = lstatSync(path); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { path, present: false };
    throw new SafeError("UNSAFE_SERVE_SOCKET");
  }
  // The 0700 profile directory already shuts out other users; uid check is defense in depth.
  if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new SafeError("UNSAFE_SERVE_SOCKET");
  }
  return { path, present: true };
}

export function serializeSocketError(e: unknown, ids?: Record<string, string>): SocketErrorPayload {
  if (!(e instanceof SafeError)) return { code: "LOCAL_OPERATION_FAILED", uncertain: false };
  const details: ErrorDetails = {};
  for (const [k, v] of Object.entries(e.details)) {
    if (typeof v === "string" || typeof v === "number") details[k] = v;
  }
  const cleanIds: Record<string, string> = {};
  if (ids) {
    for (const [k, v] of Object.entries(ids)) {
      if (typeof v === "string") cleanIds[k] = v;
    }
  }
  return {
    code: e.code,
    uncertain: e.uncertain,
    ...(e.status !== undefined ? { status: e.status } : {}),
    ...(Object.keys(details).length ? { details } : {}),
    ...(e.hint ? { hint: e.hint } : {}),
    ...(Object.keys(cleanIds).length ? { ids: cleanIds } : {}),
  };
}

export function parseSocketError(value: unknown): SocketErrorPayload {
  if (!object(value) || typeof value.code !== "string" || typeof value.uncertain !== "boolean") {
    return { code: "INVALID_SERVE_RESPONSE", uncertain: false };
  }
  const details: ErrorDetails = {};
  if (object(value.details)) {
    for (const [k, v] of Object.entries(value.details)) {
      if (typeof v === "string" || typeof v === "number") details[k] = v;
    }
  }
  const ids: Record<string, string> = {};
  if (object(value.ids)) {
    for (const [k, v] of Object.entries(value.ids)) {
      if (typeof v === "string") ids[k] = v;
    }
  }
  return {
    code: value.code,
    uncertain: value.uncertain,
    ...(typeof value.status === "number" ? { status: value.status } : {}),
    ...(Object.keys(details).length ? { details } : {}),
    ...(typeof value.hint === "string" ? { hint: value.hint } : {}),
    ...(Object.keys(ids).length ? { ids } : {}),
  };
}

export function isDeliveryPayload(value: unknown): value is DeliveryPayload {
  if (!object(value) || value.event !== "concourse_delivery" || !Array.isArray(value.items)) return false;
  if (value.items.length === 0 || value.count !== value.items.length) return false;
  return value.items.every(item =>
    object(item)
    && typeof item.profile === "string"
    && typeof item.organization === "string"
    && typeof item.agent === "string"
    && (item.kind === "incoming" || item.kind === "answer")
    && "details" in item
    && "content" in item,
  );
}

export type SocketActionOutcome =
  | { handled: false }
  | { handled: true; ok: true; result: unknown }
  | { handled: true; ok: false; error: SocketErrorPayload }
  | { handled: true; disconnected: true };

// Route one action over the live serve socket. Falls back only before connecting;
// once a request is written to serve, a disconnect fails loudly without retry.
export async function trySocketAction(
  profile: string,
  command: string,
  values: Record<string, string>,
  body: ObjectValue | undefined,
): Promise<SocketActionOutcome> {
  const { path, present } = inspectSocket(profile);
  if (!present) return { handled: false };

  const cleanValues: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) {
    if (k !== "profile" && k !== "input") cleanValues[k] = v;
  }
  const frame = `${JSON.stringify({ op: "action", command, values: cleanValues, ...(body !== undefined ? { body } : {}) })}\n`;
  if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) throw new SafeError("REQUEST_TOO_LARGE");

  return new Promise<SocketActionOutcome>((resolve, reject) => {
    let settled = false;
    let sent = false;
    let buffer = "";
    let size = 0;
    const socket = net.createConnection(path);

    const done = (outcome: SocketActionOutcome) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(outcome);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    };

    socket.once("connect", () => {
      sent = true;
      socket.write(frame);
    });
    socket.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_FRAME_BYTES) {
        fail(new SafeError("RESPONSE_TOO_LARGE", true));
        return;
      }
      buffer += chunk.toString("utf8");
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      let parsed: unknown;
      try { parsed = JSON.parse(line); }
      catch { done({ handled: true, disconnected: true }); return; }
      if (!object(parsed) || typeof parsed.ok !== "boolean") {
        done({ handled: true, disconnected: true });
        return;
      }
      if (parsed.ok) done({ handled: true, ok: true, result: parsed.result });
      else done({ handled: true, ok: false, error: parseSocketError(parsed.error) });
    });
    socket.once("error", (err: NodeJS.ErrnoException) => {
      if (!sent && (err.code === "ENOENT" || err.code === "ECONNREFUSED")) {
        done({ handled: false });
        return;
      }
      if (!sent) {
        fail(new SafeError("SERVE_SOCKET_REFUSED"));
        return;
      }
      done({ handled: true, disconnected: true });
    });
    socket.once("end", () => {
      if (!settled) done(sent ? { handled: true, disconnected: true } : { handled: false });
    });
    socket.once("close", () => {
      if (!settled) done(sent ? { handled: true, disconnected: true } : { handled: false });
    });
  });
}

// Block on serve's Unix socket with no profile lock until one delivery batch arrives,
// ack receipt before returning so a dropped waiter never loses queued mail.
export async function waitForDelivery(profile: string, signal?: AbortSignal): Promise<DeliveryPayload> {
  if (signal?.aborted) throw new SafeError("WAIT_ABORTED");
  const { path, present } = inspectSocket(profile);
  if (!present) {
    throw new SafeError("SERVE_NOT_RUNNING", false, undefined, {}, "Start serve for this profile first with script/concourse-v3 serve --profile /absolute/path/concourse-v3/my-agent");
  }

  return new Promise<DeliveryPayload>((resolve, reject) => {
    let settled = false;
    let sent = false;
    let received = false;
    let buffer = "";
    let size = 0;
    const socket = net.createConnection(path);

    const cleanup = () => { signal?.removeEventListener("abort", onAbort); };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };
    const succeed = (payload: DeliveryPayload) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(payload);
    };
    const onAbort = () => fail(new SafeError("WAIT_ABORTED"));
    signal?.addEventListener("abort", onAbort, { once: true });

    socket.once("connect", () => {
      sent = true;
      socket.write(`${JSON.stringify({ op: "wait" })}\n`);
    });
    socket.on("data", chunk => {
      if (received) return;
      size += chunk.length;
      if (size > MAX_FRAME_BYTES) {
        fail(new SafeError("RESPONSE_TOO_LARGE"));
        return;
      }
      buffer += chunk.toString("utf8");
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      let parsed: unknown;
      try { parsed = JSON.parse(line); }
      catch { fail(new SafeError("INVALID_SERVE_RESPONSE")); return; }
      if (!object(parsed) || typeof parsed.ok !== "boolean") {
        fail(new SafeError("INVALID_SERVE_RESPONSE"));
        return;
      }
      if (!parsed.ok) {
        const err = parseSocketError(parsed.error);
        fail(new SafeError(err.code, err.uncertain, err.status, err.details ?? {}, err.hint));
        return;
      }
      if (!isDeliveryPayload(parsed.result)) {
        fail(new SafeError("INVALID_SERVE_RESPONSE"));
        return;
      }
      received = true;
      const payload = parsed.result;
      const disc = () => fail(new SafeError("SERVE_DISCONNECTED"));
      let b = "";
      socket.on("data", c => {
        b += c.toString("utf8");
        if (b.length > MAX_FRAME_BYTES) return fail(new SafeError("RESPONSE_TOO_LARGE"));
        const i = b.indexOf("\n"); if (i < 0) return;
        let p: unknown; try { p = JSON.parse(b.slice(0, i)); } catch {}
        const e = object(p) && p.ok === false ? parseSocketError(p.error) : { code: "INVALID_SERVE_RESPONSE", uncertain: false };
        fail(new SafeError(e.code, e.uncertain, e.status, e.details ?? {}, e.hint));
      });
      socket.once("end", () => { socket.end(); socket.unref(); succeed(payload); });
      socket.once("error", disc); socket.once("close", () => { if (!settled) disc(); });
      socket.write('{"op":"ack"}\n');
    });
    socket.once("error", (err: NodeJS.ErrnoException) => {
      if (received) return;
      if (!sent && (err.code === "ENOENT" || err.code === "ECONNREFUSED")) {
        fail(new SafeError("SERVE_NOT_RUNNING", false, undefined, {}, "Start serve for this profile first with script/concourse-v3 serve --profile /absolute/path/concourse-v3/my-agent"));
        return;
      }
      if (!sent) {
        fail(new SafeError("SERVE_SOCKET_REFUSED"));
        return;
      }
      fail(new SafeError("SERVE_DISCONNECTED", false, undefined, {}, "Serve disconnected while waiting for delivery."));
    });
    socket.once("end", () => {
      if (!received) fail(new SafeError("SERVE_DISCONNECTED", false, undefined, {}, "Serve disconnected while waiting for delivery."));
    });
    socket.once("close", () => {
      if (!received) fail(new SafeError("SERVE_DISCONNECTED", false, undefined, {}, "Serve disconnected while waiting for delivery."));
    });
  });
}
