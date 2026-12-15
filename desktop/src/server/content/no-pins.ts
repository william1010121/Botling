// The one-time move off kept copies (user decision 2026-12-15, protocol v1 §9A.3 as rewritten that day). Before it,
// Botling kept the version of every file a chat line named: an APFS clone or a copy in `<data>/content/pins/<hex>`
// (rows `pin: clone | copy`), a hash-named `pin: path` row elsewhere, and the 2.x core's per-line copies in
// `<data>/projects/<bot>/line-media/`. Now a line links to the original file. At every start (ContentService.recover):
//
// 1. Rows. Every content row that is not yet the row of its source (`isSourceRow`) is replaced, in one command:
//    - each `content_names` row naming it moves to the row of the file it names (`sourceContentId` of its real path, or
//      of the path itself when the file is gone: the line then answers "File deleted"); the entries that referenced the
//      old row (`content_refs`) reference the new rows of the same stream; the old row and its aliases go;
//    - a row no line names (nothing tells which file it was) stays, as `gone` with no path, so its entries answer
//      "deleted" rather than "not part of that message".
//    The command is flushed before it settles (D75: `CommandContext.durable`): a power loss never brings back a row
//    that names a file deleted below.
// 2. Files, only after that commit and only when no row names a pin any more (read again after the commit): every
//    `<hex>` / `<hex>.partial` entry of `<data>/content/pins`, and every `<data>/projects/<bot id>/line-media` folder.
//    Each folder must be a real folder at its own place (no link on the way: its real path is the expected one); a link
//    inside is removed as a link, never followed. Nothing else is touched.
//
// Safe to run again: a converted store converts nothing, and files a crash left between 1 and 2 go at the next start.
import { realpathSync, statSync } from "node:fs";
import { lstat, readdir, rm, rmdir } from "node:fs/promises";
import { join, normalize } from "node:path";
import type { Command, Db } from "../store";
import { sourceContentId } from "./source";

/** A pin file's name: 128 random bits in hex (pin.ts before 2026-12-15), or one being written. */
export const PIN_NAME = /^[0-9a-f]{32}(\.partial)?$/;
/** A bot's folder name under `<data>/projects` (L-006). */
const BOT_FOLDER = /^[A-Za-z0-9_-]{1,64}$/;

export function pinsDir(dataDir: string): string {
  return join(dataDir, "content", "pins");
}

export function lineMediaDir(dataDir: string, botId: string): string {
  return join(dataDir, "projects", botId, "line-media");
}

/** Whether a content row already references its source (or is a `gone` row with none). */
export function isSourceRow(row: { id: string; pin: string; path: string; state: string }): boolean {
  if (row.pin !== "path") return false;
  if (row.state === "gone") return row.path === "";
  return row.state === "ready" && row.id === sourceContentId(row.path);
}

/** The source a line's path names now: its real path (as `noteLine` takes it), or the path itself when it is gone. */
export function sourceOf(path: string): string {
  try { return realpathSync(path); } catch { return normalize(path); }
}

export interface NoPinsHost {
  store: { submit<T>(command: Command<T>): Promise<T> };
  /** A reader of committed rows. */
  db: () => Db;
  dataDir: string;
  audit: (text: string) => void;
  /** Tests: how a file or folder is removed (default `fs.rm`). */
  remove?: (path: string, options: { recursive: boolean }) => Promise<void>;
  /** Whether the server is stopping: the removal stops between two items (the rest goes at the next start). */
  stopped?: () => boolean;
}

export interface Converted { converted: number; gone: number }
export interface Freed {
  /** Pins kept because a row still named one after the commit (nothing removed then). */
  keptPins: number;
  pinFiles: number;
  pinBytes: number;
  lineMediaFolders: number;
  lineMediaFiles: number;
  lineMediaBytes: number;
}

interface Row { id: string; pin: string; path: string; state: string; size: number; type: string; createdAt: number }

const rowOf = (row: Record<string, unknown>): Row => ({
  id: String(row.id), pin: String(row.pin), path: row.path == null ? "" : String(row.path), state: String(row.state),
  size: Number(row.size ?? 0), type: String(row.type ?? "application/octet-stream"), createdAt: Number(row.createdAt ?? 0),
});

