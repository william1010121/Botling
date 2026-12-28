// Exports for bots (protocol v1 §7.5): Botling 3 keeps a bot's chat in server.db, but bots and plugin authors read the
// 2.x files in the bot's data folder (the bot guides point at chat.json and pins.json; plugins at specs.json). So the
// server writes chat.json, pins.json, subagents.json, specs.json and tasks.json there, in the 2.x format (`HISTORY_LIMIT`
// for chat.json, `INDEX_FORMAT` + `indexEntry` for subagents.json), from what server.db committed. Only dirty files are
// queried and rewritten via non-fsync atomic temp-and-rename (`writeDerivedAtomic`); server.db is the durable source of truth.
//
// When:
//   - after a commit that touched the bot (`committed`, wired to `DbBotStores`' `onCommitted`): debounced. The first
//     commit starts a `debounceMs` (500 ms) timer and later commits join it, so a busy turn exports at most twice a
//     second and the last commit is never more than `debounceMs` behind on disk;
//   - while a turn of the bot runs (`feed` with `turn.started`), the window is `turnDebounceMs` (5 s): rewriting a
//     multi-MB chat.json takes about 100 ms of the main thread. `hurry` keeps the next window short (the turn's first
//     commit, a component's saved data, which the bot is told to read from chat.json);
//   - at turn end (`turnEnded`, or `feed` with the core's `turn.finished`): at once, after the bot's writes in flight
//     have committed;
//   - at `close`: what waits for a timer, is queued or under way, and what failed last time;
//   - at start (`start`): every export whose file differs from server.db (missing, older, or edited by hand) is
//     rewritten, one bot per event loop turn, so front ends are answered meanwhile.
// A file is rewritten only when its content changed since this exporter last wrote or checked it.
//
// How: a multi-MB chat.json takes 100 ms and more to read back, parse, write as JSON and hash, so an export does it in
// pieces and gives the event loop a turn every `EXPORT_SLICE_MS`, and one before each export starts (small ones would
// otherwise run one after another without any). Exports run one at a time, in the order asked (so one bot's never
// overlap or land out of order). The rows are read in one synchronous transaction, and each file is
// written in one synchronous step, so no half-written file is ever left to wait for. `close` cannot wait: it redoes what
// is queued or under way in one piece, and the export it overtook writes nothing more.
//
// The files are derived and server.db stays the source of truth. Botling reads two of them back:
// main-v3/offline-snapshot.ts shows chat.json while the server does not answer yet, and core/store/agent-store.ts reads
// subagents.json (`migrationRecords`) and checks that it exists (`hostBooks`). Each is replaced by an atomic rename, so
// they always see a whole file. A part that server.db has never stored is not exported (2.x would not have written its
// file either), except that an emptied chat or subagent index rewrites a file that is there, as 2.x would.
//
// subagents/<id>.jsonl (each subagent's steps) is not exported: the bot guides do not point at it, and rewriting a
// growing step log from rows on every debounce costs far more than the index. Because subagents.json is written directly
// instead of through `SubagentStore`, removing a subagent no longer deletes any leftover subagents/<id>.jsonl on disk,
// and an old-format subagents.json is overwritten in place without creating a .bak file.
import { createHash, randomBytes, type Hash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Event as ContractEvent } from "../../contract";
import { replaceFile } from "../../core/durable/atomic";
import { ignore } from "../../core/error-text";
import { slowPerf } from "../../core/perf-slow";
import { readJSON, type ChatFile } from "../../core/store/bot-store";
import { HISTORY_LIMIT } from "../../core/store/records";
import { INDEX_FORMAT, indexEntry } from "../../core/store/subagent-store";
import { readCommittedRows, type CommittedPart, type CommittedRows } from "../botstore";
import { systemClock, type Clock, type TimerHandle } from "../live/clock";
import type { Db } from "../store/sqlite";

/** The exported files, in the order they are written. */
export const EXPORT_FILES = ["chat.json", "pins.json", "subagents.json", "specs.json", "tasks.json"] as const satisfies readonly ChatFile[];
export type ExportFile = (typeof EXPORT_FILES)[number];

export const EXPORT_DEBOUNCE_MS = 500;
export const EXPORT_TURN_DEBOUNCE_MS = 5_000;
/** How long an export works before it gives the event loop a turn. */
export const EXPORT_SLICE_MS = 8;
/** About how much text is encoded and hashed at a time. */
const PIECE_CHARS = 64 * 1024;

