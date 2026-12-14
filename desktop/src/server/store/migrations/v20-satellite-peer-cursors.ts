import type { Migration } from "../schema";

/**
 * The primary's read position in each satellite's `peer:` stream (docs/remote-server-ssh.md "The `peer:` stream",
 * card R09; src/server/satellites/peer-cursors.ts). One row per satellite: the cursor after the last entry durably
 * applied (null before the first one) and the stream's retired logIds (a `reset`, never read again). The cursor is
 * written in the same transaction as the entries it covers, so the stream's `ack` follows a write that is on disk.
 */
export const satellitePeerCursorsMigration: Migration = {
  version: 20,
  description: "the primary's cursor in each satellite's peer: stream (src/server/satellites/peer-cursors.ts): satellite_peer_cursors",
  up(db) {
    db.exec(`
      CREATE TABLE satellite_peer_cursors (
        satelliteId TEXT PRIMARY KEY, logId TEXT, seq INTEGER, hash TEXT, retired TEXT NOT NULL, updatedAt INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);
  },
};
