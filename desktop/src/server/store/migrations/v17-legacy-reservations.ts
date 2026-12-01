import type { Migration } from "../schema";

export const legacyReservationsMigration: Migration = {
  version: 17,
  description: "in-progress replay-protected legacy slots",
  up(db) {
    db.exec(`
      CREATE TABLE legacy_reservations (
        id INTEGER PRIMARY KEY,
        origin TEXT NOT NULL, originEpoch TEXT NOT NULL, target TEXT NOT NULL,
        n INTEGER NOT NULL, cmdHash TEXT NOT NULL,
        UNIQUE (origin, originEpoch, target, n)
      );
    `);
  },
};
