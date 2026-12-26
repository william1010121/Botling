// app_progress: a worker registers a read-only command that prints how far its job is, and the app runs it while that run
// lasts (no model call) for the waiting pane. Kept in memory only: it ends with the run.
import { killTree } from "../process/kill-tree";
import { rowProgress } from "../live-sources/progress";
import type { WatchResult } from "../routine-watch";
import type { WaitProgress } from "../../contract/waits";

/** From the end of one check to the start of the next, so two never run at once. */
export const PROGRESS_EVERY_MS = 60_000;

export interface ProgressRequest { label: string; command: string }

/** What the pane is told: nothing but the label until a check has ended; `failed`: the last one could not run. */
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

/** Checks at once (after `after`, the check it replaces), then every `PROGRESS_EVERY_MS` until stopped. */
export function startProgressCheck(request: ProgressRequest, run: ProgressRun, show: (reading: ProgressReading) => void,
  after?: Promise<void>): ProgressStop {
  let stopped = false, running: number | undefined, timer: NodeJS.Timeout | undefined;
  const check = async () => {
    if (stopped) return;
    let reading: ProgressReading;
    try {
      const result = await run(request.command, (pid, alive) => { running = alive ? pid : undefined; });
      reading = result.timedOut || result.exit !== 0 ? { ...request, checkedAt: result.ranAt, failed: true }
        : { ...request, checkedAt: result.ranAt, ...rowProgress(result.output) };
    } catch {
      reading = { ...request, failed: true };
    }
    if (stopped) return;
    show(reading);
    timer = setTimeout(() => { busy = check(); }, PROGRESS_EVERY_MS);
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
