// app_progress: a worker registers a read-only command that prints how far its job is, and the app runs it (no model call)
// for the waiting pane while that run lasts, and on while the app waits for its job (app_wait). Kept in memory; the wait
// keeps a copy of the registration, so it runs again after a restart.
import { killTree } from "../process/kill-tree";
import { rowProgress } from "../live-sources/progress";
import type { WatchResult } from "../routine-watch";
import type { WaitProgress } from "../../contract/waits";

/** From the end of one check to the start of the next, so two never run at once. */
export const PROGRESS_EVERY_MS = 60_000;
/** The same until a first number has been read: a job has often written nothing yet when it is registered. */
export const PROGRESS_FIRST_MS = 15_000;
/** Checks that fail in a row before the pane says the progress could not be read. */
const FAILURES_SAID = 3;

export interface ProgressRequest { label: string; command: string }

/** A registration as the worker's wait keeps it: `folder` is where it ran when it was registered. */
export interface SavedProgress extends ProgressRequest { folder?: string }

/** What the pane is told: nothing but the label until a check has ended; `failed`: the last few could not run. */
export interface ProgressReading extends ProgressRequest {
  checkedAt?: number;
  line?: string;
  progress?: WaitProgress;
  failed?: true;
}

/** Runs one check, telling of its process group so it can be ended. */
export type ProgressRun = (command: string, onPid: (pid: number, alive: boolean) => void) => Promise<WatchResult>;

/** Stops it (its check under way is ended); resolves once that check is over. */
export type ProgressStop = () => Promise<void>;

/** Checks at once (after `after`, the check it replaces), then again and again until stopped. A failed check keeps no old number. */
export function startProgressCheck(request: ProgressRequest, run: ProgressRun, show: (reading: ProgressReading) => void,
  after?: Promise<void>): ProgressStop {
  let stopped = false, running: number | undefined, timer: NodeJS.Timeout | undefined;
  let failures = 0, counted = false;
  const check = async () => {
    if (stopped) return;
    let result: WatchResult | undefined;
    try {
      result = await run(request.command, (pid, alive) => { running = alive ? pid : undefined; });
    } catch { /* counted as a failed check */ }
    if (stopped) return;
    const read = result && !result.timedOut && result.exit === 0 ? rowProgress(result.output) : undefined;
    failures = read ? 0 : failures + 1;
    counted ||= !!read?.progress || /\d/.test(read?.line ?? "");
    show({ ...request, ...(result ? { checkedAt: result.ranAt } : {}), ...read, ...(failures >= FAILURES_SAID ? { failed: true as const } : {}) });
    timer = setTimeout(() => { busy = check(); }, counted || failures >= FAILURES_SAID ? PROGRESS_EVERY_MS : PROGRESS_FIRST_MS);
    timer.unref?.();
  };
  show({ ...request });
  let busy = after ? after.then(check) : check();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (running) killTree(running, "SIGKILL");
    return busy;
  };
}