/** Step 1: one flushed command that makes every row the row of its source. */
export async function convertRows(host: NoPinsHost): Promise<Converted> {
  // The real path of each path a line names, looked up before the command (a writer command does no file I/O).
  const db = host.db();
  const old = db.prepare("SELECT id, pin, path, state, size, type, createdAt FROM content").all().map(rowOf).filter((row) => !isSourceRow(row));
  if (!old.length) return { converted: 0, gone: 0 };
  const names = db.prepare("SELECT path FROM content_names WHERE id = ?");
  const sources = new Map<string, string>();
  for (const row of old) for (const name of names.all(row.id)) {
    const path = String(name.path);
    if (!sources.has(path)) sources.set(path, sourceOf(path));
  }
  const sizes = new Map<string, number>();
  for (const source of new Set(sources.values())) {
    try { const stat = statSync(source); if (stat.isFile()) sizes.set(source, stat.size); } catch { /* gone */ }
  }
  return host.store.submit((tx, context) => {
    const read = tx.prepare("SELECT id, pin, path, state, size, type, createdAt FROM content WHERE id = ?");
    const namesOf = tx.prepare("SELECT stream, seq, line, path FROM content_names WHERE id = ?");
    const refsOf = tx.prepare("SELECT stream, seq FROM content_refs WHERE id = ?");
    const insertRow = tx.prepare("INSERT INTO content (id, size, type, pin, path, statSig, chunkHashes, state, createdAt) VALUES (?, ?, ?, 'path', ?, NULL, NULL, 'ready', ?) ON CONFLICT (id) DO NOTHING");
    const moveName = tx.prepare("UPDATE content_names SET id = ?, sig = NULL WHERE stream = ? AND line = ? AND path = ? AND id = ?");
    const insertRef = tx.prepare("INSERT OR IGNORE INTO content_refs (id, stream, seq) VALUES (?, ?, ?)");
    let converted = 0;
    let gone = 0;
    for (const planned of old) {
      // Read again inside the command (CS-02): a row that changed since the lookup is left for the next start.
      const found = read.get(planned.id);
      if (!found) continue;
      const row = rowOf(found);
      // Kept as the CS-02 recheck, though no other writer touches an old-format row (nothing makes one since 2026-12-15
      // and this runs once at start), so no test can change one in between: mutant n7 is equivalent.
      if (isSourceRow(row) || row.pin !== planned.pin || row.path !== planned.path) continue;
      const named = namesOf.all(row.id);
      if (!named.length) {
        // Nothing says which file it was: its entries answer "deleted".
        tx.prepare("UPDATE content SET pin = 'path', path = '', statSig = NULL, chunkHashes = NULL, state = 'gone' WHERE id = ?").run(row.id);
        tx.prepare("DELETE FROM content_aliases WHERE id = ? OR pending = ?").run(row.id, row.id);
        gone += 1;
        continue;
      }
      const byStream = new Map<string, Set<string>>();
      const byEntry = new Map<string, Set<string>>();
      const add = (map: Map<string, Set<string>>, key: string, id: string) => {
        const ids = map.get(key) ?? new Set<string>();
        ids.add(id);
        map.set(key, ids);
      };
      for (const name of named) {
        const path = String(name.path);
        const source = sources.get(path) ?? normalize(path);
        const id = sourceContentId(source);
        insertRow.run(id, sizes.get(source) ?? row.size, row.type, source, row.createdAt);
        moveName.run(id, String(name.stream), String(name.line), path, row.id);
        add(byStream, String(name.stream), id);
        add(byEntry, `${String(name.stream)}\n${Number(name.seq)}`, id);
      }
      // Each entry that referenced the old row references the new rows: those of the files it names itself (the line
      // entry a name was recorded at), else (an earlier entry of the line, a content.ready) those its stream's lines
      // name. Only one old row shared by files with the same bytes has more than one; never a row of another stream.
      for (const ref of refsOf.all(row.id)) {
        const stream = String(ref.stream);
        const seq = Number(ref.seq);
        for (const id of byEntry.get(`${stream}\n${seq}`) ?? byStream.get(stream) ?? []) insertRef.run(id, stream, seq);
      }
      tx.prepare("DELETE FROM content_refs WHERE id = ?").run(row.id);
      tx.prepare("DELETE FROM content_aliases WHERE id = ? OR pending = ?").run(row.id, row.id);
      tx.prepare("DELETE FROM content WHERE id = ?").run(row.id);
      converted += 1;
    }
    // D75: the files these rows named are deleted after this command; it must be on disk first.
    if (converted || gone) context.durable?.();
    return { converted, gone };
  });
}

