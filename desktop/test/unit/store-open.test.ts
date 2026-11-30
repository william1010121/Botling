// The one way core opens a SQLite file it reads through the raw handle (core/store-open.ts, over `openRaw` of
// server/store/sqlite.ts): pragmas applied in order, read-only and busy_timeout passed on, a connection that fails while
// being set up is closed, and each caller (note.db, agy's conversation file, codex's log) gets the settings it had
// before the helper existed. Persistence boundary (CS-03): every case below fails when its guard is removed.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyTurnUsage, agyConversationFile, readAgyDatabase } from "../../src/core/agy-usage-db";
import { codexRetryAt } from "../../src/core/agent/codex-retry-log";
import { NoteDb } from "../../src/core/note-db";
import { closeStore, openStore, type StoreDb } from "../../src/core/store-open";
import { openDb, openRaw } from "../../src/server/store/sqlite";
import { tempDir } from "../helpers";

// Wraps the constructor so a case can read the options a caller opened its file with and whether every connection a
// caller opened was closed; behavior is unchanged. (`openDb` inside the real module calls the real `openRaw`.)
const hoisted = vi.hoisted(() => ({ opened: [] as { isOpen: boolean; close(): void }[] }));
vi.mock("../../src/server/store/sqlite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/server/store/sqlite")>();
  return {
    ...actual,
    openRaw: vi.fn((...args: Parameters<typeof actual.openRaw>) => { const db = actual.openRaw(...args); hoisted.opened.push(db); return db; }),
  };
});

const pragma = (db: StoreDb | DatabaseSync, name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[0];
const dbFile = (name: string) => join(tempDir(name), "x.db");
const live: StoreDb[] = [];
const keep = (db: StoreDb) => { live.push(db); return db; };
/** Every connection opened through `openRaw` since the last reset is closed (and at least one was opened). */
const allClosed = () => hoisted.opened.length > 0 && hoisted.opened.every((db) => !db.isOpen);
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(openRaw).mockClear();
  for (const db of live.splice(0)) closeStore(db);
  for (const db of hoisted.opened.splice(0)) { try { db.close(); } catch { /* closed */ } }
});

describe("openStore", () => {
  it("applies the pragmas it is given, in order", () => {
    const db = keep(openStore(dbFile("open-pragmas"), { pragmas: ["journal_mode=WAL", "synchronous=NORMAL", "busy_timeout=2000"] }));
    expect(pragma(db, "journal_mode")).toBe("wal");
    expect(pragma(db, "synchronous")).toBe(1);
    expect(pragma(db, "busy_timeout")).toBe(2000);
    // Order: the later pragma wins when two set the same one.
    const second = keep(openStore(dbFile("open-order"), { pragmas: ["busy_timeout=10", "busy_timeout=20"] }));
    expect(pragma(second, "busy_timeout")).toBe(20);
  });

  it("passes timeoutMs on as the busy timeout, and keeps node:sqlite's 0 when none is given", () => {
    expect(pragma(keep(openStore(dbFile("open-timeout"), { timeoutMs: 750 })), "busy_timeout")).toBe(750);
    expect(pragma(keep(openStore(dbFile("open-timeout-0"), { timeoutMs: 0 })), "busy_timeout")).toBe(0);
    expect(pragma(keep(openStore(dbFile("open-timeout-none"))), "busy_timeout")).toBe(0);
  });

  it("opens read-only: writes are refused and a missing file is not created", () => {
    const file = dbFile("open-readonly");
    const made = new DatabaseSync(file);
    made.exec("CREATE TABLE t (x)");
    made.close();
    const db = keep(openStore(file, { readOnly: true }));
    expect(() => db.exec("INSERT INTO t VALUES (1)")).toThrow(/readonly/i);
    const missing = dbFile("open-missing");
    expect(() => openStore(missing, { readOnly: true })).toThrow();
    expect(existsSync(missing)).toBe(false);
    // Read-write (the default) accepts the same write.
    const writable = keep(openStore(file));
    expect(() => writable.exec("INSERT INTO t VALUES (1)")).not.toThrow();
  });

  it("closes the connection and rethrows when a pragma fails", () => {
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    expect(() => openStore(dbFile("open-bad-pragma"), { pragmas: ["busy_timeout=5", "journal_mode="] })).toThrow();
    expect(close).toHaveBeenCalledTimes(1);
    // The error is SQLite's own, passed on unchanged.
    let caught: unknown, direct: unknown;
    try { openStore(dbFile("open-bad-pragma-2"), { pragmas: ["journal_mode="] }); } catch (error) { caught = error; }
    try { new DatabaseSync(":memory:").exec("PRAGMA journal_mode="); } catch (error) { direct = error; }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe((direct as Error).message);
  });

  it("closes the connection and rethrows when setup fails, after the pragmas ran", () => {
    let seen: StoreDb | undefined;
    const failure = new Error("schema refused");
    let caught: unknown;
    try {
      openStore(dbFile("open-bad-setup"), {
        pragmas: ["busy_timeout=33"],
        setup: (db) => { seen = db; expect(pragma(db, "busy_timeout")).toBe(33); throw failure; },
      });
    } catch (error) { caught = error; }
    // The very same error object, not a copy or a wrapper (toThrow(failure) compares the message only).
    expect(caught).toBe(failure);
    expect(seen?.isOpen).toBe(false);
  });

  it("runs setup on the open connection and returns it open", () => {
    const db = keep(openStore(dbFile("open-setup"), { setup: (opened) => opened.exec("CREATE TABLE t (x)") }));
    expect(db.isOpen).toBe(true);
    expect(db.prepare("SELECT count(*) AS n FROM t").get()).toMatchObject({ n: 0 });
  });
});

