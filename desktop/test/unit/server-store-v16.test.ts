import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { migrate, MIGRATIONS, openServerStore, openWriterDb, type Db, type Migration, type ServerStore } from "../../src/server/store";
import * as sqlite from "../../src/server/store/sqlite";

vi.mock("node:fs", async (original) => ({ ...await original<typeof fs>() }));
vi.mock("../../src/server/store/sqlite", async (original) => ({ ...await original<typeof sqlite>() }));

const prefix = "server.db.unreferenced-tables-";
const pending = "retiredTablesArchivePending";
const dirs: string[] = [];
const stores: ServerStore[] = [];
const v15 = MIGRATIONS.filter((migration) => migration.version <= 15);
const v16 = MIGRATIONS.filter((migration) => migration.version <= 16);
const v17: Migration = {
  version: 17,
  description: "test required slot schema",
  up(db) {
    db.exec("CREATE TABLE legacy_reservations (id TEXT PRIMARY KEY); INSERT INTO legacy_reservations VALUES ('existing')");
  },
};
const fixtures = new Map([
  ["peerlogs", "('bot:p', 'peer', 'log', 1, 3, 'hash', NULL, '[]', 500, 29, 30)"],
  ["peerlog_entries", "('bot:p', 3, '{\"hello\":\"世界\"}')"],
  ["peer_content", "('peer', 'file', '', 21, 'text/plain', '[]', 24)"],
  ["peer_content_refs", "('peer', 'file', 'bot:p', 3)"],
  ["peer_content_lines", "('p', 'line', 'file.txt', 'peer', 'file', 'text/plain', 'ready', 'bot:p', 3)"],
  ["chunk_cache", "('peer', 'file', '', 1, 1048576, 30, NULL)"],
  ["roster", "('statement', 'Add', NULL, X'00FF10', 9223372036854775807)"],
  ["prefs", "('one', 'a' || char(0) || '世界', NULL, 'peer'), ('two', NULL, 'clock', 'another')"],
  ["grants", "('grant', 'remote', '/prefix', 'read', NULL, 15, 'server', 'always', NULL, 25)"],
  ["forwardq", "('origin', 'epoch', 'bot:p', 3, 'peer', 'hash', 'command', 50)"],
  ["forwarddead", "('origin', 'epoch', 'bot:p', 4, 'peer', 'hash', 'broken command', 50, 55, 'bad frame')"],
  ["fwdcancels", "('origin', 'epoch', 'bot:p', 3, 'peer', 60)"],
  ["variants", "('file', 'preview', NULL, 'ready', 16, '/preview', NULL, 100, 'image/png', '{}', 15)"],
  ["media_jobs", "('file', 'preview', 'queued', 2, NULL, 20)"],
  ["content_meta", "('file', '{\"pages\":2}')"],
  ["import_ids", "('old', 'new', 'bot', 'source')"],
]);
const keptRow = { stream: "srv:local", key: "plugin:keep", rev: 2, body: '{"keep":true}', deleted: 0 };

function seedV15(seed: (db: Db) => void): string {
  const dir = fs.mkdtempSync(join(tmpdir(), "botling-store-v16-"));
  dirs.push(dir);
  const db = openWriterDb(join(dir, "server.db"));
  try {
    migrate(db, v15);
    db.exec("INSERT INTO rows VALUES ('srv:local', 'plugin:keep', 2, '{\"keep\":true}', 0)");
    seed(db);
  } finally {
    db.close();
  }
  return dir;
}

async function open(dir: string, migrations: readonly Migration[] = v16): Promise<ServerStore> {
  const store = await openServerStore(dir, { migrations, compaction: false, preMigrationFullCopyMaxBytes: 0 });
  stores.push(store);
  return store;
}

function archiveFiles(dir: string): string[] {
  return fs.readdirSync(dir).filter((name) => name.startsWith(prefix));
}

function tables(db: Db): string[] {
  return db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all().map((row) => String(row.name));
}

async function expectPending(store: ServerStore): Promise<void> {
  expect(store.meta(pending)).toBe("1");
  await store.submit((db) => {
    expect(tables(db).filter((table) => fixtures.has(table))).toEqual([...fixtures.keys()].sort());
    expect(db.prepare("SELECT value FROM prefs").get()).toEqual({ value: "saved" });
  });
}

