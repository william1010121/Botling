// The late path of a Claude worker's own background commands (late-background.ts): what the core is told it watches, the
// notes its report and its owner get, and the blocked wake turn. Here, not in claude-workers.ts: the notes are
// prompt-arch's, which core/agent does not import.
import { earlierReportText, type Proc } from "../agent/claude-worker-proc";
import { REPORT_LIMIT } from "./report";
import { endedLines, endNotices, handLate, type LateHost } from "../agent/late-background";
import { neverFinishedNote, stillRunningNote, unreadWordsNote, workerEndedNote, workerLateNote } from "../prompt-arch/notes";

/** What the late path needs of the adapter; `window` null: off for this process's model. */
export interface LateContext {
  host: LateHost | undefined;
  closed(): boolean;
  window(proc: Proc): number | null;
}

export function commandTitles(proc: Proc): string[] {
  return [...proc.background.values()].filter((task) => task.kind !== "agent").map((task) => task.title);
}

/** The oldest command or Monitor its process still runs: what the pane lists for a worker that has reported. */
export function oldestCommand(proc: Proc | undefined) {
  return proc && [...proc.background.values()].filter((task) => task.kind !== "agent").sort((a, b) => a.since - b.since)[0];
}

/** Tells the core what it would lose if the app went away now (only with the late path on). */
export function watchLate(context: LateContext, id: string, proc: Proc): void {
  if (!context.host || context.closed()) return;
  // A report held for its background work is kept whether the late path is on or off: nobody has had it.
  const text = proc.monitorHold?.result.text;
  const report = text ? earlierReportText(text).slice(0, REPORT_LIMIT) : undefined;
  const on = context.window(proc) !== null;
  const watched = { running: on ? commandTitles(proc) : [], ended: on ? [...proc.late, ...proc.owed] : [], ...(report ? { report } : {}) };
  const key = watched.running.length || watched.ended.length || report ? JSON.stringify(watched) : undefined;
  if (key === proc.watched) return;
  proc.watched = key;
  context.host.watching(id, key ? watched : null);
}

/** The held report as a note, its commands still running; false: the owner did not take it. */
export function tellHeld(context: LateContext, proc: Proc): boolean {
  const r = proc.record, text = proc.monitorHold?.result.text;
  if (!context.host || context.closed() || !r || text === undefined) return false;
  const running = commandTitles(proc).map((title) => title.replace(/\s+/g, " ").slice(0, 200)).join("; ");
  return context.host.tellOwner(r.id, `(App: a background command of this worker is still running and has printed nothing for a while: ${running}. `
    + `The results below may be incomplete. The worker's run is not over: what waits for it has not started, and its final report follows when the command ends, `
    + `the worker is stopped or the wait limit is reached.)\n\n${text}`);
}

const workerOf = (id: string, r: NonNullable<Proc["record"]>) => ({ id, name: r.name, group: r.group, task: r.instructions });

/** `ended` of a run that is over: the worker takes it (inside its window) or its owner does, once. */
export function handOn(context: LateContext, id: string, proc: Proc, ended: string, cold: boolean, resume: boolean): void {
  const r = proc.record, host = context.host;
  if (!r || !host) return;
  proc.owed.add(ended);
  watchLate(context, id, proc);
  const worker = workerOf(id, r);
  // An offer can be held up (a report in line, a wait): by then the cache may be cold.
  const warm = () => Date.now() - (proc.idleSince ?? 0) <= (context.window(proc) ?? 0);
  handLate(host, id, (stopped) => workerLateNote(worker, ended, cold, stopped),
    resume ? () => (warm() ? workerEndedNote(ended) : undefined) : undefined,
    () => context.closed(), () => { proc.owed.delete(ended); watchLate(context, id, proc); });
}

/**
 * claude is about to wake this worker for a background command's end. false: it runs as before (a turn is under way or
 * coming, or the end is inside the cache window of a report still held). true: blocked, and the app hands the end on.
 * The caller has checked that `proc` still has the head that asks.
 */
export function lateWake(context: LateContext, id: string, proc: Proc, prompt: unknown): boolean {
  if (context.closed() || !context.host) return false;
  const notices = endNotices(prompt);
  if (!notices?.every((notice) => proc.commands.has(notice.id))) return false;
  for (const notice of notices) proc.commands.delete(notice.id);
  const window = context.window(proc), run = proc.run, held = proc.monitorHold;
  if (window === null || proc.queued.size || proc.held || proc.apiRetry || (run && (!held || held.turn))) return false;
  const cold = Date.now() - (proc.idleSince ?? 0) > window;
  if (run && !cold) return false;
  const ended = notices.map((notice) => endedLines(notice.summary, notice.outputFile)).join("\n");
  // Its report is still held: the blocked turn's empty result (onItem) sends it, or waits for the other commands.
  if (run) { proc.late.push(ended); watchLate(context, id, proc); return true; }
  // After the hook's answer is written: a resumed run's words follow it.
  queueMicrotask(() => handOn(context, id, proc, ended, cold, !cold));
  return true;
}

/** Words for a worker whose report holds ends: they go with them, and are no longer held. */
export function heldWords(proc: Proc, words: string): string {
  const text = `${workerEndedNote(proc.late.join("\n"))}\n\n${words}`;
  proc.late = [];
  return text;
}

/** The report of a run that is over, with what ended late, what was lost and what still runs. */
export function lateReportText(proc: Proc, finalText: string | null, lost: readonly string[], running: readonly string[]): string {
  const r = proc.record!;
  const late = proc.late.length ? workerLateNote(workerOf(r.id, r), proc.late.join("\n"), true) : null;
  const text = [late, late && finalText ? `Its last report:\n${finalText}` : finalText, ...lost, running.length ? stillRunningNote(running) : null]
    .filter(Boolean).join("\n\n");
  proc.late = [];
  return text;
}

/** What goes with a process that ended: commands still running, and words sent into it that it never read. */
export function lostNotes(running: readonly string[], unread: readonly string[]): string[] {
  return [...(running.length ? [neverFinishedNote(running)] : []), ...(unread.length ? [unreadWordsNote(unread)] : [])];
}
