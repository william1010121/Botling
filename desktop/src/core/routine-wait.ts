// Wait routines (2026-12-22, the user: workers that only sleep while a remote job runs should be handed to the bot to manage).
// A worker starts the job, writes a hand-over file and reports; the bot makes `app_routines create kind=wait`; the app runs the
// check script on its schedule (no tokens, `runWatch`) and wakes the bot once when the job is done, failed or overdue, and the
// routine ends itself. Saved as a recurring "Name: !command" schedule with a `wait` block (routines.ts), so an older build
// reads it as a watch.
//
// One check, from its output lines: a line starting FAILED (wins) or DONE ends the wait; otherwise exit 0 means still running;
// otherwise (non-zero, timeout) the check itself broke, which says nothing of the job: after WAIT_BROKEN_LIMIT in a row the bot
// is told once, and a good check re-arms that. A check begun at or after the deadline that reports neither is "overdue".
// The watch's storm rule (`nextWatchState`) is not used here.
import { waitAlert, workerColdNote, workerWaitNote } from "./prompt-arch/notes";
import type { WatchResult } from "./routine-watch";
import { fromSwiftDate, toSwiftDate } from "./store/records";

/** How many broken checks in a row wake the bot. */
export const WAIT_BROKEN_LIMIT = 3;
/** Past the deadline a check runs at once; one whose wake could not be handed over is tried again only after this long. */
export const WAIT_RETRY_MS = 5 * 60_000;
/** How often a worker's wait whose job reads complete is checked. */
export const WAIT_FULL_EVERY_MS = 60_000;
/** How much of the output's tail the bot is shown. */
const SHOWN_OUTPUT = 1_500;

export type CheckResult = "running" | "done" | "failed" | "broken";
export type WaitOutcome = "done" | "failed" | "overdue";

/** A wait routine's own block in scheduled-routines.json; dates are Swift dates, like the rest of that file. */
export interface RoutineWait {
  /** The deadline. */
  until: number;
  /** task_id of the worker that started the job, and the hand-over file it wrote. */
  worker?: string;
  handover?: string;
  /** A worker's own wait (app_wait): its end resumes `worker` in its session, not the bot; `folder`: where the check runs. */
  resume?: boolean;
  folder?: string;
  /** When the last check ended, and what it said. */
  checkedAt?: number;
  result?: CheckResult;
  /** Broken checks in a row, and whether the bot has been told of this streak. */
  broken?: number;
  told?: boolean;
  /** Set when the wait ends. */
  outcome?: WaitOutcome;
}

/** Where a wait stands, as rows show it: its outcome, "broken" once the bot would be told, else waiting. */
export function waitState(wait: RoutineWait): "waiting" | "broken" | WaitOutcome {
  return wait.outcome ?? ((wait.broken ?? 0) >= WAIT_BROKEN_LIMIT ? "broken" : "waiting");
}

export function checkResult(result: WatchResult): CheckResult {
  if (/^FAILED/m.test(result.output)) return "failed";
  if (/^DONE/m.test(result.output)) return "done";
  return result.timedOut || result.exit !== 0 ? "broken" : "running";
}

/** The wait after a check begun at `startedAt` (epoch ms), and why to wake the bot now (null: do not). An outcome ends the wait. */
export function nextWaitState(wait: RoutineWait, result: WatchResult, startedAt: number): { wait: RoutineWait; wake: WaitOutcome | "broken" | null } {
  const verdict = checkResult(result);
  const broken = verdict === "broken" ? (wait.broken ?? 0) + 1 : 0;
  const next: RoutineWait = { ...wait, checkedAt: toSwiftDate(result.ranAt), result: verdict, broken, told: broken > 0 && wait.told === true };
  const outcome: WaitOutcome | null = verdict === "done" || verdict === "failed" ? verdict : startedAt >= fromSwiftDate(wait.until) ? "overdue" : null;
  if (outcome) return { wait: { ...next, outcome }, wake: outcome };
  if (broken >= WAIT_BROKEN_LIMIT && !next.told) return { wait: { ...next, told: true }, wake: "broken" };
  return { wait: next, wake: null };
}

/** What a resumed worker is told: what happened, the check, its output's tail, and what to do next. */
export function workerWaitPrompt(name: string, command: string, wait: RoutineWait, why: WaitOutcome | "broken", result: WatchResult): string {
  const { headline, tail } = waitFacts(wait, why, result);
  const next = why === "broken" ? "Find out why the check cannot run, then wait again with a working one (app_wait)."
    : why === "overdue" ? "See how the job stands; wait again (app_wait) if it needs more time."
    : "Collect the result and finish your task.";
  return workerWaitNote(name, headline, command, tail, next);
}

/** What the bot is told of a worker it must replace: its cache went cold while the app waited. */
export function workerColdPrompt(name: string, command: string, wait: RoutineWait, why: WaitOutcome | "broken", result: WatchResult,
  worker: { id: string; name: string; group?: string; task: string }): string {
  const { headline, tail } = waitFacts(wait, why, result);
  return workerColdNote(name, headline, command, tail, worker, wait.handover ?? "(none given)");
}

/** The headline and output tail every wake message carries. */
function waitFacts(wait: RoutineWait, why: WaitOutcome | "broken", result: WatchResult): { headline: string; tail: string; until: string } {
  let tail = result.output.trimEnd();
  if (tail.length > SHOWN_OUTPUT) tail = `…${tail.slice(-SHOWN_OUTPUT)}`;
  const until = new Date(fromSwiftDate(wait.until)).toISOString();
  const exit = result.timedOut ? "timed out" : result.exit === null ? "did not finish" : `exit code ${result.exit}`;
  const headline = why === "done" ? "done: the job finished"
    : why === "failed" ? "failed: the job reported FAILED"
    : why === "overdue" ? `overdue: the deadline ${until} passed and the last check did not report DONE${result.timedOut || result.exit !== 0 ? ` (that check could not run: ${exit})` : ""}`
    : `check broken: the check itself could not run ${WAIT_BROKEN_LIMIT} times in a row (${exit}); this does not mean the job failed`;
  return { headline, tail: tail || "(none)", until };
}

/** What the bot is told: what happened, the command, the output's tail, who started the job, and what to do next. */
export function waitPrompt(name: string, command: string, wait: RoutineWait, why: WaitOutcome | "broken", result: WatchResult): string {
  const { headline, tail, until } = waitFacts(wait, why, result);
  const next = why === "broken"
    ? `The routine keeps checking until ${until}: find out why the check cannot run (for example a dropped ssh) and fix it.`
    : "The routine has ended. Collect the result with a fresh worker given the hand-over file and the earlier report; "
      + "use app_send_message to the original worker only while it is still inside its cache window (past it the app refuses).";
  const refs = `${wait.worker ? `Worker task_id: ${wait.worker}\n` : ""}${wait.handover ? `Hand-over file: ${wait.handover}\n` : ""}`;
  return waitAlert(name, headline, command) + `Output (tail):\n${tail}\n${refs}${next})`;
}
