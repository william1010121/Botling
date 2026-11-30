// How core opens a SQLite file that it uses through the raw `node:sqlite` handle: note.db (note-db.ts), agy's
// conversation files (agy-usage-db.ts) and codex's log (agent/codex-retry-log.ts). One place for what they share:
// the pragmas run in the order given, and a connection that fails while it is being set up is closed before the error
// goes on (otherwise a half-opened WAL file stays locked until the garbage collector runs). The constructor itself is
// `openRaw` in server/store/sqlite.ts, the single entry to `node:sqlite`; this file adds nothing that reads or writes
// rows. No directory is created and no file mode is set: SQLite creates a missing file in an existing folder with the
// process umask, as every caller did before, and a read-only open of a missing file fails.
import { openRaw, type RawDatabase } from "../server/store/sqlite";

export type StoreDb = RawDatabase;

export interface StoreOpenOptions {
  /** Open read-only: the file must exist and nothing is written. */
  readOnly?: boolean;
  /** busy_timeout given while opening; omitted: 0 (node:sqlite's default). A caller that sets it with a pragma instead
   *  (note-db.ts, whose journal_mode switch ran before its busy_timeout) lists it in `pragmas`. */
  timeoutMs?: number;
  /** PRAGMA bodies (`journal_mode=WAL`), run one by one in this order right after opening. */
  pragmas?: readonly string[];
  /** Runs after the pragmas (create tables, ...). */
  setup?: (db: StoreDb) => void;
}

/** Opens `path`; when a pragma or `setup` throws, closes the connection and rethrows. */
export function openStore(path: string, options: StoreOpenOptions = {}): StoreDb {
  const db = openRaw(path, { readOnly: options.readOnly, timeoutMs: options.timeoutMs });
  try {
    for (const pragma of options.pragmas ?? []) db.exec(`PRAGMA ${pragma}`);
    options.setup?.(db);
  } catch (error) {
    closeStore(db);
    throw error;
  }
  return db;
}

/** Closes a connection; nothing to close (undefined) or already closed is fine. For `finally` blocks. */
export function closeStore(db: StoreDb | undefined): void {
  try { db?.close(); } catch { /* already closed */ }
}
