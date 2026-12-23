import type { Migration } from "../schema";

/**
 * Tracks each slot queue's highest acknowledged `floor` (the smallest slot the origin still holds unresolved in its
 * durable outbox). Every slot strictly below `ackedFloor` has already been durably settled by the origin, so background
 * receipt pruning can safely delete old receipts below `ackedFloor - keepRecent` without ever re-running a command.
 * Metadata-only DDL on the small `slots` table: no table rewrite and no VACUUM.
 */
export const slotsAckedFloorMigration: Migration = {
  version: 23,
  description: "track each slot queue's acknowledged floor (src/server/slots): slots.ackedFloor",
  up(db) {
    db.exec("ALTER TABLE slots ADD COLUMN ackedFloor INTEGER NOT NULL DEFAULT 1");
  },
};
