// Background cleanup of acknowledged slot receipts (protocol v1 §11.3): deletes receipts strictly below
// each queue's stored ackedFloor minus `keepRecent` in small row- and byte-budgeted writer transactions so the event loop is never
// blocked for long. On a synthetic database (Mac, F_FULLFSYNC, 2026-12-24) one batch took p50 6.6 ms, p95 14 ms,
// max 39 ms; with 255 KB rows p50 12 ms, max 61 ms. Never deletes a skip range covering >= cut, and never triggers VACUUM.
import type { Db, WriterLabel } from "../store";
import { WriterClosedError } from "../store/writer";
import { deletePrunableReceiptsBatch, queuesWithAckedFloor } from "./tables";

/** Always keep at least this many acknowledged receipts below `ackedFloor` (guards against in-flight cancel/cmd races). */
export const RECEIPT_KEEP_RECENT = 64;
/** Maximum receipt rows deleted in one short writer transaction. */
export const RECEIPT_BATCH_ROWS = 50;
/** Maximum total outcome bytes deleted in one short writer transaction (at least one row is always taken). */
export const RECEIPT_BATCH_BYTES = 128 * 1024;

export interface ReceiptPruneReport {
  queues: number;
  deleted: number;
  bytes: number;
  batches: number;
  stopped: boolean;
}

export interface ReceiptPruneDeps {
  submit<T>(command: (db: Db) => T, label?: WriterLabel): Promise<T>;
  keepRecent?: number;
  batchRows?: number;
  batchBytes?: number;
  pause?: () => Promise<void>;
  stopped?: () => boolean;
}

const pausing = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

/**
 * Deletes acknowledged receipts strictly below `ackedFloor - keepRecent` for every queue with a stored floor.
 * Resumable: stopping between batches leaves the store consistent; the next run picks up where this one stopped.
 */
export async function pruneReceipts(deps: ReceiptPruneDeps): Promise<ReceiptPruneReport> {
  const keepRecent = Math.max(0, Math.floor(deps.keepRecent ?? RECEIPT_KEEP_RECENT));
  const maxRows = Math.max(1, Math.floor(deps.batchRows ?? RECEIPT_BATCH_ROWS));
  const maxBytes = Math.max(1, Math.floor(deps.batchBytes ?? RECEIPT_BATCH_BYTES));
  const pause = deps.pause ?? pausing;
  const stopped = () => deps.stopped?.() === true;
  const report: ReceiptPruneReport = { queues: 0, deleted: 0, bytes: 0, batches: 0, stopped: false };
  try {
    const queues = await deps.submit((db) => queuesWithAckedFloor(db, keepRecent + 1), "prune:scan");
    for (const queue of queues) {
      if (stopped()) { report.stopped = true; break; }
      const cut = Math.max(1, queue.ackedFloor - keepRecent);
      if (cut <= 1) continue;
      let queueDeleted = 0;
      for (;;) {
        if (stopped()) { report.stopped = true; break; }
        const step = await deps.submit((db) => deletePrunableReceiptsBatch(db, queue, cut, { maxRows, maxBytes }), "prune:receipts");
        report.batches += 1;
        report.deleted += step.deleted;
        report.bytes += step.bytes;
        queueDeleted += step.deleted;
        if (!step.more || step.deleted === 0) break;
        await pause();
      }
      if (queueDeleted > 0) report.queues += 1;
      if (report.stopped) break;
    }
  } catch (error) {
    if (error instanceof WriterClosedError) return { ...report, stopped: true };
    throw error;
  }
  return report;
}