async function expectRecovered(store: ServerStore): Promise<void> {
  expect(store.migrated).toEqual([]);
  expect(store.meta(pending)).toBeUndefined();
  await store.submit((db) => expect(tables(db).filter((table) => fixtures.has(table))).toEqual([]));
}

function snapshot(db: Db) {
  return new Map([...fixtures.keys()].map((table) => {
    // Project values that the JS wrapper cannot represent faithfully before reading the rows.
    const projection = table === "roster" ? "id, kind, member, bytes, CAST(receivedAt AS TEXT) AS receivedAt"
      : table === "prefs" ? "key, typeof(value) AS valueType, hex(value) AS valueHex, hlc, writer" : "*";
    return [table, db.prepare(`SELECT ${projection} FROM main."${table}"`).all()];
  }));
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it("archives every row of all 16 retired tables and drops only those tables", async () => {
  const dir = seedV15((db) => {
    for (const [table, values] of fixtures) db.exec(`INSERT INTO "${table}" VALUES ${values}`);
  });
  const beforeDb = sqlite.openDb(join(dir, "server.db"), { readOnly: true });
  const before = snapshot(beforeDb);
  const keptTables = tables(beforeDb).filter((table) => !fixtures.has(table));
  beforeDb.close();
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const store = await open(dir);
  expect(store.migrated).toEqual([16]);
  expect(store.meta(pending)).toBeUndefined();
  const [file] = archiveFiles(dir);
  expect(archiveFiles(dir)).toEqual([expect.stringMatching(/^server\.db\.unreferenced-tables-\d{4}-\d\d-\d\dT.*\.db$/)]);
  const archivePath = join(dir, file);
  expect(fs.statSync(archivePath).mode & 0o777).toBe(0o600);
  expect(info).toHaveBeenCalledWith(expect.stringContaining(`${fs.statSync(archivePath).size} bytes, rows`));
  expect(info).toHaveBeenCalledWith(expect.stringContaining("prefs=2"));
  const archive = sqlite.openDb(archivePath, { readOnly: true });
  try {
    expect(tables(archive)).toEqual([...fixtures.keys()].sort());
    expect(snapshot(archive)).toEqual(before);
    expect(archive.prepare("SELECT tbl_name FROM sqlite_schema WHERE name = 'grants_by_requester'").get()).toEqual({ tbl_name: "grants" });
  } finally { archive.close(); }
  const live = store.openReader();
  try {
    expect(tables(live)).toEqual(keptTables);
    expect(live.prepare("SELECT * FROM rows").all()).toEqual([keptRow]);
  } finally { live.close(); }
  await store.close();
  await expectRecovered(await open(dir));
  expect(archiveFiles(dir)).toEqual([file]);
});

it("skips missing tables and archives only the populated ones", async () => {
  const dir = seedV15((db) => db.exec("DROP TABLE peerlogs; INSERT INTO prefs (key, value) VALUES ('one', 'saved')"));
  const store = await open(dir);
  expect(store.migrated).toEqual([16]);
  const reader = store.openReader();
  try { expect(tables(reader).filter((table) => fixtures.has(table))).toEqual([]); } finally { reader.close(); }
  expect(store.meta(pending)).toBeUndefined();
  const archive = sqlite.openDb(join(dir, archiveFiles(dir)[0]), { readOnly: true });
  try {
    expect(tables(archive)).toEqual(["prefs"]);
    expect(archive.prepare("SELECT value FROM prefs").get()).toEqual({ value: "saved" });
  } finally { archive.close(); }
});

it.each(["create", "file sync", "rename", "directory sync"] as const)(
  "keeps all tables and retries after an archive %s failure",
  async (failure) => {
    const dir = seedV15((db) => db.exec("INSERT INTO prefs (key, value) VALUES ('one', 'saved')"));
    const openFile = fs.openSync;
    const sync = fs.fsyncSync;
    const rename = fs.renameSync;
    const writeError = Object.assign(new Error("sensitive test detail"), { code: "ENOSPC" });
    let archiving = false;
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      if (String(path).includes(prefix)) {
        archiving = true;
        if (failure === "create") throw writeError;
      }
      return openFile(path, flags, mode);
    });
    vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      if (archiving && failure === (fs.fstatSync(fd).isDirectory() ? "directory sync" : "file sync")) throw writeError;
      sync(fd);
    });
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to).includes(prefix) && failure === "rename") throw writeError;
      rename(from, to);
    });
    const migrations = [...v16, v17];
    const store = await open(dir, migrations);
    expect(store.migrated).toEqual([16, 17]);
    expect(store.meta("schemaVersion")).toBe("17");
    await expectPending(store);
    await store.submit((db) => expect(db.prepare("SELECT id FROM legacy_reservations").all()).toEqual([{ id: "existing" }]));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("ENOSPC"));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("sensitive test detail"));
    const previousArchives = archiveFiles(dir);
    expect(previousArchives).toHaveLength(failure === "directory sync" ? 1 : 0);
    expect(previousArchives.every((file) => file.endsWith(".db"))).toBe(true);
    await store.close();
    vi.restoreAllMocks();
    const reopened = await open(dir, migrations);
    await expectRecovered(reopened);
    expect(reopened.meta("schemaVersion")).toBe("17");
    await reopened.submit((db) => expect(db.prepare("SELECT id FROM legacy_reservations").all()).toEqual([{ id: "existing" }]));
    expect(archiveFiles(dir)).toHaveLength(previousArchives.length + 1);
    expect(archiveFiles(dir)).toEqual(expect.arrayContaining(previousArchives));
    const file = archiveFiles(dir).find((name) => !previousArchives.includes(name))!;
    const archive = sqlite.openDb(join(dir, file), { readOnly: true });
    try {
      expect(tables(archive)).toEqual(["prefs"]);
      expect(archive.prepare("SELECT value FROM prefs").get()).toEqual({ value: "saved" });
    } finally { archive.close(); }
  },
);

