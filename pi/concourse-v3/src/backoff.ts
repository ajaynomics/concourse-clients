import { SafeError } from "./http.ts";

// The first try and then these waits: about half a minute before the caller hears.
export const BACKOFF_MS: readonly number[] = [1000, 2000, 4000, 8000, 16000];

// No HTTP response at all (DNS, connect, reset, timeout): nothing was refused.
export const unanswered = (error: unknown): boolean =>
  error instanceof SafeError && error.code === "TRANSPORT_FAILED" && error.status === undefined;

// Only for reads that change nothing, never a token POST. The check runs after
// each wait, so a replaced session or owner stops before the next try.
export async function withBackoff<T>(attempt: () => Promise<T>, pause: (milliseconds: number) => Promise<unknown>, check: () => void, delays = BACKOFF_MS): Promise<T> {
  for (const delay of delays) {
    try { return await attempt(); } catch (error) { if (!unanswered(error)) throw error; }
    await pause(delay); check();
  }
  return attempt();
}
