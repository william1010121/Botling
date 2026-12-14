import type { Migration } from "../schema";

/**
 * The satellite's `key → worker` table (docs/remote-server-ssh.md "Idempotent start keys", card R10;
 * src/server/peer/workers.ts). One row per `peer.worker.start` key, written in the transaction that admits the worker:
 * the key is the primary key, so a replayed start (also after a restart) finds its worker and starts nothing. `owner`
 * is the primary bot id the worker belongs to, `folder` the allowed folder's id. Empty on a primary.
 */
export const peerWorkersMigration: Migration = {
  version: 20,
  description: "the satellite's peer worker keys (src/server/peer/workers.ts): peer_workers",
  up(db) {
    db.exec(`
      CREATE TABLE peer_workers (
        key TEXT PRIMARY KEY, worker TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, folder TEXT NOT NULL,
        task TEXT NOT NULL, run INTEGER NOT NULL, bypass INTEGER NOT NULL, admittedAt INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);
  },
};
