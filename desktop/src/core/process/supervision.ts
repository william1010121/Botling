import * as Effect from "effect/Effect";
import { groupMembers, killTree, signalGroup } from "./kill-tree";
import type { TerminateResult } from "./tree";

/** Poll through Effect's clock. The losing wait is interrupted at the deadline. */
export const waitForExit = Effect.fn("Process.waitForExit")(function* (
  gone: () => boolean, intervalMs = 25, background = false,
) {
  const pause = background ? Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.void), intervalMs);
    timer.unref();
    return Effect.sync(() => clearTimeout(timer));
  }) : Effect.sleep(intervalMs);
  while (!gone()) yield* pause;
});

const waitWithin = (gone: () => boolean, millis: number) =>
  gone() ? Effect.succeed(true) : millis <= 0 ? Effect.succeed(false) : waitForExit(gone).pipe(
    Effect.as(true),
    Effect.timeoutOrElse({ duration: millis, orElse: () => Effect.sync(gone) }),
  );

export const terminateTree = Effect.fn("Process.terminateTree")(function* (
  pid: number, ready: Promise<void>, gone: () => boolean, graceMs: number, windows: boolean,
) {
  yield* Effect.promise(() => ready);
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
  if (yield* waitWithin(gone, 2_000)) yield* Effect.sync(release);
});
