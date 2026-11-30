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
