// An app-managed worker's ledger record projected onto what shows it (shared-core spec 3.4, 3.5): its row in
// subagents.json and its chip in the reply that started it here, its registry entry and its step through the bot
// (`Bot.projectWorker`). status.ts decides every one of them; the worker's own end notices never do.
import { existsSync } from "node:fs";
import { projectBackgroundTask } from "./background-tasks";
import type { ChatRecord } from "./store/records";
import { toSwiftDate } from "./store/records";
import type { SubagentBook, SubagentRecord } from "./subagents";
import { settleAtLoad, stepFailed, subagentStatus, WorkerLedger, type WorkerLedgerRecord } from "./worker-core";

export interface WorkerProjection {
  /** Its row (null: the book does not list it yet; its opening items will). */
  row: SubagentRecord | null;
  rowChanged: boolean;
  /** The row was running and is not now: the run's end, to be told once. */
  ended: boolean;
  /** The chat record whose chip changed. */
  chip: ChatRecord | null;
  /** Whether the step that started it shows as failed. */
  stepFailed: boolean;
}

/**
 * Projects `record` onto `book` (the row) and `chats` (the chip, newest record first found). A run's start is the
 * opening items' (`subagentStarted` keeps the row's run history), so a running record changes neither.
 */
export function projectWorker(book: SubagentBook, chats: ChatRecord[], record: WorkerLedgerRecord): WorkerProjection {
  const row = book.get(record.id) ?? null;
  const status = subagentStatus(record);
  const wasRunning = row?.status === "running";
  let rowChanged = status !== "running" && !!book.project(record.id, { status, endedAt: record.endedAt ? toSwiftDate(record.endedAt) : null, result: record.report.text });
  // Its wait (app_wait), keeping the last check the routine told the row.
  const wait = row && record.wait ? { ...(row.wait?.routine === record.wait.routine ? row.wait : {}),
    routine: record.wait.routine, label: record.wait.label, until: toSwiftDate(record.wait.until) } : undefined;
  if (row && (row.wait?.routine !== wait?.routine)) {
    if (wait) row.wait = wait;
    else delete row.wait;
    rowChanged = status !== "running";
  }
  const chip = record.status !== "running" ? projectBackgroundTask(chats, record.id, record, record.report.text) : null;
  return { row, rowChanged, ended: wasRunning && status !== "running", chip, stepFailed: stepFailed(record) };
}

/**
 * At start: the ledger may have committed a run, or the conversation its engine named, before the row was written (the
 * index is saved separately). The row takes the ledger's run and saved conversation where it lacks them; a row already
 * at that run with its conversation (and its turn) is left as it is. True: the row changed.
 */
export function restoreRunIdentity(book: SubagentBook, record: WorkerLedgerRecord): boolean {
  const execution = book.get(record.id)?.execution;
  if (record.run < 1 || (execution && execution.run > record.run)) return false;
  const kept = execution?.run === record.run ? execution : undefined;
  if (kept && (kept.threadId || !record.conversationId)) return false;
  return book.execution(record.id, { run: record.run, ownerSessionId: kept?.ownerSessionId || record.ownerSessionId || null,
    threadId: record.conversationId, turnId: kept?.turnId ?? null });
}

/**
 * A member's ledger at start, before any core is up (a Codex or Antigravity core comes with its head): a worker the app
 * went away from at work is interrupted and saved so (`settleAtLoad`, as its core does at its start), and each row takes
 * the ledger's run and saved conversation where it lacks them (`restored`: the rows that changed). Null: unreadable.
 */
export function ledgerAtStart(file: string, book: SubagentBook, log: (line: string) => void): { records: WorkerLedgerRecord[]; restored: Set<string> } | null {
  const ledger = new WorkerLedger(file);
  let records: WorkerLedgerRecord[];
  try { records = existsSync(file) ? ledger.load() : []; }
  catch (error) { log(`worker ledger: ${(error as Error).message}`); return null; }
  const now = Date.now();
  const settled = records.filter((record) => settleAtLoad(record, "crash", now));
  if (settled.length) {
    try { ledger.save(records); }
    catch (error) { log(`worker ledger: the interruption of ${settled.length} worker(s) was not saved: ${(error as Error).message}`); }
  }
  return { records, restored: new Set(records.filter((record) => restoreRunIdentity(book, record)).map((record) => record.id)) };
}