export interface BotExportsOptions {
  /** A read connection to server.db (opened once, closed by `close`). */
  openReader(): Db;
  clock?: Clock;
  debounceMs?: number;
  /** The window while a turn of the bot runs. */
  turnDebounceMs?: number;
  /** `EXPORT_SLICE_MS` (tests: 0 gives the event loop a turn at every step). */
  sliceMs?: number;
  /** Resolves once bot `botId`'s writes submitted so far have committed (`DbBotStores.settled`). */
  settled?: (botId: string) => Promise<void>;
  /** An export that failed (the next commit or turn end tries again). */
  onError?: (botId: string, error: unknown) => void;
  /** Called after each export (also when nothing needed writing). */
  onExported?: (result: ExportResult) => void;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** A job written as steps: it may be left waiting at any `yield`, and is never left holding anything open there. */
type Steps<T> = Generator<void, T, void>;

/** Runs `steps` to their end in one piece. */
function runAtOnce<T>(steps: Steps<T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** The same, giving the event loop a turn whenever `sliceMs` passed since the last one. `stretch`: the work since then. */
async function runInSlices<T>(steps: Steps<T>, sliceMs: number, stretch: (ms: number) => void): Promise<T> {
  let since = performance.now();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    const worked = performance.now() - since;
    stretch(worked);
    if (worked < sliceMs) continue;
    await new Promise((next) => setImmediate(next));
    since = performance.now();
  }
}

/** A JSON array's UTF-8 bytes in pieces (the bytes `JSON.stringify` of the whole array gives), and their SHA-256. */
class JsonArray {
  readonly pieces: Buffer[] = [];
  private readonly hash: Hash = createHash("sha256");
  private text = "[";
  private count = 0;

  /** `json`: the next entry's `JSON.stringify`. */
  add(json: string | undefined): void {
    this.text += `${this.count++ ? "," : ""}${json ?? "null"}`;
    if (this.text.length >= PIECE_CHARS) this.cut();
  }

  /** Closes the array; its digest. */
  end(): string {
    this.text += "]";
    this.cut();
    return this.hash.digest("hex");
  }

  private cut(): void {
    const piece = Buffer.from(this.text, "utf8"); // entries are whole, so no character is split
    this.text = "";
    this.hash.update(piece);
    this.pieces.push(piece);
  }
}

/**
 * Atomic temp-and-rename write for derived export files (stage beside target with O_EXCL, same-parent rename).
 * Skips fsyncSync/fsyncDir because server.db is the durable source of truth and BotExports.start() repairs stale files.
 */
function writeDerivedAtomic(file: string, pieces: readonly Buffer[]): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.${basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      for (const piece of pieces) writeFileSync(fd, piece);
    } finally {
      closeSync(fd);
    }
    replaceFile(temp, file);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch (cleanup) { ignore("exports: remove temp", cleanup); }
    throw error;
  }
}

interface BotEntry {
  directory: string;
  timer?: TimerHandle;
  /** When `timer` fires (the clock's ms). */
  due?: number;
  /** The last export threw, or one is under way: `close` tries once more. */
  failed?: boolean;
  /** The export asked for and not yet started (also in the turn before it starts): later requests join it. */
  queued?: { dirtyOnly: boolean; result: Promise<ExportResult | null> };
  /** The files of the export under way. */
  running?: readonly ExportFile[];
  /** file → SHA-256 digest of the canonical payload on disk (64 B instead of holding a multi-MB chat string in heap). */
  readonly written: Map<ExportFile, string>;
  /** Files whose committed DB rows changed since their last successful export (CS-19: untouched files are skipped). */
  readonly dirty: Set<ExportFile>;
  /** True once part-level tracking from DbBotStores.onCommitted has been observed for this bot. */
  tracked: boolean;
}

/** What one export wrote. */
export interface ExportResult {
  botId: string;
  written: ExportFile[];
}

