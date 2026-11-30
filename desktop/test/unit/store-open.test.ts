// The one way core opens a SQLite file it reads through the raw handle (core/store-open.ts, over `openRaw` of
// server/store/sqlite.ts): pragmas applied in order, read-only and busy_timeout passed on, a connection that fails while
// being set up is closed, and each caller (note.db, agy's conversation file, codex's log) gets the settings it had
// before the helper existed. Persistence boundary (CS-03): every case below fails when its guard is removed.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyTurnUsage, agyConversationFile, readAgyDatabase } from "../../src/core/agy-usage-db";
import { codexRetryAt } from "../../src/core/agent/codex-retry-log";
import { NoteDb } from "../../src/core/note-db";
import { closeStore, openStore, type StoreDb } from "../../src/core/store-open";
import { openRaw } from "../../src/server/store/sqlite";
import { tempDir } from "../helpers";

// Wraps the constructor so a case can read the options a caller opened its file with; behavior is unchanged.
vi.mock("../../src/server/store/sqlite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/server/store/sqlite")>();
  return { ...actual, openRaw: vi.fn(actual.openRaw) };
});

const pragma = (db: StoreDb | DatabaseSync, name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[0];
const dbFile = (name: string) => join(tempDir(name), "x.db");
const live: StoreDb[] = [];
const keep = (db: StoreDb) => { live.push(db); return db; };
afterEach(() => { vi.restoreAllMocks(); vi.mocked(openRaw).mockClear(); for (const db of live.splice(0)) closeStore(db); });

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
    expect(() => openStore(dbFile("open-missing"), { readOnly: true })).toThrow();
    // Read-write (the default) accepts the same write.
    const writable = keep(openStore(file));
    expect(() => writable.exec("INSERT INTO t VALUES (1)")).not.toThrow();
  });

  it("closes the connection and rethrows when a pragma fails", () => {
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    expect(() => openStore(dbFile("open-bad-pragma"), { pragmas: ["busy_timeout=5", "journal_mode="] })).toThrow(/syntax/i);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes the connection and rethrows when setup fails, after the pragmas ran", () => {
    let seen: StoreDb | undefined;
    const failure = new Error("schema refused");
    expect(() => openStore(dbFile("open-bad-setup"), {
      pragmas: ["busy_timeout=33"],
      setup: (db) => { seen = db; expect(pragma(db, "busy_timeout")).toBe(33); throw failure; },
    })).toThrow(failure);
    expect(seen?.isOpen).toBe(false);
  });

  it("runs setup on the open connection and returns it open", () => {
    const db = keep(openStore(dbFile("open-setup"), { setup: (opened) => opened.exec("CREATE TABLE t (x)") }));
    expect(db.isOpen).toBe(true);
    expect(db.prepare("SELECT count(*) AS n FROM t").get()).toMatchObject({ n: 0 });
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
