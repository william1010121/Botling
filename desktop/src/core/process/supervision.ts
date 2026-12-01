import * as Effect from "effect/Effect";
import { groupMembers, killTree, signalGroup } from "./kill-tree";
import type { TerminateResult } from "./tree";

const SPAWN_SETTLE_TIMEOUT_MS = 2_000;

/** Poll through Effect's clock. The losing wait is interrupted at the deadline. */
export const waitForExit = Effect.fn("Process.waitForExit")(function* (gone: () => boolean, intervalMs = 25) {
  while (!gone()) yield* Effect.sleep(intervalMs);
});

const waitWithin = (gone: () => boolean, millis: number) =>
  gone() ? Effect.succeed(true) : millis <= 0 ? Effect.succeed(false) : waitForExit(gone).pipe(
    Effect.as(true),
    Effect.timeoutOrElse({ duration: millis, orElse: () => Effect.sync(gone) }),
  );

export const terminateTree = Effect.fn("Process.terminateTree")(function* (
  pid: number, spawnSettled: AbortSignal, gone: () => boolean, graceMs: number, windows: boolean,
) {
  const ready = yield* Effect.callback<boolean>((resume, signal) => {
    if (spawnSettled.aborted) resume(Effect.succeed(true));
    else spawnSettled.addEventListener("abort", () => resume(Effect.succeed(true)), { once: true, signal });
  }).pipe(Effect.timeoutOrElse({ duration: SPAWN_SETTLE_TIMEOUT_MS, orElse: () => Effect.succeed(false) }));
  // With no spawn/error event, leave the tree unconfirmed and let the caller retry.
  if (!ready) return { killed: [], forced: false, alive: true };
  if (gone()) return { killed: [], forced: false };

  const force = Effect.sync(() => {
    if (gone()) return;
    if (windows) killTree(pid, "SIGKILL");
    else signalGroup(pid, "SIGKILL");
  });
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => windows ? [pid] : groupMembers(pid)),
    (killed) => Effect.gen(function* () {
      if (gone()) return { killed, forced: false };
      if (windows) yield* force; // taskkill /T /F is the only supported Windows stop.
      else signalGroup(pid, "SIGTERM");
      if (yield* waitWithin(gone, graceMs)) return { killed, forced: false };
      yield* force;
      const exited = yield* waitWithin(gone, windows ? graceMs : 2_000);
      return { killed, forced: true, ...(exited ? {} : { alive: true }) };
    }),
    // Release an interrupted termination attempt by sending the force signal. The caller
    // continues to own the process identity until a subsequent probe confirms exit.
    (_, exit) => exit._tag === "Failure" ? force : Effect.void,
  );
});

export const confirmLedgerExit = Effect.fn("ProcessLedger.confirmExit")(function* (
  gone: () => boolean, release: () => void,
) {
  // Bound startup cleanup polling to two seconds. A row that still cannot be
  // confirmed stays on disk for the next sweep.
  if (yield* waitWithin(gone, 2_000)) yield* Effect.sync(release);
});