it("rolls back prior drops and keeps cleanup pending if a later drop throws", async () => {
  const dir = seedV15((db) => db.exec("INSERT INTO prefs (key, value) VALUES ('one', 'saved')"));
  const openDb = sqlite.openDb;
  const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  vi.spyOn(sqlite, "openDb").mockImplementation((file, options) => {
    const db = openDb(file, options);
    if (file === join(dir, "server.db") && !options?.readOnly) {
      const exec = db.exec.bind(db);
      vi.spyOn(db, "exec").mockImplementation((sql) => {
        if (/^DROP TABLE .*"prefs"$/.test(sql)) {
          // A prior drop already ran in the same transaction.
          expect(tables(db)).not.toContain("peerlogs");
          throw Object.assign(new Error(), { code: "SQLITE_IOERR" });
        }
        exec(sql);
      });
    }
    return db;
  });
  const store = await open(dir);
  expect(store.migrated).toEqual([16]);
  expect(store.meta("schemaVersion")).toBe("16");
  await expectPending(store);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("SQLITE_IOERR"));
  const published = archiveFiles(dir);
  expect(published).toHaveLength(1);
  await store.close();
  vi.restoreAllMocks();
  await expectRecovered(await open(dir));
  expect(archiveFiles(dir)).toHaveLength(2);
  expect(archiveFiles(dir)).toEqual(expect.arrayContaining(published));
});

it("refuses to publish or drop tables when the staged archive fails quick_check", async () => {
  const dir = seedV15((db) => db.exec("INSERT INTO prefs (key, value) VALUES ('one', 'saved')"));
  const openDb = sqlite.openDb;
  const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  let fullfsync: number | undefined;
  vi.spyOn(sqlite, "openDb").mockImplementation((file, options) => {
    const db = openDb(file, options);
    if (file.includes(prefix) && file.endsWith(".partial")) {
      const pragma = db.pragma.bind(db);
      vi.spyOn(db, "pragma").mockImplementation((body) => {
        if (body !== "main.quick_check") return pragma(body);
        fullfsync = Number(pragma("fullfsync"));
        return "simulated corruption";
      });
    }
    return db;
  });
  const store = await open(dir);
  expect(store.migrated).toEqual([16]);
  await expectPending(store);
  expect(fullfsync).toBe(1);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("ARCHIVE_QUICK_CHECK"));
  expect(archiveFiles(dir)).toEqual([]);
  await store.close();
  vi.restoreAllMocks();
  await expectRecovered(await open(dir));
  expect(archiveFiles(dir)).toHaveLength(1);
});

