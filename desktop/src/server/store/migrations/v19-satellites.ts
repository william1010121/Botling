import type { Migration } from "../schema";

/**
 * The primary's satellite registry (docs/remote-server-ssh.md, card R04; src/server/satellites/registry.ts). A removed
 * satellite keeps its row with `state = 'gone'` so tasks that name it still resolve; the alias and the name are unique
 * only among satellites that are not gone, so the same machine can be added again after a removal.
 */
export const satellitesMigration: Migration = {
  version: 19,
  description: "the satellite registry (src/server/satellites/registry.ts): satellites",
  up(db) {
    db.exec(`
      CREATE TABLE satellites (
        id TEXT PRIMARY KEY, alias TEXT NOT NULL, name TEXT NOT NULL, folders TEXT NOT NULL, bundle TEXT,
        state TEXT NOT NULL, addedAt INTEGER NOT NULL, setupAt INTEGER, removedAt INTEGER
      ) WITHOUT ROWID;
      CREATE UNIQUE INDEX satellites_alias_live ON satellites (alias) WHERE state <> 'gone';
      CREATE UNIQUE INDEX satellites_name_live ON satellites (lower(name)) WHERE state <> 'gone';
    `);
  },
};
