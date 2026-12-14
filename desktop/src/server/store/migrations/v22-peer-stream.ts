import type { Migration } from "../schema";

/**
 * The satellite's worker life cycle (docs/remote-server-ssh.md "The `peer:` stream", card R11; src/server/peer/stream.ts
 * and workers.ts). Empty on a primary. Version 22: R09 has v21 (the primary's peer cursors); the coordinator renumbers
 * at merge if needed.
 *
 * - `peer_runs`: one row per run key (a `peer.worker.start` key and every `peer.worker.send` key), written in the
 *   transaction that admits the run. `state` moves `running` → `ended` (with `outcome`) or `interrupted` once, in the
 *   transaction that writes that run's last `peer:` entry: a run is settled exactly once (CS-11). `coreRun` is the
 *   satellite core's own run number of the worker.
 * - `peer_cancels`: a `peer.worker.cancel` for a key this satellite did not know yet (the start had not arrived): a later
 *   start with that key is refused, never run.
 * - `peer_streams` / `peer_entries`: the `peer:<primary>` stream. `acked` is the highest seq the primary acked (durably
 *   written on its side); entries above it are never pruned. `tail` / `tailHash`: the last pruned entry.
 */
export const peerStreamMigration: Migration = {
  version: 22,
  description: "the satellite's peer runs and peer: stream (src/server/peer/stream.ts): peer_runs, peer_cancels, peer_streams, peer_entries",
  up(db) {
    db.exec(`
      CREATE TABLE peer_runs (
        key TEXT PRIMARY KEY, worker TEXT NOT NULL, owner TEXT NOT NULL, primaryId TEXT NOT NULL, run INTEGER NOT NULL,
        coreRun INTEGER NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, outcome TEXT, admittedAt INTEGER NOT NULL,
        UNIQUE (worker, coreRun)
      ) WITHOUT ROWID;
      CREATE INDEX peer_runs_state ON peer_runs (state);
      CREATE TABLE peer_cancels (key TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE peer_streams (
        primaryId TEXT PRIMARY KEY, logId TEXT NOT NULL, head INTEGER NOT NULL, headHash TEXT NOT NULL,
        tail INTEGER NOT NULL, tailHash TEXT NOT NULL, acked INTEGER NOT NULL, retired TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE peer_entries (
        primaryId TEXT NOT NULL, seq INTEGER NOT NULL, logId TEXT NOT NULL, hlc TEXT NOT NULL, kind TEXT NOT NULL,
        body TEXT NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (primaryId, seq)
      ) WITHOUT ROWID;
    `);
  },
};
