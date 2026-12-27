// What a ledger record left at work (or cleaning up) becomes when it is read after the app went away.
import { INTERRUPTED_REPORT } from "./classify";
import type { WorkerLedgerRecord } from "./ledger";
import { noReport } from "./lives";
import { neverFinishedNote } from "../prompt-arch/notes";
import { REPORT_LIMIT } from "./report";

/**
 * A ledger record read after the app went away (its core's start, or the bot's start before a head's core is up): one at
 * work is interrupted (never replayed) and one that was cleaning up needs its processes checked before a follow-up.
 * True: it changed (save it).
 */
export function settleAtLoad(record: WorkerLedgerRecord, by: "restart" | "crash", now: number): boolean {
  const running = record.status === "running", said = sayWatched(record);
  const changed = settleRun(record, by, now, said);
  if (!running) settleWatched(record, said);
  return changed || !!said;
}

/** Background commands the app was watching went with it (late-background.ts): what ended and what never did. */
function sayWatched(record: WorkerLedgerRecord): { text: string; ended: boolean } | null {
  const data = record.engineData.watched as { running?: unknown; ended?: unknown; report?: unknown } | undefined;
  if (!data) return null;
  delete record.engineData.watched;
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
  const running = strings(data.running), ended = strings(data.ended);
  const report = typeof data.report === "string" ? data.report : "";
  const text = [report, ...ended, ...(running.length ? [neverFinishedNote(running)] : [])].filter(Boolean).join("\n");
  // A held report, like a result, is something nobody has had.
  return text ? { text, ended: ended.length > 0 || !!report } : null;
}

/** A run that had ended already: the bot is told. A run cut now carries it in its interrupted report (`settleRun`). */
function settleWatched(record: WorkerLedgerRecord, said: { text: string; ended: boolean } | null): void {
  if (!said) return;
  // A run already cut at quit keeps it in its interrupted report, unless it holds a result nobody has had.
  if (record.status === "interrupted" && !said.ended) {
    record.report.text = `${record.report.text ?? ""}\n\n${said.text}`.slice(0, REPORT_LIMIT);
    return;
  }
  const old = record.report.text;
  record.engineData.outlivedWait = true;
  record.report = { state: "pending", text: (old ? `${said.text}\n\nIts last report:\n${old}` : said.text).slice(0, REPORT_LIMIT), status: record.report.status ?? "done", attempts: 0 };
}

function settleRun(record: WorkerLedgerRecord, by: "restart" | "crash", now: number, watched: { text: string; ended: boolean } | null): boolean {
  if (record.status === "running") {
    Object.assign(record, { status: "interrupted", interruptedBy: by, recovery: "required",
      // A waiting run cut by the app going away was last known active when it started, not at this load (unknown: cold).
      endedAt: record.wait ? record.runStartedAt ?? 0 : now, report: { ...noReport(), text: withWake(record, INTERRUPTED_REPORT[by]), status: "interrupted" } });
    if (watched) record.report.text = `${record.report.text}\n\n${watched.text}`.slice(0, REPORT_LIMIT);
    // A result nobody has had: this interrupted report goes to the owner.
    if (watched?.ended) { record.report.state = "pending"; record.engineData.outlivedWait = true; }
    delete record.cleanup;
    return true;
  }
  if (record.cleanup !== "pending") return false;
  delete record.cleanup;
  record.recovery = "required";
  return true;
}

/** A woken run cut short keeps what the check said in the report it leaves. */
export const withWake = (r: WorkerLedgerRecord, text: string) => (typeof r.engineData.waitWake === "string" ? `${text}\n\n${r.engineData.waitWake}`.slice(0, REPORT_LIMIT) : text);
