// Where the time goes when botlingd starts and stops. An install restarts the app, and what the user waits for is these
// phases one after another; until now the log named none of them, so a slow restart could not be told apart from a
// stuck one. A phase that took `slowMs` or more is logged with its length (fast ones add no lines, so a normal start and
// stop keep their golden order, test/unit/botlingd-start-order.test.ts). It never changes what a phase does.

import * as Effect from "effect/Effect";
import { fromPromise } from "../core/effect/from-promise";
import { runPromise } from "../core/effect/runtime";

export const SLOW_PHASE_MS = 500;
/** Start phases are logged from this length on (startup_perf.py reads them); stop keeps SLOW_PHASE_MS. */
export const START_PHASE_LOG_MS = 100;

export class PhaseClock {
  constructor(
    private readonly log: (line: string) => void,
    private readonly slowMs: number = SLOW_PHASE_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Runs `run`, logs `<kind>: <what> took N ms` when slow (also when it throws), and returns or rethrows what it did. */
  time<T>(kind: "start" | "stop", what: string, run: () => T | Promise<T>): Promise<Awaited<T>> {
    return runPromise(this.measure(kind, what, fromPromise(() => Promise.resolve<T>(run()))));
  }

  measure<A, E, R>(kind: "start" | "stop", what: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.suspend(() => {
      const began = this.now();
      return effect.pipe(Effect.ensuring(Effect.sync(() => {
        const took = this.now() - began;
        if (took >= this.slowMs) this.log(`${kind}: ${what} took ${took} ms`);
      })));
    });
  }
}

/** How long the network closes at stop may take together before botlingd goes on to stop the core. */
export const NETWORK_STOP_BUDGET_MS = 5_000;

/**
 * Runs a network close (a session, a socket, a peer link) within what is left of a shared budget. When the budget is
 * gone first, the close is left to finish by itself (the process is ending anyway) and the stop goes on, so one link
 * that never answers cannot hold the whole stop (an install waits for it, then the new build waits for the install).
 * Returns whether `run` finished in time; a close that throws throws here, as it did before.
 */
export function withinBudget(until: number, what: string, run: () => unknown, log: (line: string) => void, now = Date.now): Promise<boolean> {
  return runPromise(withinBudgetEffect(until, what, run, log, now));
}

export function withinBudgetEffect(
  until: number, what: string, run: () => unknown, log: (line: string) => void,
  now = Date.now, onLateFailure?: (error: Error) => void,
) {
  return Effect.gen(function* () {
    const left = until - now();
    const pending = Promise.resolve().then(run);
    const observeLateClose = () => {
      void pending.catch(() => {
        const message = `stop: ${what} failed after the network budget expired`;
        try {
          onLateFailure?.(new Error(message));
          log(message);
        } catch { /* Diagnostics on the detached close are best effort. */ }
      });
    };
    if (left <= 0) {
      observeLateClose();
      log(`stop: ${what} was not waited for (the network budget was used up)`);
      return false;
    }
    const alarm = Effect.callback<false>((resume) => {
      const timer = setTimeout(() => resume(Effect.succeed(false)), left);
      timer.unref();
      return Effect.sync(() => clearTimeout(timer));
    });
    // Losing the race interrupts only the wait. Observe the result of the legacy close separately.
    const done = yield* Effect.raceFirst(fromPromise(() => pending).pipe(Effect.as(true)), alarm);
    if (!done) {
      observeLateClose();
      log(`stop: ${what} did not finish within the network budget; going on without it`);
    }
    return done;
  });
}