export class BotExports {
  private readonly bots = new Map<string, BotEntry>();
  private readonly retired = new Set<string>();
  private readonly clock: Clock;
  private readonly debounceMs: number;
  private readonly turnDebounceMs: number;
  /** Running turns: botId → head → turnId (one a head, so a turn that ended unheard is replaced by the next). */
  private readonly turns = new Map<string, Map<string, string>>();
  /** Bots whose next window is the short one even though a turn runs. */
  private readonly hurried = new Set<string>();
  private reader?: Db;
  private closed = false;
  /** Settles when the last export asked for is over. */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: BotExportsOptions) {
    this.clock = options.clock ?? systemClock;
    this.debounceMs = options.debounceMs ?? EXPORT_DEBOUNCE_MS;
    this.turnDebounceMs = options.turnDebounceMs ?? EXPORT_TURN_DEBOUNCE_MS;
  }

  private entry(botId: string, directory?: string): BotEntry | undefined {
    if (this.retired.has(botId)) return undefined;
    let entry = this.bots.get(botId);
    if (!entry && directory !== undefined) this.bots.set(botId, entry = { directory, written: new Map(), dirty: new Set(EXPORT_FILES), tracked: false });
    if (entry && directory !== undefined && entry.directory !== directory) {
      entry.directory = directory;
      entry.written.clear(); // another folder: nothing known about its files
      for (const file of EXPORT_FILES) entry.dirty.add(file);
    }
    return entry;
  }

  /** Drops queued exports and ignores late commits for a permanently removed store. */
  retire(botId: string): void {
    const timer = this.bots.get(botId)?.timer;
    if (timer) this.clock.clearTimeout(timer);
    this.bots.delete(botId);
    this.turns.delete(botId);
    this.hurried.delete(botId);
    this.retired.add(botId);
  }

  /** Whether an export of `botId` is waiting for its debounce timer. */
  pending(botId: string): boolean { return !!this.bots.get(botId)?.timer; }

  /** The next commit of bot `botId` exports within `debounceMs`, turn or no turn; so does one already waiting. */
  hurry(botId: string): void {
    if (this.closed || this.retired.has(botId)) return;
    this.hurried.add(botId);
    const entry = this.bots.get(botId);
    if (!entry?.timer || entry.due! <= this.clock.now() + this.debounceMs) return;
    this.clock.clearTimeout(entry.timer);
    this.schedule(botId, entry, this.debounceMs);
  }

  private schedule(botId: string, entry: BotEntry, delayMs: number): void {
    entry.due = this.clock.now() + delayMs;
    entry.timer = this.clock.setTimeout(() => {
      entry.timer = undefined;
      void this.enqueue(botId, true);
    }, delayMs);
  }

  /** A commit touched bot `botId` (kept in `directory`): export within `debounceMs` (`turnDebounceMs` mid-turn). `part` narrows which file changed (null: non-exported part). */
  committed(botId: string, directory: string, part?: CommittedPart): void {
    if (this.closed) return;
    const entry = this.entry(botId, directory);
    if (!entry) return;
    if (part === undefined) {
      for (const file of EXPORT_FILES) entry.dirty.add(file);
    } else {
      entry.tracked = true;
      if (part !== null) entry.dirty.add(part);
    }
    if (entry.timer) return; // joins the export already scheduled
    // A second head's store is "<botId>/partner-<engine>": its turns are the bot's.
    const short = this.hurried.delete(botId) || !this.turns.has(botId.split("/")[0]!);
    this.schedule(botId, entry, short ? this.debounceMs : this.turnDebounceMs);
  }

  /** A turn of bot `botId` ended: export at once, once its writes in flight committed. */
  async turnEnded(botId: string, directory?: string): Promise<ExportResult | null> {
    if (this.closed) return null;
    if (directory !== undefined) this.entry(botId, directory);
    // The last writes commit first (their commit may also be what makes the bot known here).
    try { await this.options.settled?.(botId); } catch (error) { this.options.onError?.(botId, error); }
    const entry = this.entry(botId);
    if (!entry || this.closed) return null;
    if (entry.timer) { this.clock.clearTimeout(entry.timer); entry.timer = undefined; }
    return this.enqueue(botId, entry.tracked);
  }

  /** The core's contract events: a turn's start and end. Returns the export of the bot's store it started, if any. */
  feed(event: ContractEvent): Promise<ExportResult | null> | null {
    if (event.type === "turn.started") {
      const heads = this.turns.get(event.botId) ?? new Map<string, string>();
      this.turns.set(event.botId, heads.set(event.head ?? "", event.turnId));
      this.hurry(event.botId); // the line that started the turn
      return null;
    }
    if (event.type !== "turn.finished") return null;
    const heads = this.turns.get(event.botId);
    for (const [head, turnId] of heads ?? []) if (turnId === event.turnId) heads!.delete(head);
    if (heads && !heads.size) this.turns.delete(event.botId);
    const partners = [...this.bots.keys()].filter((key) => key.startsWith(`${event.botId}/`));
    const result = this.turnEnded(event.botId);
    for (const key of partners) void this.turnEnded(key);
    return result;
  }

  /**
   * At start: compares every bot's exports with server.db and rewrites those that differ. All bots together take
   * seconds; each bot is read from what is committed when its turn comes.
   */
  async start(bots: Iterable<{ botId: string; directory: string }>): Promise<ExportResult[]> {
    const results: ExportResult[] = [];
    for (const { botId, directory } of bots) {
      if (this.closed) break;
      const entry = this.entry(botId, directory);
      if (!entry) continue;
      entry.written.clear(); // know nothing: compare with the files themselves
      const result = await this.enqueue(botId, false);
      if (result) results.push(result);
    }
    return results;
  }

  /** Resolves once no export is queued or under way. */
  async idle(): Promise<void> {
    for (let seen: Promise<unknown> | undefined; seen !== this.tail;) await (seen = this.tail);
  }

  /**
   * Exports bot `botId` after the exports already asked for, from what is committed when its turn comes. Null: it
   * failed (reported to `onError`), or the bot was retired or the exports closed meanwhile.
   */
  private enqueue(botId: string, dirtyOnly: boolean): Promise<ExportResult | null> {
    const entry = this.bots.get(botId);
    if (!entry) return Promise.resolve(null);
    if (entry.queued) {
      entry.queued.dirtyOnly &&= dirtyOnly;
      return entry.queued.result;
    }
    const queued = { dirtyOnly } as NonNullable<BotEntry["queued"]>;
    entry.queued = queued;
    queued.result = this.tail.then(async () => {
      // Still queued during this turn: a request joins it, `close` writes it and `retire` drops it.
      await new Promise((next) => setImmediate(next)); // a turn for others between two exports
      entry.queued = undefined;
      if (this.closed || this.bots.get(botId) !== entry) return null;
      const stats = { longestMs: 0 };
      const began = performance.now();
      try {
        return await runInSlices(this.steps(botId, entry, queued.dirtyOnly, began, () => ({
          thread: "main", longestMs: Math.round(stats.longestMs),
        })), this.options.sliceMs ?? EXPORT_SLICE_MS, (ms) => { stats.longestMs = Math.max(stats.longestMs, ms); });
      } catch (error) {
        this.options.onError?.(botId, error);
        return null;
      } finally {
        entry.running = undefined;
      }
    });
    this.tail = queued.result.catch((error: unknown) => ignore("exports: report", error));
    return queued.result;
  }

  /** One export, from the read to the files. Throws what failed; null: retired or closed (by `close`) under way. */
  private *steps(botId: string, entry: BotEntry, dirtyOnly: boolean, began: number,
    how: () => { thread: string; longestMs?: number }): Steps<ExportResult | null> {
    const files: ExportFile[] = dirtyOnly ? EXPORT_FILES.filter((file) => entry.dirty.has(file)) : [...EXPORT_FILES];
    const written: ExportFile[] = [];
    if (files.length) {
      entry.failed = true; // until every file went through (a throw on the way leaves it set)
      const committed = readCommittedRows(this.reader ??= this.options.openReader(), botId, new Set(files));
      // Taken with the read: a commit from here on marks its file again, for the next export.
      for (const file of files) entry.dirty.delete(file);
      entry.running = files;
      let failure: unknown;
      for (const file of files) {
        try {
          yield;
          const next = yield* render(file, committed);
          // Closed (`close` wrote it itself) or retired since the last turn of the event loop: write nothing.
          if (this.closed || this.retired.has(botId)) return null;
          if (writeExport(entry, file, next)) written.push(file);
        } catch (error) {
          entry.dirty.add(file); // retry on the next commit or turn end
          failure ??= error;
        }
      }
      yield; // so that the last write counts in the log's longest stretch
      slowPerf("export", began, { botId, files: files.join(","), written: written.join(","), ...how() });
      if (failure) throw failure;
      entry.failed = false;
    }
    const result = { botId, written };
    try { this.options.onExported?.(result); } catch { /* an observer never fails an export */ }
    return result;
  }

  /**
   * Writes, in one piece, the exports still waiting for their timer or their turn, under way, or that failed last, then
   * closes the read connection.
   */
  close(): void {
    if (this.closed) return;
    for (const [botId, entry] of this.bots) if (entry.timer || entry.queued || entry.running || entry.failed) {
      for (const file of entry.running ?? []) entry.dirty.add(file); // the one under way writes nothing more
      const dirtyOnly = entry.tracked && (entry.queued?.dirtyOnly ?? true);
      try {
        runAtOnce(this.steps(botId, entry, dirtyOnly, performance.now(), () => ({ thread: "main" })));
      } catch (error) {
        this.options.onError?.(botId, error);
      }
    }
    this.closed = true;
    this.reader?.close();
    this.reader = undefined;
  }
}