/** How many rows still name a pin (a clone or copy, or any path in the pins folder). */
export function rowsNamingPins(db: Db, dataDir: string): number {
  const prefixes = [`${pinsDir(dataDir)}/`];
  try { prefixes.push(`${join(realpathSync.native(dataDir), "content", "pins")}/`); } catch { /* no data folder */ }
  let count = Number(db.prepare("SELECT count(*) AS n FROM content WHERE pin != 'path'").get()?.n ?? 0);
  const inside = db.prepare("SELECT count(*) AS n FROM content WHERE pin = 'path' AND substr(path, 1, ?) = ?");
  for (const prefix of new Set(prefixes)) count += Number(inside.get(prefix.length, prefix)?.n ?? 0);
  return count;
}

/** A real folder at exactly `expected` (its real path): no link on the way, not a link itself. */
async function ownFolder(path: string, expected: string): Promise<boolean> {
  try {
    const stat = await lstat(path);
    return stat.isDirectory() && !stat.isSymbolicLink() && realpathSync.native(path) === expected;
  } catch {
    return false;
  }
}

/** The files under `dir` and their bytes, never following a link. */
async function treeSize(dir: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return { files, bytes }; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const inner = await treeSize(path);
      files += inner.files;
      bytes += inner.bytes;
      continue;
    }
    files += 1;
    if (entry.isFile()) { try { bytes += (await lstat(path)).size; } catch { /* gone meanwhile */ } }
  }
  return { files, bytes };
}

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(2)} GB`;

/** Step 2: the pin files and the 2.x line-media folders, once no row names a pin. Never throws. */
export async function removeCopies(host: NoPinsHost): Promise<Freed> {
  const remove = host.remove ?? ((path, options) => rm(path, { force: true, recursive: options.recursive }));
  const freed: Freed = { keptPins: 0, pinFiles: 0, pinBytes: 0, lineMediaFolders: 0, lineMediaFiles: 0, lineMediaBytes: 0 };
  let realData: string;
  try { realData = realpathSync.native(host.dataDir); } catch { return freed; }
  // Read again after the commit: a row that still names a pin keeps every pin file.
  freed.keptPins = rowsNamingPins(host.db(), host.dataDir);
  const pins = pinsDir(host.dataDir);
  if (freed.keptPins) {
    host.audit(`no-pins: ${freed.keptPins} content rows still name a pin; no pin file removed`);
  } else if (await ownFolder(pins, join(realData, "content", "pins"))) {
    for (const name of await readdir(pins).catch(() => [] as string[])) {
      if (host.stopped?.()) break;
      if (!PIN_NAME.test(name)) continue;
      const file = join(pins, name);
      try {
        const stat = await lstat(file);
        if (stat.isDirectory()) continue;
        await remove(file, { recursive: false });
        freed.pinFiles += 1;
        if (stat.isFile()) freed.pinBytes += stat.size;
      } catch (error) {
        host.audit(`no-pins: ${name} not removed (${String((error as NodeJS.ErrnoException)?.code ?? error)}); tried again at the next start`);
      }
    }
    await rmdir(pins).catch(() => undefined);
  }
  const projects = join(host.dataDir, "projects");
  for (const bot of await readdir(projects).catch(() => [] as string[])) {
    if (host.stopped?.()) break;
    if (!BOT_FOLDER.test(bot)) continue;
    const folder = lineMediaDir(host.dataDir, bot);
    if (!(await ownFolder(folder, join(realData, "projects", bot, "line-media")))) continue;
    const size = await treeSize(folder);
    try {
      await remove(folder, { recursive: true });
      freed.lineMediaFolders += 1;
      freed.lineMediaFiles += size.files;
      freed.lineMediaBytes += size.bytes;
    } catch (error) {
      host.audit(`no-pins: line-media of ${bot} not removed (${String((error as NodeJS.ErrnoException)?.code ?? error)}); tried again at the next start`);
    }
  }
  if (freed.pinFiles || freed.lineMediaFolders) {
    host.audit(`no-pins: removed ${freed.pinFiles} pin files (${gb(freed.pinBytes)}) and ${freed.lineMediaFolders} line-media folders (${freed.lineMediaFiles} files, ${gb(freed.lineMediaBytes)}); sizes are logical, an APFS clone frees only the blocks its source no longer shares`);
  }
  return freed;
}
