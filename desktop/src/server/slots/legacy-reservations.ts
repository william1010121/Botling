// A compact, durable fence for a legacy handler's external effects. The slot's regular receipt takes over once
// the queue advances. All operations run on the server writer's transaction; nothing here stores plugin inputs or outputs.
import { Slot } from "../../protocol";
import type { Db } from "../store";
import type { QueueRef } from "./tables";

export const LEGACY_RESERVATION_LIMIT = 1_024;
export const LEGACY_OUTCOME_UNKNOWN = "The command may have run before its result was saved. Its outcome is unknown.";

export function legacyReservation(tx: Db, slot: Slot): string | undefined {
  const row = tx.prepare("SELECT cmdHash FROM legacy_reservations WHERE origin = ? AND originEpoch = ? AND target = ? AND n = ?")
    .get(slot.origin, slot.originEpoch, slot.target, slot.n);
  return row && String(row.cmdHash);
}

export function legacyReservationsFull(tx: Db): boolean {
  const row = tx.prepare("SELECT COUNT(*) AS count FROM legacy_reservations").get()!;
  return Number(row.count) >= LEGACY_RESERVATION_LIMIT;
}

export function oldestLegacyReservations(tx: Db): { slot: Slot; hash: string }[] {
  return tx.prepare("SELECT origin, originEpoch, target, n, cmdHash FROM legacy_reservations ORDER BY id").all()
    .map(({ cmdHash, ...slot }) => ({ slot: Slot.parse(slot), hash: String(cmdHash) }));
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
