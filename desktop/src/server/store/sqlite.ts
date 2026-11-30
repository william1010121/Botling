// The one module that opens SQLite files through `node:sqlite` for Botling's server and core. `node:sqlite` is still
// marked experimental and its API may change with an Electron upgrade, so the constructor is called in one place:
// `openRaw` below. It serves `openDb` (the small `Db` interface that everything in `src/server/` talks to) and
// `src/core/store-open.ts` (note.db, agy's conversation files and codex's log, which need the raw handle: iterate(),
// their own pragmas). The only other importer is `src/main/chromium-cookies.ts`, which reads a copied browser cookie
// file; an upgrade touches these files and their tests (test/unit/server-store-sqlite.test.ts, test/unit/store-open.test.ts).
//
// Synchronous on purpose: a transaction runs inside one turn of the event loop, so no other code of this process can
// interleave with it. Only `backupDb` is asynchronous (SQLite's online backup runs off the main thread).
import { backup as sqliteBackup, DatabaseSync, type StatementSync } from "node:sqlite";

export type SqlValue = null | number | bigint | string | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

export interface Statement {
  run(...params: SqlValue[]): { changes: number; lastInsertRowid: number };
  get(...params: SqlValue[]): SqlRow | undefined;
  all(...params: SqlValue[]): SqlRow[];
}

export interface Db {
  readonly path: string;
  readonly isOpen: boolean;
  readonly inTransaction: boolean;
  exec(sql: string): void;
  /** Prepared statements are cached per SQL text for the life of the connection. */
  prepare(sql: string): Statement;
  /** The first column of the first row of `PRAGMA <body>`, or undefined. */
  pragma(body: string): SqlValue | undefined;
  /** A scalar SQL function of this connection only (D75's durability marks call one from TEMP triggers). */
  defineFunction(name: string, fn: (...args: SqlValue[]) => SqlValue): void;
  close(): void;
}

export interface OpenOptions {
  readOnly?: boolean;
  /** Milliseconds SQLite waits for a lock held by another connection (busy_timeout). */
  timeoutMs?: number;
}

const handles = new WeakMap<Db, DatabaseSync>();

class Connection implements Db {
  private readonly cache = new Map<string, Statement>();
  constructor(readonly path: string, private readonly raw: DatabaseSync) {}

  get isOpen(): boolean { return this.raw.isOpen; }
  get inTransaction(): boolean { return this.raw.isTransaction; }

  exec(sql: string): void { this.raw.exec(sql); }

  prepare(sql: string): Statement {
    let statement = this.cache.get(sql);
    if (!statement) {
      statement = wrapStatement(this.raw.prepare(sql));
      this.cache.set(sql, statement);
    }
    return statement;
  }

  pragma(body: string): SqlValue | undefined {
    const row = this.raw.prepare(`PRAGMA ${body}`).get() as SqlRow | undefined;
    return row ? Object.values(row)[0] : undefined;
  }

  defineFunction(name: string, fn: (...args: SqlValue[]) => SqlValue): void {
    this.raw.function(name, { deterministic: false, directOnly: false }, fn as (...args: unknown[]) => SqlValue);
  }

  close(): void {
    this.cache.clear();
    if (this.raw.isOpen) this.raw.close();
  }
}

function wrapStatement(statement: StatementSync): Statement {
  return {
    run: (...params) => {
      const result = statement.run(...params);
      return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
    },
    get: (...params) => statement.get(...params) as SqlRow | undefined,
    all: (...params) => statement.all(...params) as SqlRow[],
  };
}

/** A raw `node:sqlite` connection, for modules that need `iterate()` or their own pragmas (see `core/store-open.ts`). */
export type RawDatabase = DatabaseSync;

export interface RawOpenOptions {
  readOnly?: boolean;
  /** Milliseconds SQLite waits for a lock (busy_timeout); omitted: node:sqlite's default, 0. */
  timeoutMs?: number;
}

/** The only `new DatabaseSync(file)` of the server and core. */
export function openRaw(path: string, options: RawOpenOptions = {}): RawDatabase {
  return new DatabaseSync(path, {
    readOnly: options.readOnly ?? false,
    // Only passed when given, so a caller that sets none keeps node:sqlite's own default.
    ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
    // Foreign keys are set by the caller's PRAGMA list; leave SQLite's default here so read connections match it.
    enableForeignKeyConstraints: true,
  });
}

export function openDb(path: string, options: OpenOptions = {}): Db {
  const raw = openRaw(path, { readOnly: options.readOnly, timeoutMs: options.timeoutMs ?? 5000 });
  const db = new Connection(path, raw);
  handles.set(db, raw);
  return db;
}

/**
 * The most pages one backup step may copy: more than any database has, so a step with it copies every page. node:sqlite
 * takes a 32-bit `rate`, and Electron's Node (24.22) refuses SQLite's own "all pages" value -1 that plain Node takes.
 */
const ALL_PAGES = 2 ** 31 - 1;

/**
 * SQLite's online backup of `source` into the file `dest` (overwritten). `pagesPerStep` < 0 copies every page in one
 * step, which holds one read snapshot for the whole copy: with the source being a read connection on a WAL database,
 * the result is exactly the state of one committed moment, and writes on other connections cannot restart it.
 * Works under plain Node and under Electron as Node (M1 demo bug 2).
 */
export async function backupDb(source: Db, dest: string, pagesPerStep = -1): Promise<number> {
  const raw = handles.get(source);
  if (!raw) throw new Error("backupDb: not a connection opened by openDb");
  return sqliteBackup(raw, dest, { rate: pagesPerStep < 0 || pagesPerStep > ALL_PAGES ? ALL_PAGES : Math.max(1, Math.floor(pagesPerStep)) });
}

/** The SQLite library version inside the running Node (for evidence and the Electron-upgrade test). */
export function sqliteVersion(): string {
  const db = new DatabaseSync(":memory:");
  try {
    return String((db.prepare("SELECT sqlite_version() AS v").get() as SqlRow).v);
  } finally {
    db.close();
  }
}
