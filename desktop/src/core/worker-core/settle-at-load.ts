// What a ledger record left at work (or cleaning up) becomes when it is read after the app went away.
import { INTERRUPTED_REPORT } from "./classify";
import type { WorkerLedgerRecord } from "./ledger";
import { noReport } from "./lives";
import { REPORT_LIMIT } from "./report";

/**
 * A ledger record read after the app went away (its core's start, or the bot's start before a head's core is up): one at
 * work is interrupted (never replayed) and one that was cleaning up needs its processes checked before a follow-up.
 * True: it changed (save it).
 */
export function settleAtLoad(record: WorkerLedgerRecord, by: "restart" | "crash", now: number): boolean {
  if (record.status === "running") {
    Object.assign(record, { status: "interrupted", interruptedBy: by, recovery: "required",
      // A waiting run cut by the app going away was last known active when it started, not at this load (unknown: cold).
      endedAt: record.wait ? record.runStartedAt ?? 0 : now, report: { ...noReport(), text: withWake(record, INTERRUPTED_REPORT[by]), status: "interrupted" } });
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
