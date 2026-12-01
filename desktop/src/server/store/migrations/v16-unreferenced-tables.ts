import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, fstatSync, lstatSync, openSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { Migration } from "../schema";
import { openDb } from "../sqlite";

// DEC-3, docs/decisions/unreferenced-tables.md. Only these tables lost all readers and writers.
const TABLES = [
  "peerlogs", "peerlog_entries", "peer_content", "peer_content_refs", "peer_content_lines", "chunk_cache",
  "roster", "prefs", "grants", "forwardq", "forwarddead", "fwdcancels",
  "variants", "media_jobs", "content_meta", "import_ids",
] as const;

function copyTables(source: string, destination: string, tables: readonly string[]): void {
  const copy = openDb(destination);
  try {
    // The migration holds BEGIN IMMEDIATE on the source. This connection can read its committed
    // rows, and no writer can change them between this copy and the drop.
    copy.prepare("ATTACH DATABASE ? AS legacy").run(source);
    copy.exec("BEGIN");
    const tableSql = copy.prepare("SELECT sql FROM legacy.sqlite_schema WHERE type = 'table' AND name = ?");
    const indexSql = copy.prepare(
      "SELECT sql FROM legacy.sqlite_schema WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name",
    );
    for (const table of tables) {
      const sql = tableSql.get(table)?.sql;
      if (typeof sql !== "string") throw new Error("Legacy table schema is missing.");
      copy.exec(sql);
      // Copy inside SQLite so BLOBs, 64-bit integers and embedded NULs survive without JS conversion.
      copy.exec(`INSERT INTO main."${table}" SELECT * FROM legacy."${table}"`);
      for (const index of indexSql.all(table)) copy.exec(String(index.sql));
    }
    copy.exec("COMMIT");
    if (copy.pragma("main.quick_check") !== "ok") throw new Error("Legacy table archive failed its SQLite check.");
  } finally {
    copy.close();
  }
}

function archiveTables(file: string, tables: readonly string[]): void {
  const source = realpathSync.native(file);
  const archive = `${source}.unreferenced-tables-${new Date().toISOString().replace(/:/g, "")}-${randomUUID()}.db`;
  const partial = `${archive}.partial`;
  const fd = openSync(partial, "wx", 0o600);
  try {
    const opened = fstatSync(fd);
    const checkPartial = () => {
      const named = lstatSync(partial);
      if (!opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) {
        throw new Error("Legacy table archive staging file changed.");
      }
    };
    checkPartial();
    copyTables(source, partial, tables);
    fsyncSync(fd);
    checkPartial();
    renameSync(partial, archive);
    const dir = openSync(dirname(archive), "r");
    try { fsyncSync(dir); } finally { closeSync(dir); }
  } finally {
    try { closeSync(fd); } finally { rmSync(partial, { force: true }); }
  }
}

export const unreferencedTablesMigration: Migration = {
  version: 16,
  description: "archive and drop the 16 tables left by retired features (DEC-3)",
  deferOnBackupFailure: true,
  up(db) {
    const exists = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?");
    const present = TABLES.filter((table) => exists.get(table));
    const populated = present.filter((table) => db.prepare(`SELECT 1 FROM main."${table}" LIMIT 1`).get());
    if (populated.length) {
      try {
        archiveTables(db.path, populated);
      } catch {
        process.emitWarning("Could not archive the retired server.db tables. Their removal will be retried on the next start.");
        return false;
      }
    }
    for (const table of present) db.exec(`DROP TABLE main."${table}"`);
  },
};