describe("openDb (server store's own opener, over openRaw)", () => {
  const made = (name: string) => {
    const file = dbFile(name);
    const raw = new DatabaseSync(file);
    raw.exec("CREATE TABLE t (x)");
    raw.close();
    return file;
  };

  it("waits 5000 ms for a lock unless told otherwise, and 0 when asked for 0", () => {
    const file = made("opendb-timeout");
    const waits = openDb(file);
    const none = openDb(file, { timeoutMs: 0 });
    const other = openDb(file, { timeoutMs: 123 });
    try {
      expect(waits.pragma("busy_timeout")).toBe(5000);
      expect(none.pragma("busy_timeout")).toBe(0);
      expect(other.pragma("busy_timeout")).toBe(123);
    } finally { waits.close(); none.close(); other.close(); }
  });

  it("opens read-only only when asked: an INSERT is refused there and accepted otherwise", () => {
    const file = made("opendb-readonly");
    const reader = openDb(file, { readOnly: true });
    const writer = openDb(file);
    try {
      expect(() => reader.exec("INSERT INTO t VALUES (1)")).toThrow(/readonly/i);
      expect(() => writer.exec("INSERT INTO t VALUES (1)")).not.toThrow();
    } finally { reader.close(); writer.close(); }
  });
});

describe("closeStore", () => {
  it("closes once, and is quiet for an undefined or an already closed connection", () => {
    const db = openStore(dbFile("close"));
    expect(() => closeStore(db)).not.toThrow();
    expect(db.isOpen).toBe(false);
    expect(() => closeStore(db)).not.toThrow();
    expect(() => closeStore(undefined)).not.toThrow();
  });
});

describe("callers keep the settings they had", () => {
  it("note.db: read-write, WAL, synchronous NORMAL, busy_timeout 2000, foreign keys on, its tables made", () => {
    const file = join(tempDir("open-note"), ".bot", "note.md");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "hello\n");
    const note = new NoteDb(file, "B1");
    try {
      const db = note.open();
      expect(vi.mocked(openRaw)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(openRaw).mock.calls[0]?.[1]?.readOnly).toBeFalsy();
      expect(pragma(db, "journal_mode")).toBe("wal");
      expect(pragma(db, "synchronous")).toBe(1);
      expect(pragma(db, "busy_timeout")).toBe(2000);
      expect(pragma(db, "foreign_keys")).toBe(1);
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((row) => row.name);
      expect(tables).toEqual(expect.arrayContaining(["notes", "blocks", "routes", "ops"]));
    } finally { note.close(); }
  });

  it("codex's log: opened read-only with no busy wait, so codex's own writes are never held up", async () => {
    const file = dbFile("open-codex");
    const made = new DatabaseSync(file);
    made.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, target TEXT, feedback_log_body TEXT, thread_id TEXT)");
    made.exec("INSERT INTO logs (ts, ts_nanos, target, feedback_log_body, thread_id) VALUES (1, 0, 'codex_core::responses_retry', 'retrying sampling request (1/5 in 2s)...', '0a')");
    made.close();
    expect(await codexRetryAt({ file, thread: "0a", attempt: 1, since: 0 })).toBe(1000 + 2000);
    expect(vi.mocked(openRaw)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(openRaw)).toHaveBeenCalledWith(file, { readOnly: true, timeoutMs: 0 });
  });

  it("agy's conversation file: read-only with a 100 ms busy wait, for the full read and for the turn mark", () => {
    const home = tempDir("open-agy");
    const file = agyConversationFile(home, "s1")!;
    mkdirSync(dirname(file), { recursive: true });
    const made = new DatabaseSync(file);
    made.exec("CREATE TABLE other (x)");
    made.close();
    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    expect(readAgyDatabase(file, "s1")).toBeNull();
    expect(vi.mocked(openRaw)).toHaveBeenLastCalledWith(file, { readOnly: true, timeoutMs: undefined });
    expect(exec).toHaveBeenCalledWith("PRAGMA busy_timeout = 100");
    exec.mockClear();
    const usage = new AgyTurnUsage(home, () => "s1");
    usage.mark();
    expect(vi.mocked(openRaw)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(openRaw)).toHaveBeenLastCalledWith(file, { readOnly: true, timeoutMs: undefined });
    expect(exec).toHaveBeenCalledWith("PRAGMA busy_timeout = 100");
    expect(usage.take()).toEqual([]);
  });
});

