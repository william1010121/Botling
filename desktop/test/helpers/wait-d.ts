// Event waits for the T3d tests (CS-08): resolve when the thing the test needs has happened, never after a fixed delay.
import type { EventEmitter } from "node:events";

/**
 * Resolves as soon as `ready()` is true: checked now, then again after every `event` the emitter fires.
 * The timeout is only the failure bound (so a missing event fails with a message), never a delay a passing test waits for.
 */
export function whenEmitted(emitter: EventEmitter, event: string, ready: () => boolean, { timeout = 10_000, what = "the event" } = {}): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (ready()) { resolve(); return; }
    const done = (): void => { clearTimeout(timer); emitter.off(event, check); };
    const check = (): void => {
      let ok: boolean;
      try { ok = ready(); } catch (error) { done(); reject(error); return; }
      if (ok) { done(); resolve(); }
    };
    const timer = setTimeout(() => { done(); reject(new Error(`Timed out waiting for ${what}`)); }, timeout);
    emitter.on(event, check);
  });
}

/**
 * Promises a fake hands out (a storage's answer, a request's reply) that a test must see delivered before it looks at the result.
 * `track` wraps one; `drained()` resolves when none is outstanding, including ones made while it waited. The store under test
 * subscribed to each promise before `drained()` did, so its handler has already run when `drained()` returns.
 */
export function pendingPromises() {
  const outstanding = new Set<Promise<unknown>>();
  return {
    track<T>(answer: Promise<T>): Promise<T> {
      outstanding.add(answer);
      const drop = (): void => { outstanding.delete(answer); };
      answer.then(drop, drop);
      return answer;
    },
    async drained(): Promise<void> {
      while (outstanding.size > 0) await Promise.allSettled([...outstanding]);
    },
  };
}
