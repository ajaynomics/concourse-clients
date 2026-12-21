import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { SafeError } from "../src/http.ts";
import { Loopback } from "../src/loopback.ts";
import { deferred } from "./helpers.ts";

interface CallbackClock { pending(): number[]; advance(ms: number): void }
const clocks = new WeakMap<TestContext, CallbackClock>();

// Drive only the deadline scheduled inside Loopback.wait. HTTP, the test runner,
// and transport aborts keep their real timers. Date.now also controls the
// listener's arrival check and the lifetime of the saved OAuth intent.
export function callbackClock(t: TestContext): CallbackClock {
  const existing = clocks.get(t);
  if (existing) return existing;
  let now = Date.now();
  let arming = false;
  const wait = Loopback.prototype.wait, schedule = globalThis.setTimeout, clear = globalThis.clearTimeout;
  const deadlines = new Map<Parameters<typeof clear>[0], { delay: number; at: number; fire(): void }>();
  t.mock.method(Date, "now", () => now);
  t.mock.method(Loopback.prototype, "wait", function (this: Loopback, ...args: Parameters<typeof wait>) {
    arming = true;
    try { return wait.apply(this, args); } finally { arming = false; }
  });
  t.mock.method(globalThis, "setTimeout", (...args: Parameters<typeof schedule>) => {
    if (!arming) return schedule(...args);
    const [fire, delay = 0, ...values] = args;
    const handle = {} as ReturnType<typeof schedule>;
    deadlines.set(handle, { delay, at: now + delay, fire: () => fire(...values) });
    return handle;
  });
  t.mock.method(globalThis, "clearTimeout", (handle: Parameters<typeof clear>[0]) => {
    if (!deadlines.delete(handle)) clear(handle);
  });
  const clock = {
    pending: () => [...deadlines.values()].map(deadline => deadline.delay),
    advance(ms: number) {
      now += ms;
      for (const [handle, deadline] of deadlines) {
        if (deadline.at > now) continue;
        deadlines.delete(handle);
        deadline.fire();
      }
    },
  };
  clocks.set(t, clock);
  return clock;
}

export async function expireCallback<T>(
  clock: CallbackClock, window: number,
  start: (ready: () => void, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const ready = deferred<void>();
  const run = start(ready.resolve, controller.signal);
  let settled = false;
  const early = (cause?: unknown) => { throw new Error("Operation settled before its callback deadline was armed", { cause }); };
  const finished = run.then(
    () => { settled = true; early(); },
    cause => { settled = true; early(cause); },
  );
  try {
    await Promise.race([ready.promise, finished]);
    assert.deepEqual(clock.pending(), [window]);
    clock.advance(window - 1);
    assert.deepEqual(clock.pending(), [window], "the held callback remains armed just before expiry");
    clock.advance(1);
    assert.deepEqual(clock.pending(), []);
    return await run;
  } finally {
    if (!settled) {
      controller.abort();
      await run.catch(e => {
        if (!(e instanceof SafeError && (e.code === "SETUP_CANCELLED" || e.code === "CALLBACK_TIMEOUT"))) throw e;
      });
    }
  }
}

// A no-open CLI waits independently of the browser fixture. Abort that wait
// if the fixture fails before it can post a valid callback.
export function cancelOnCallbackFailure<T>(task: Promise<T>, controller: AbortController): Promise<T> {
  void task.catch(() => controller.abort());
  return task;
}