/** Connects database store events to the exports for currently opened stores. */
export function botExportCallbacks(opened: Map<string, string>, exports: BotExports) {
  return {
    onCommitted: (botId: string, directory: string, part?: CommittedPart) => exports.committed(botId, directory, part),
    onRetireExports: (directory: string) => {
      for (const [key, path] of opened) {
        // A second head exports to its own partner-<engine> directory inside the primary store.
        if (path !== directory && dirname(path) !== directory) continue;
        exports.retire(key);
        opened.delete(key);
      }
    },
  };
}

/** What an export would write: the file's payload as a JSON array, and that array's digest. */
interface Rendered {
  payload: JsonArray;
  hash: string;
}

/** `committed`'s `file`, a few entries at a time; null: the part has no rows. */
function* render(file: ExportFile, committed: CommittedRows): Steps<Rendered | null> {
  const payload = new JsonArray();
  if (file === "chat.json") {
    if (!committed.chat) return null;
    const lines: Array<{ seq: number; json: string | undefined }> = [];
    for (const read of committed.chat) {
      const { seq, record } = read();
      lines.push({ seq, json: JSON.stringify(record) });
      yield;
    }
    for (const line of lines.sort((a, b) => a.seq - b.seq).slice(-HISTORY_LIMIT)) {
      payload.add(line.json);
      yield;
    }
  } else if (file === "subagents.json") {
    if (!committed.subagents) return null;
    for (const read of committed.subagents) {
      payload.add(JSON.stringify(indexEntry(read() as Record<string, unknown>)));
      yield;
    }
  } else {
    const list = committed.lists[file];
    if (!list) return null;
    for (const item of list()) {
      payload.add(JSON.stringify(item));
      yield;
    }
  }
  return { payload, hash: payload.end() };
}

