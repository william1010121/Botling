import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { migrate, MIGRATIONS, openServerStore, openWriterDb, type Db, type ServerStore } from "../../src/server/store";
import { openDb } from "../../src/server/store/sqlite";

vi.mock("node:fs", async (original) => ({ ...await original<typeof fs>() }));

const prefix = "server.db.unreferenced-tables-";
const dirs: string[] = [];
const stores: ServerStore[] = [];
const v15 = MIGRATIONS.filter((migration) => migration.version <= 15);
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

function legacyDb(seed: (db: Db) => void, version = 15): string {
  const dir = fs.mkdtempSync(join(tmpdir(), "botling-store-v16-"));
  dirs.push(dir);
  const db = openWriterDb(join(dir, "server.db"));
  try {
    migrate(db, v15.filter((migration) => migration.version <= version));
    db.exec("INSERT INTO rows VALUES ('srv:local', 'plugin:keep', 2, '{\"keep\":true}', 0)");
    seed(db);
  } finally {
    db.close();
  }
  return dir;
}

async function open(dir: string): Promise<ServerStore> {
  const store = await openServerStore(dir, { compaction: false, preMigrationFullCopyMaxBytes: 0 });
  stores.push(store);
  return store;
}

function archiveFiles(dir: string): string[] {
  return fs.readdirSync(dir).filter((name) => name.startsWith(prefix));
}

function tables(db: Db): string[] {
  return db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all().map((row) => String(row.name));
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
  const dir = legacyDb((db) => {
    for (const [table, values] of fixtures) db.exec(`INSERT INTO "${table}" VALUES ${values}`);
  });
  const beforeDb = openDb(join(dir, "server.db"), { readOnly: true });
  const before = snapshot(beforeDb);
  const keptTables = tables(beforeDb).filter((table) => !fixtures.has(table));
  beforeDb.close();
  const store = await open(dir);
  expect(store.migrated).toEqual([16]);
  const [file] = archiveFiles(dir);
  expect(archiveFiles(dir)).toEqual([expect.stringMatching(/^server\.db\.unreferenced-tables-\d{4}-\d\d-\d\dT.*\.db$/)]);
  const archive = openDb(join(dir, file), { readOnly: true });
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
  expect((await open(dir)).migrated).toEqual([]);
  expect(archiveFiles(dir)).toEqual([file]);
});

it("skips missing tables and archives only the populated ones", async () => {
  const dir = legacyDb((db) => db.exec("DROP TABLE peerlogs; INSERT INTO prefs (key, value) VALUES ('one', 'saved')"));
  const store = await open(dir);
  expect(store.migrated).toEqual([16]);
  const reader = store.openReader();
  try { expect(tables(reader).filter((table) => fixtures.has(table))).toEqual([]); } finally { reader.close(); }
  const archive = openDb(join(dir, archiveFiles(dir)[0]), { readOnly: true });
  try {
    expect(tables(archive)).toEqual(["prefs"]);
    expect(archive.prepare("SELECT value FROM prefs").get()).toEqual({ value: "saved" });
  } finally { archive.close(); }
});

it.each(["create", "file sync", "rename", "directory sync"] as const)(
  "keeps all tables and retries after an archive %s failure",
  async (failure) => {
    const dir = legacyDb((db) => db.exec("INSERT INTO prefs (key, value) VALUES ('one', 'saved')"));
    const openFile = fs.openSync;
    const sync = fs.fsyncSync;
    const rename = fs.renameSync;
    const writeError = new Error("simulated archive write failure");
    let archiving = false;
    vi.spyOn(process, "emitWarning").mockImplementation(() => {});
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
    const store = await open(dir);
    expect(store.migrated).toEqual([]);
    expect(store.meta("schemaVersion")).toBe("15");
    await store.submit((db) => {
      expect(tables(db).filter((table) => fixtures.has(table))).toEqual([...fixtures.keys()].sort());
      expect(db.prepare("SELECT value FROM prefs").get()).toEqual({ value: "saved" });
    });
    const previousArchives = archiveFiles(dir);
    expect(previousArchives).toHaveLength(failure === "directory sync" ? 1 : 0);
    expect(previousArchives.every((file) => file.endsWith(".db"))).toBe(true);
    await store.close();
    vi.restoreAllMocks();
    expect((await open(dir)).migrated).toEqual([16]);
    expect(archiveFiles(dir)).toHaveLength(previousArchives.length + 1);
    expect(archiveFiles(dir)).toEqual(expect.arrayContaining(previousArchives));
  },
);

it("starts at v15 when the general pre-migration backup cannot be written, then retries", async () => {
  const dir = legacyDb((db) => db.exec("INSERT INTO prefs (key, value) VALUES ('one', 'saved')"));
  const blocker = join(dir, "backups");
  fs.writeFileSync(blocker, "a file where the backup directory would go");
  const store = await open(dir);
  expect(store.migrated).toEqual([]);
  expect(store.meta("schemaVersion")).toBe("15");
  await store.submit((db) => expect(db.prepare("SELECT value FROM prefs").get()).toEqual({ value: "saved" }));
  expect(archiveFiles(dir)).toEqual([]);
  await store.close();
  fs.unlinkSync(blocker);
  expect((await open(dir)).migrated).toEqual([16]);
  expect(archiveFiles(dir)).toHaveLength(1);
});

it("still requires the general pre-migration backup before a required migration", async () => {
  const dir = legacyDb(() => {}, 14);
  fs.writeFileSync(join(dir, "backups"), "a file where the backup directory would go");
  await expect(open(dir)).rejects.toMatchObject({ code: "EEXIST" });
  const db = openDb(join(dir, "server.db"), { readOnly: true });
  try {
    expect(db.prepare("SELECT value FROM meta WHERE key = 'schemaVersion'").get()).toEqual({ value: "14" });
  } finally { db.close(); }
});
