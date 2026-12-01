import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, fstatSync, lstatSync, openSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { commitFlushed } from "../connection";
import type { Migration } from "../schema";
import { openDb, type Db } from "../sqlite";

// DEC-3, docs/decisions/unreferenced-tables.md. Only these tables lost all readers and writers.
const TABLES = [
  "peerlogs", "peerlog_entries", "peer_content", "peer_content_refs", "peer_content_lines", "chunk_cache",
  "roster", "prefs", "grants", "forwardq", "forwarddead", "fwdcancels",
  "variants", "media_jobs", "content_meta", "import_ids",
] as const;
const PENDING = "retiredTablesArchivePending";

function copyTables(source: string, destination: string, tables: readonly string[]): string[] {
  const copy = openDb(destination);
  try {
    // Cleanup holds BEGIN IMMEDIATE on the source. This connection can read its committed
    // rows, and no writer can change them between this copy and the drop.
    copy.exec("PRAGMA fullfsync = ON");
    copy.prepare("ATTACH DATABASE ? AS source").run(source);
    copy.exec("BEGIN");
    const tableSql = copy.prepare("SELECT sql FROM source.sqlite_schema WHERE type = 'table' AND name = ?");
    const indexSql = copy.prepare(
      "SELECT sql FROM source.sqlite_schema WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name",
    );
    const counts: string[] = [];
    for (const table of tables) {
      const sql = tableSql.get(table)?.sql;
      if (typeof sql !== "string") {
        throw Object.assign(new Error("Retired table schema is missing."), { code: "ARCHIVE_SCHEMA_MISSING" });
      }
      copy.exec(sql);
      // Copy inside SQLite so BLOBs, 64-bit integers and embedded NULs survive without JS conversion.
      const { changes } = copy.prepare(`INSERT INTO main."${table}" SELECT * FROM source."${table}"`).run();
      counts.push(`${table}=${changes}`);
      for (const index of indexSql.all(table)) copy.exec(String(index.sql));
    }
    copy.exec("COMMIT");
    if (copy.pragma("main.quick_check") !== "ok") {
      throw Object.assign(new Error("Retired table archive failed its SQLite check."), { code: "ARCHIVE_QUICK_CHECK" });
    }
    return counts;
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
        throw Object.assign(new Error("Retired table archive staging file changed."), { code: "ARCHIVE_STAGING_CHANGED" });
      }
    };
    checkPartial();
    const counts = copyTables(source, partial, tables);
    fsyncSync(fd);
    const bytes = fstatSync(fd).size;
    checkPartial();
    renameSync(partial, archive);
    const dir = openSync(dirname(archive), "r");
    try { fsyncSync(dir); } finally { closeSync(dir); }
    console.info(`Retired server.db tables archived: ${bytes} bytes, rows ${counts.join(", ")}.`);
  } finally {
    try { closeSync(fd); } finally { rmSync(partial, { force: true }); }
  }
}

export const unreferencedTablesMigration: Migration = {
  version: 16,
  description: "schedule archiving of tables left by retired features (DEC-3)",
  up(db) {
    db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, '1')").run(PENDING);
  },
};

/** Clean up after schema upgrades so pending archives never hold up a required migration. */
export function archiveRetiredTables(db: Db): void {
  const pending = db.prepare("SELECT 1 FROM meta WHERE key = ?");
  if (!pending.get(PENDING)) return;
  let step = "starting cleanup";
  try {
    commitFlushed(db, () => {
      if (!pending.get(PENDING)) return;
      const exists = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?");
      const present = TABLES.filter((table) => exists.get(table));
      const populated = present.filter((table) => db.prepare(`SELECT 1 FROM main."${table}" LIMIT 1`).get());
      step = "writing archive";
      if (populated.length) archiveTables(db.path, populated);
      step = "dropping tables";
      for (const table of present) db.exec(`DROP TABLE IF EXISTS main."${table}"`);
      db.prepare("DELETE FROM meta WHERE key = ?").run(PENDING);
      step = "committing cleanup";
    });
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    const cause = typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : "unknown error";
    // SQLite and filesystem messages may embed table values or full paths. Log only the code.
    process.emitWarning(`Retired server.db table cleanup will retry next start. Failed while ${step} (${cause}).`);
  }
}