describe("callers close what they open", () => {
  const notDatabase = (file: string) => writeFileSync(file, "x".repeat(300));

  it("agy readRows closes its connection (a good file and a file that is not a database)", () => {
    const home = tempDir("close-agy");
    const file = agyConversationFile(home, "s1")!;
    mkdirSync(dirname(file), { recursive: true });
    const made = new DatabaseSync(file);
    made.exec("CREATE TABLE other (x)");
    made.close();
    expect(readAgyDatabase(file, "s1")).toBeNull();
    expect(allClosed()).toBe(true);
    hoisted.opened.splice(0);
    notDatabase(file);
    expect(readAgyDatabase(file, "s1")).toBeNull();
    expect(allClosed()).toBe(true);
  });

  it("agy's turn mark closes its connection (a good file and a file that is not a database)", () => {
    const home = tempDir("close-agy-mark");
    const file = agyConversationFile(home, "s1")!;
    mkdirSync(dirname(file), { recursive: true });
    const made = new DatabaseSync(file);
    made.exec("CREATE TABLE gen_metadata (x)");
    made.close();
    new AgyTurnUsage(home, () => "s1").mark();
    expect(allClosed()).toBe(true);
    hoisted.opened.splice(0);
    notDatabase(file);
    new AgyTurnUsage(home, () => "s1").mark();
    expect(allClosed()).toBe(true);
  });

  it("codex's retry log closes its connection (a good file with no row, and a file that is not a database)", async () => {
    const dir = tempDir("close-codex");
    const file = join(dir, "logs.db");
    const made = new DatabaseSync(file);
    made.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, target TEXT, feedback_log_body TEXT, thread_id TEXT)");
    made.close();
    expect(await codexRetryAt({ file, thread: "0a", attempt: 1, since: 0 })).toBeNull();
    expect(allClosed()).toBe(true);
    hoisted.opened.splice(0);
    const bad = join(dir, "bad.db");
    notDatabase(bad);
    expect(await codexRetryAt({ file: bad, thread: "0a", attempt: 1, since: 0 })).toBeNull();
    expect(allClosed()).toBe(true);
  });
});

describe("note.db pragma order", () => {
  it("runs WAL, synchronous, busy_timeout in that order (WAL switches with no wait set yet, as before), then makes the tables", () => {
    const file = join(tempDir("order-note"), ".bot", "note.md");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "hello\n");
    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    const note = new NoteDb(file, "B1");
    try {
      note.open();
      const calls = exec.mock.calls.map((call) => String(call[0]).replace(/\s+/g, " ").trim());
      const pragmas = calls.filter((call) => /^PRAGMA/i.test(call)).slice(0, 3).map((call) => call.replace(/\s/g, "").toLowerCase());
      expect(pragmas).toEqual(["pragmajournal_mode=wal", "pragmasynchronous=normal", "pragmabusy_timeout=2000"]);
      const lastPragma = calls.findLastIndex((call) => /^PRAGMA busy_timeout/i.test(call));
      const firstTable = calls.findIndex((call) => /CREATE TABLE/i.test(call));
      expect(firstTable).toBeGreaterThan(lastPragma);
    } finally { note.close(); }
  });
});