/** Whether the file's bytes are exactly `pieces`; also whether it spans lines, which no file written here does. */
function compare(path: string, pieces: readonly Buffer[]): { same: boolean; lines: boolean } {
  let disk: Buffer;
  try { disk = readFileSync(path); } catch { return { same: false, lines: false }; }
  let at = 0;
  const same = pieces.every((piece) => disk.subarray(at, at += piece.length).equals(piece)) && at === disk.length;
  return { same, lines: !same && disk.includes(10) };
}

/** The payload a file on disk holds, as JSON (subagents.json: its entries); undefined when missing or unreadable. */
function onDisk(path: string, file: ExportFile): string | undefined {
  try {
    const value = readJSON(path) as { format?: unknown; subagents?: unknown } | undefined;
    if (value === undefined) return undefined;
    if (file !== "subagents.json") return JSON.stringify(value);
    return value?.format === INDEX_FORMAT && Array.isArray(value.subagents) ? JSON.stringify(value.subagents) : undefined;
  } catch {
    return undefined;
  }
}

/** Writes `file` when what it should hold changed. One synchronous step: nothing runs between the check and the rename. */
function writeExport(entry: BotEntry, file: ExportFile, next: Rendered | null): boolean {
  const path = join(entry.directory, file);
  const known = entry.written.get(file);
  if (next === null) {
    // No rows: never stored, or emptied (DbBotStore keeps no row for an empty chat or subagent index). 2.x writes an
    // emptied chat as [] and an emptied index as an empty index, so a file that is there is emptied too.
    if ((file !== "chat.json" && file !== "subagents.json") || (known === undefined && onDisk(path, file) === undefined)) return false;
    const empty = new JsonArray();
    next = { payload: empty, hash: empty.end() };
  }
  const { hash } = next;
  if (hash === known) return false;
  const out = file === "subagents.json"
    ? [Buffer.from(`{"format":"${INDEX_FORMAT}","subagents":`), ...next.payload.pieces, Buffer.from("}")]
    : next.payload.pieces;
  if (known === undefined) {
    // Nothing known yet (a start): a file holding the very bytes this would write needs no parse to be found current,
    // and one on a single line that differs is out of date. Only a file formatted by hand is parsed (a long block).
    const disk = compare(path, out);
    const held = disk.lines ? onDisk(path, file) : undefined;
    if (disk.same || (held !== undefined && digest(held) === hash)) { entry.written.set(file, hash); return false; }
  }
  writeDerivedAtomic(path, out);
  entry.written.set(file, hash);
  return true;
}