it("refuses to publish an archive whose staging file was swapped, and drops nothing", async () => {
  const dir = seedV15((db) => db.exec("INSERT INTO prefs (key, value) VALUES ('one', 'saved')"));
  const openFile = fs.openSync;
  const sync = fs.fsyncSync;
  let staged: string | undefined;
  let swapped = false;
  const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    // The pre-migration backup also stages a .partial file, in backups/: pick only the archive.
    if (String(path).includes(prefix) && String(path).endsWith(".partial")) staged = String(path);
    return openFile(path, flags, mode);
  });
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    sync(fd);
    if (staged && !swapped && !fs.fstatSync(fd).isDirectory()) {
      // The staged file is replaced by another file under the same name, after its content was synced.
      swapped = true;
      fs.unlinkSync(staged);
      fs.writeFileSync(staged, "another file");
    }
  });
  const store = await open(dir);
  expect(swapped).toBe(true);
  expect(store.migrated).toEqual([16]);
  await expectPending(store);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("ARCHIVE_STAGING_CHANGED"));
  expect(archiveFiles(dir)).toEqual([]);
  await store.close();
  vi.restoreAllMocks();
  await expectRecovered(await open(dir));
  expect(archiveFiles(dir)).toHaveLength(1);
});

it("creates the staging file exclusively and never writes through a pre-placed link", async () => {
  const dir = seedV15((db) => db.exec("INSERT INTO prefs (key, value) VALUES ('one', 'saved')"));
  const victim = join(dir, "victim.txt");
  fs.writeFileSync(victim, "keep me");
  const openFile = fs.openSync;
  let planted: string | undefined;
  const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    if (!planted && String(path).includes(prefix) && String(path).endsWith(".partial")) {
      planted = String(path);
      fs.symlinkSync(victim, planted);
    }
    return openFile(path, flags, mode);
  });
  const store = await open(dir);
  expect(planted).toBeDefined();
  expect(store.migrated).toEqual([16]);
  await expectPending(store);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("EEXIST"));
  expect(fs.readFileSync(victim, "utf8")).toBe("keep me");
  expect(archiveFiles(dir).filter((name) => name.endsWith(".db"))).toEqual([]);
  await store.close();
  vi.restoreAllMocks();
  await expectRecovered(await open(dir));
  expect(fs.readFileSync(victim, "utf8")).toBe("keep me");
  expect(archiveFiles(dir).filter((name) => name.endsWith(".db"))).toHaveLength(1);
});

it("keeps an earlier published archive when a retry archives at the same instant", async () => {
  const dir = seedV15((db) => db.exec("INSERT INTO prefs (key, value) VALUES ('one', 'saved')"));
  const openFile = fs.openSync;
  const sync = fs.fsyncSync;
  let archiving = false;
  vi.spyOn(Date.prototype, "toISOString").mockReturnValue("2026-12-01T00:00:00.000Z");
  vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    if (String(path).includes(prefix)) archiving = true;
    return openFile(path, flags, mode);
  });
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    // The archive is published, then the directory sync fails: the cleanup is retried later.
    if (archiving && fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error("sync"), { code: "EIO" });
    sync(fd);
  });
  const store = await open(dir);
  await expectPending(store);
  const first = archiveFiles(dir);
  expect(first).toHaveLength(1);
  await store.close();
  vi.restoreAllMocks();
  vi.spyOn(Date.prototype, "toISOString").mockReturnValue("2026-12-01T00:00:00.000Z");
  await expectRecovered(await open(dir));
  const both = archiveFiles(dir);
  expect(both).toHaveLength(2);
  expect(both).toEqual(expect.arrayContaining(first));
});

it("keeps the ordinary pre-migration backup requirement before v16", async () => {
  const dir = seedV15(() => {});
  fs.writeFileSync(join(dir, "backups"), "a file where the backup directory would go");
  await expect(open(dir)).rejects.toMatchObject({ code: "EEXIST" });
  const db = sqlite.openDb(join(dir, "server.db"), { readOnly: true });
  try {
    expect(db.prepare("SELECT value FROM meta WHERE key = 'schemaVersion'").get()).toEqual({ value: "15" });
  } finally { db.close(); }
});
