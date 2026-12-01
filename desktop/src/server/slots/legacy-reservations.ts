// A compact, durable fence for a legacy handler's external effects. The slot's regular receipt takes over once
// the queue advances. All operations run on the server writer's transaction; nothing here stores plugin inputs or outputs.
import { Slot } from "../../protocol";
import type { Db } from "../store";
import type { QueueRef } from "./tables";

export const LEGACY_RESERVATION_LIMIT = 1_024;
export const LEGACY_OUTCOME_UNKNOWN = "The command may have run before its result was saved. Its outcome is unknown.";
let warnedMalformedReservations = false;

export function legacyReservation(tx: Db, slot: Slot): string | undefined {
  const row = tx.prepare("SELECT cmdHash FROM legacy_reservations WHERE origin = ? AND originEpoch = ? AND target = ? AND n = ?")
    .get(slot.origin, slot.originEpoch, slot.target, slot.n);
  return row && String(row.cmdHash);
}

export function legacyReservationsFull(tx: Db): boolean {
  const row = tx.prepare("SELECT COUNT(*) AS count FROM legacy_reservations").get()!;
  return Number(row.count) >= LEGACY_RESERVATION_LIMIT;
}

export function oldestLegacyReservations(tx: Db, phase: "startup" | "reclaim"): { slot: Slot; hash: string }[] {
  // SQLite integers can be wider than the safe range of a wire slot. Select those invalid ordinals as NULL,
  // and keep row IDs as exact decimal strings so node:sqlite can read even a damaged row.
  const rows = tx.prepare(`
    SELECT CAST(id AS TEXT) AS reservationId, origin, originEpoch, target,
      CASE WHEN n BETWEEN 1 AND ? THEN n END AS n, cmdHash
    FROM legacy_reservations ORDER BY id
  `).all(Number.MAX_SAFE_INTEGER);
  const reservations: { slot: Slot; hash: string }[] = [];
  for (const { reservationId, cmdHash, ...slot } of rows) {
    const parsed = Slot.safeParse(slot);
    if (parsed.success) {
      reservations.push({ slot: parsed.data, hash: String(cmdHash) });
      continue;
    }
    // A valid wire slot cannot match this row. Clean it up only in the startup transaction.
    if (phase === "startup") tx.prepare("DELETE FROM legacy_reservations WHERE id = ?").run(reservationId);
  }
  const malformed = rows.length - reservations.length;
  if (malformed > 0 && !warnedMalformedReservations) {
    warnedMalformedReservations = true;
    console.warn(`[botlingd] Malformed legacy reservations: ${malformed}.`);
  }
  return reservations;
}

export function insertLegacyReservation(tx: Db, slot: Slot, hash: string): void {
  tx.prepare("INSERT INTO legacy_reservations (origin, originEpoch, target, n, cmdHash) VALUES (?, ?, ?, ?, ?)")
    .run(slot.origin, slot.originEpoch, slot.target, slot.n, hash);
}

/** Evict only once receipts or a skip cover these slots, in the same transaction. */
export function evictLegacyReservations(tx: Db, queue: QueueRef, next: number): void {
  tx.prepare("DELETE FROM legacy_reservations WHERE origin = ? AND originEpoch = ? AND target = ? AND n < ?")
    .run(queue.origin, queue.originEpoch, queue.target, next);
}
