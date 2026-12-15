// The content path's local part on the owner (protocol v1 §9A.2–§9A.4, §9A.7). User decision 2026-12-15: Botling keeps
// no copy of a file posted in chat. A line links to the original file: it shows the file as it is now, and "File
// deleted" once it is gone (source.ts; the move off the kept copies is no-pins.ts).
//
// When a chat line finishes, the files it names are indexed:
//   1. `noteLine(tx, botId, line, entry)` (synchronous, inside the writer command that appended the line's entry: the
//      event tap's `lineStored` hook, see `contentLineHook`): per named file of an indexed kind that is a regular file
//      and not on the protected list, the row of its source (`sourceContentId` of its real path, `pin: path`, state
//      `ready`; one row per source, shared by every line that names it), `content_refs (id, stream, seq)` for the entry
//      and `content_names` (which file of the line it is). Same transaction as the entry: neither exists without the
//      other.
//   2. `afterCommit(noted)`: one command appends `content.ready{botId, lineId, url, ref}` for each file the line names
//      for the first time (with its own `content_refs` row).
// `content.find` / `content.open` (local socket) are answered by `handle`. `recover` runs once at start.
//
// `content.open` checks the source at every open, after the proof of reference: still a regular file, still not on the
// protected list (its real path now), and answers its stat signature now. Electron main opens that path without
// following a link and serves the opened file only when it has that signature (serve-file.ts). A source that is gone
// answers `content.gone{deleted}`.
import { realpathSync, statSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { type ContentRef, type ContentVariant, type Entry, type MessageOf, type StreamId } from "../../protocol";
import { appendEntries, inRead, readStream } from "../log";
import type { Command, Db, SqlRow } from "../store";
import { contentTypeOf, isProtectedPath, namedFiles, pathOfFileRef, type LineLike, type NamedFile } from "./files";
import { convertRows, pinsDir, removeCopies, type Converted, type Freed, type NoPinsHost } from "./no-pins";
import { sourceContentId, type StatSig } from "./source";

/** What the service needs of the store (`ServerStore` has it). */
export interface ContentStore {
  submit<T>(command: Command<T>): Promise<T>;
  openReader(): Db;
}

export interface ContentServiceOptions {
  store: ContentStore;
  dataDir: string;
  /** This server's id (`meta.serverId`): the `owner` of every reference it makes. */
  serverId: string;
  /** Called after a content command committed entries (step 9: `LogHub.committed`). */
  onCommitted?: (streams: StreamId[]) => void;
  audit?: (text: string) => void;
  now?: () => number;
  /** Tests: how `recover` removes a kept copy (no-pins.ts; default `fs.rm`). */
  remove?: NoPinsHost["remove"];
}

export interface NotedFile {
  /** The content id of the file's source. */
  id: string;
  named: NamedFile;
}

/** What `noteLine` recorded: `afterCommit` announces the files the line names for the first time. */
export interface NotedLine {
  botId: string;
  stream: StreamId;
  lineId: string;
  files: NotedFile[];
  /** Named files that are not readable regular files (missing, a folder): the line shows them through the 2.x path. */
  skipped: Array<{ path: string; reason: string }>;
}

/**
 * What `recover` did at start: the rows it moved to their sources, and the promise of the kept copies it removes after
 * (null when the rows' command failed: then nothing is removed).
 */
export interface Recovered extends Converted {
  removing: Promise<Freed | null>;
}

export type ContentRequest = MessageOf<"content.find"> | MessageOf<"content.open">;
export type ContentAnswer = MessageOf<"content.found"> | MessageOf<"content.file"> | MessageOf<"content.gone">;

/** A chat line that is finished, from a contract event: `message.added/updated` of a line that is not streaming. */
export function finishedLine(event: { type: string; botId?: string; message?: unknown }): { botId: string; line: LineLike } | null {
  if ((event.type !== "message.added" && event.type !== "message.updated") || typeof event.botId !== "string") return null;
  const message = event.message as { id?: unknown; state?: unknown; text?: unknown; attachments?: unknown } | undefined;
  if (!message || typeof message.id !== "string" || message.state === "streaming") return null;
  return {
    botId: event.botId,
    line: {
      id: message.id,
      text: typeof message.text === "string" ? message.text : "",
      attachments: Array.isArray(message.attachments) ? (message.attachments as Array<{ url: string; name?: string }>) : [],
    },
  };
}

interface ContentRow {
  id: string;
  size: number;
  type: string;
  path: string;
  state: ContentRef["state"];
}

function toRow(row: SqlRow): ContentRow {
  return {
    id: String(row.id),
    size: Number(row.size),
    type: String(row.type),
    path: row.path == null ? "" : String(row.path),
    state: String(row.state) as ContentRef["state"],
  };
}

function readRow(db: Db, id: string): ContentRow | null {
  const row = db.prepare("SELECT id, size, type, path, state FROM content WHERE id = ?").get(id);
  return row ? toRow(row) : null;
}

/** Why a source cannot be served now, or its real path and stat signature. */
export type SourceNow = { path: string; sig: StatSig } | { refused: "deleted" | "denied" };

export class ContentService {
  private reader: Db | null = null;
  private readonly inflight = new Set<Promise<unknown>>();
  private closed = false;

  constructor(private readonly options: ContentServiceOptions) {}

  get serverId(): string { return this.options.serverId; }
  /** Where the kept copies were (no-pins.ts removes it at start). */
  get pinsDir(): string { return pinsDir(this.options.dataDir); }
  private realData: string | null = null;
  private realDataDir(): string {
    if (this.realData === null) {
      try { this.realData = realpathSync.native(this.options.dataDir); } catch { return this.options.dataDir; }
    }
    return this.realData;
  }
  private now(): number { return this.options.now?.() ?? Date.now(); }
  private audit(text: string): void { this.options.audit?.(text); }
  private db(): Db {
    if (!this.reader) this.reader = this.options.store.openReader();
    return this.reader;
  }

  // -------------------------------------------------------------------------------------------
  // Indexing

  /**
   * Inside the writer command that appended `entry` (the line's `message.added`, or the `message.updated` that finished
   * it): the content rows, `content_refs` and `content_names` of the files the line names. Synchronous (a stat per
   * file); never throws for one file. Null when the line names no file of an indexed kind.
   */
  noteLine(db: Db, botId: string, line: LineLike, entry: Pick<Entry, "stream" | "seq">): NotedLine | null {
    if (!db.inTransaction) throw new Error("noteLine must run inside the entry's writer command");
    const named = namedFiles(line, { dataDir: this.options.dataDir });
    if (!named.length) return null;
    const createdAt = this.now();
    // One row per source: a later line naming the same file takes it as it is now (its size and type).
    const upsertContent = db.prepare(
      "INSERT INTO content (id, size, type, pin, path, statSig, chunkHashes, state, createdAt) VALUES (?, ?, ?, 'path', ?, NULL, NULL, 'ready', ?) " +
      "ON CONFLICT (id) DO UPDATE SET size = excluded.size, type = excluded.type, pin = 'path', path = excluded.path, statSig = NULL, chunkHashes = NULL, state = 'ready'",
    );
    const insertRef = db.prepare("INSERT OR IGNORE INTO content_refs (id, stream, seq) VALUES (?, ?, ?)");
    const insertName = db.prepare("INSERT OR REPLACE INTO content_names (stream, seq, line, path, id, sig) VALUES (?, ?, ?, ?, ?, NULL)");
    const knownName = db.prepare("SELECT id FROM content_names WHERE stream = ? AND line = ? AND path = ?");
    const files: NotedFile[] = [];
    const skipped: NotedLine["skipped"] = [];
    for (const file of named) {
      let source: string;
      let size: number;
      try {
        source = realpathSync(file.path);
        const stat = statSync(source);
        if (!stat.isFile()) throw new Error("not a regular file");
        // The protected list holds for the file a link leads to too (a link named `x.png` to `server.db` or a key), and
        // for the on-disk case of its path (M6-05 review: `<dataDir>/imported/` is exempt, a link inside it is not).
        if (isProtectedPath(realpathSync.native(source), { dataDir: this.realDataDir() })) throw new Error("protected");
        size = stat.size;
      } catch (error) {
        skipped.push({ path: file.path, reason: String((error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? error) });
        continue;
      }
      const id = sourceContentId(source);
      upsertContent.run(id, size, file.type, source, createdAt);
      insertRef.run(id, entry.stream, entry.seq);
      // The line was updated again (an edit, a reaction) and names the same file: this entry references it too.
      const known = knownName.get(entry.stream, line.id, file.path);
      if (known && String(known.id) === id) continue;
      insertName.run(entry.stream, entry.seq, line.id, file.path, id);
      files.push({ id, named: file });
    }
    return files.length || skipped.length ? { botId, stream: entry.stream, lineId: line.id, files, skipped } : null;
  }

  /** After the entry's command committed: one `content.ready` per file the line names for the first time. */
  afterCommit(noted: NotedLine): Promise<Entry[]> {
    return this.track(this.announce(noted));
  }

  /**
   * The whole sequence for a caller that appends the line's entry itself in one command: one command that appends
   * `items` (the first one is the line's entry) and notes the line, then `content.ready`. Resolves once the entry
   * committed, with the entries and the promise of the `content.ready` entries.
   */
  async appendLine(stream: StreamId, botId: string, line: LineLike, items: Parameters<typeof appendEntries>[2]): Promise<{ entries: Entry[]; ready: Promise<Entry[]> }> {
    let noted: NotedLine | null = null;
    const entries = await this.options.store.submit((db) => {
      const appended = appendEntries(db, stream, items, { now: this.now() });
      noted = appended[0] ? this.noteLine(db, botId, line, appended[0]) : null;
      return appended;
    });
    this.options.onCommitted?.([stream]);
    const done: NotedLine | null = noted;
    return { entries, ready: done ? this.afterCommit(done) : Promise.resolve([]) };
  }

  private async announce(noted: NotedLine): Promise<Entry[]> {
    if (this.closed || !noted.files.length) return [];
    const entries = await this.options.store.submit((db) => this.readyEntries(db, noted));
    if (entries.length) this.options.onCommitted?.([...new Set(entries.map((entry) => entry.stream))]);
    return entries;
  }

  /** `content.ready` for each noted file the line still names (another update may have replaced it meanwhile). */
  private readyEntries(db: Db, noted: NotedLine): Entry[] {
    const stream = noted.stream;
    if (!stream.startsWith("bot:") || readStream(db, stream)?.state !== "active") return [];
    const name = db.prepare("SELECT 1 FROM content_names WHERE stream = ? AND line = ? AND path = ? AND id = ?");
    const insertRef = db.prepare("INSERT OR IGNORE INTO content_refs (id, stream, seq) VALUES (?, ?, ?)");
    const entries: Entry[] = [];
    for (const { id, named } of noted.files) {
      const row = readRow(db, id);
      if (!row || !name.get(stream, noted.lineId, named.path, id)) continue;
      const ref: ContentRef = {
        owner: this.serverId, id, size: row.size, type: row.type, name: basename(named.path).slice(0, 1_000) || "file",
        kind: contentTypeOf(named.path)?.kind ?? "file", pin: "path", state: "ready",
      };
      const [entry] = appendEntries(db, stream, [{ kind: "content.ready", body: { botId: noted.botId, lineId: noted.lineId, url: pathToFileURL(named.path).href, ref } }], { now: this.now() });
      insertRef.run(id, stream, entry!.seq);
      entries.push(entry!);
    }
    return entries;
  }

  // -------------------------------------------------------------------------------------------
  // Local socket requests (§9A.4): step 9's session passes `content.find` and `content.open` here

  async handle(message: ContentRequest): Promise<ContentAnswer> {
    return message.t === "content.find" ? this.find(message) : this.open(message);
  }

  /** Which reference line `line` of `botId` holds for the file `url` names. */
  find(message: MessageOf<"content.find">): MessageOf<"content.found"> {
    const path = pathOfFileRef(message.url);
    const stream = `bot:${message.botId}`;
    const db = this.db();
    const { name, row } = inRead(db, () => {
      const name = path ? db.prepare("SELECT seq, id FROM content_names WHERE stream = ? AND line = ? AND path = ?").get(stream, message.line, path) : undefined;
      return { name, row: name ? readRow(db, String(name.id)) : null };
    });
    if (!name || !row) return { t: "content.found", req: message.req, ref: null };
    return {
      t: "content.found", req: message.req,
      ref: { owner: this.serverId, id: row.id, type: row.type, state: row.state, entry: { stream: stream as StreamId, seq: Number(name.seq) } },
    };
  }

  /**
   * Whether a remote front end may read `stream` now (§9A.7 "a stream the requester may read"): a bot's chat stream
   * that is active or archived. Table streams, retired, stale or gone streams hold no reference a device may open.
   */
  readableStream(stream: string, db: Db = this.db()): boolean {
    if (!stream.startsWith("bot:")) return false;
    const state = readStream(db, stream)?.state;
    return state === "active" || state === "archived";
  }

  /**
   * A remote front end's lookup (`content.locate`, M2 step 9): `find`, but only in a stream the device may read; a
   * pending id is answered as `preparing` with its content id only once hashed (a remote page never opens a pending id).
   */
  locate(message: { botId: string; line: string; url: string }): MessageOf<"content.found">["ref"] {
    const stream = `bot:${message.botId}`;
    const db = this.db();
    return inRead(db, () => {
      if (!this.readableStream(stream, db)) return null;
      return this.find({ t: "content.find", req: "locate", botId: message.botId, line: message.line, url: message.url }).ref;
    });
  }

  /** M2 step 11: a ready content id's size and variants. */
  describe(id: string): { size: number; variants: ContentVariant[] } | null {
    if (!id.startsWith("sha256:")) return null;
    const row = this.db().prepare("SELECT size FROM content WHERE id = ? AND state = 'ready'").get(id);
    if (!row) return null;
    return { size: Number(row.size), variants: [] };
  }

  /**
   * The source of a reference as it is now, for an entry that references it (§9A.7); otherwise `content.gone`.
   * `remote`: a device's request (the tailnet path): only a content id (never a pending one), only in a readable stream.
   */
  async open(message: MessageOf<"content.open">, options: { remote?: boolean } = {}): Promise<MessageOf<"content.file"> | MessageOf<"content.gone">> {
    const gone = (reason: MessageOf<"content.gone">["reason"]): MessageOf<"content.gone"> => ({ t: "content.gone", req: message.req, id: message.id, reason });
    if (message.owner !== this.serverId) return gone("offline"); // M1: one server; another owner's content is M3
    if (options.remote && !message.id.startsWith("sha256:")) return gone("denied");
    const db = this.db();
    // One read: the proof of reference and the row it leads to.
    const read = inRead(db, () => {
      const id = this.resolve(db, message.id);
      const referenced = !!db.prepare("SELECT 1 FROM content_refs WHERE id = ? AND stream = ? AND seq = ?").get(id, message.entry.stream, message.entry.seq)
        && (!options.remote || this.readableStream(message.entry.stream, db));
      return { referenced, row: referenced ? readRow(db, id) : null };
    });
    if (!read.referenced) return gone("denied");
    const row = read.row;
    if (!row || row.state === "gone") return gone("deleted");
    if (message.variant !== "original") return gone("deleted");
    const now = this.sourceNow(row.path);
    if ("refused" in now) return gone(now.refused);
    // `id` is the one asked for (as in `content.gone`), also when an old pending id resolved to its content id.
    return { t: "content.file", req: message.req, id: message.id, path: now.path, type: row.type, pin: "path", sig: now.sig };
  }

  /**
   * The source as it is now: its real path (no link left in it) and stat signature. `deleted` when it is gone or not a
   * regular file; `denied` when its real path is on the protected list now (a path that became a link to a key).
   */
  sourceNow(path: string): SourceNow {
    if (!path) return { refused: "deleted" };
    let real: string;
    try { real = realpathSync.native(path); } catch { return { refused: "deleted" }; }
    if (isProtectedPath(real, { dataDir: this.realDataDir() })) return { refused: "denied" };
    try {
      const stat = statSync(real, { bigint: true });
      if (!stat.isFile()) return { refused: "deleted" };
      return { path: real, sig: { size: Number(stat.size), mtimeNs: String(stat.mtimeNs), ino: String(stat.ino) } };
    } catch {
      return { refused: "deleted" };
    }
  }

  /**
   * The id a request names, as stored now: a `pending:` id a server before 2026-12-15 handed out and whose hash was
   * ready (`content_aliases`) is its content id; any other id is itself.
   */
  private resolve(db: Db, id: string): string {
    if (!id.startsWith("pending:")) return id;
    const alias = db.prepare("SELECT id FROM content_aliases WHERE pending = ?").get(id);
    return alias ? String(alias.id) : id;
  }

  // -------------------------------------------------------------------------------------------
  // Start and stop

  /**
   * Once at start, before any line is indexed: every row not yet the row of its source becomes it (no-pins.ts, one
   * flushed command); then, in the background (`idle` waits for it), the kept copies are removed. A failure of the rows'
   * command is logged and removes nothing (the next start tries again); it never stops the server.
   */
  async recover(): Promise<Recovered> {
    const host: NoPinsHost = {
      store: this.options.store, db: () => this.db(), dataDir: this.options.dataDir, audit: (text) => this.audit(text),
      remove: this.options.remove, stopped: () => this.closed,
    };
    let converted: Converted;
    try {
      converted = await convertRows(host);
    } catch (error) {
      this.audit(`no-pins: moving rows to their sources failed (${String((error as Error)?.message ?? error)}); nothing removed`);
      return { converted: 0, gone: 0, removing: Promise.resolve(null) };
    }
    if (converted.converted || converted.gone) this.audit(`no-pins: ${converted.converted} rows now reference their sources, ${converted.gone} with no line are gone`);
    const removing = this.track(removeCopies(host));
    return { ...converted, removing };
  }

  /** Resolves when every job started so far (content.ready, the removal of kept copies) has finished. */
  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.inflight]);
    this.reader?.close();
    this.reader = null;
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.inflight.add(promise);
    const done = () => { this.inflight.delete(promise); };
    promise.then(done, done);
    return promise;
  }
}
