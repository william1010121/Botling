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
//   - at `close`: what waits for a timer, and what failed last time;
//   - at start (`start`): every export whose file differs from server.db (missing, older, or edited by hand) is
//     rewritten, one bot per event loop turn, so front ends are answered meanwhile.
// A file is rewritten only when its content changed since this exporter last wrote or checked it.
//
// The files are derived: nothing in Botling reads them back, and server.db stays the source of truth. A part that
// server.db has never stored is not exported (2.x would not have written its file either), except that an emptied chat
// or subagent index rewrites a file that is there, as 2.x would.
//
// subagents/<id>.jsonl (each subagent's steps) is not exported: the bot guides do not point at it, and rewriting a
// growing step log from rows on every debounce costs far more than the index. Because subagents.json is written directly
// instead of through `SubagentStore`, removing a subagent no longer deletes any leftover subagents/<id>.jsonl on disk,
// and an old-format subagents.json is overwritten in place without creating a .bak file.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Event as ContractEvent } from "../../contract";
import { replaceFile } from "../../core/durable/atomic";
import { ignore } from "../../core/error-text";
import { slowPerf } from "../../core/perf-slow";
import { readJSON, type ChatFile } from "../../core/store/bot-store";
import { HISTORY_LIMIT } from "../../core/store/records";
import { INDEX_FORMAT, indexEntry } from "../../core/store/subagent-store";
import { readCommittedBot, type CommittedBot, type CommittedPart } from "../botstore";
import { systemClock, type Clock, type TimerHandle } from "../live/clock";
import type { Db } from "../store/sqlite";

/** The exported files, in the order they are written. */
export const EXPORT_FILES = ["chat.json", "pins.json", "subagents.json", "specs.json", "tasks.json"] as const satisfies readonly ChatFile[];
export type ExportFile = (typeof EXPORT_FILES)[number];

export const EXPORT_DEBOUNCE_MS = 500;
export const EXPORT_TURN_DEBOUNCE_MS = 5_000;

export interface BotExportsOptions {
  /** A read connection to server.db (opened once, closed by `close`). */
  openReader(): Db;
  clock?: Clock;
  debounceMs?: number;
  /** The window while a turn of the bot runs. */
  turnDebounceMs?: number;
  /** Resolves once bot `botId`'s writes submitted so far have committed (`DbBotStores.settled`). */
  settled?: (botId: string) => Promise<void>;
  /** An export that failed (the next commit or turn end tries again). */
  onError?: (botId: string, error: unknown) => void;
  /** Called after each export (also when nothing needed writing). */
  onExported?: (result: ExportResult) => void;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Atomic temp-and-rename write for derived export files (stage beside target with O_EXCL, same-parent rename).
 * Skips fsyncSync/fsyncDir because server.db is the durable source of truth and BotExports.start() repairs stale files.
 */
function writeDerivedAtomic(file: string, text: string): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.${basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, text);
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
  /** The last export threw: `close` tries once more. */
  failed?: boolean;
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
      this.tryExport(botId, true);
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
    return this.tryExport(botId, entry.tracked);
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
   * seconds, so the event loop is given a turn between two; each bot is read from what is committed when its turn comes.
   */
  async start(bots: Iterable<{ botId: string; directory: string }>): Promise<ExportResult[]> {
    const results: ExportResult[] = [];
    for (const [at, { botId, directory }] of [...bots].entries()) {
      if (at) await new Promise((next) => setImmediate(next));
      if (this.closed) break;
      const entry = this.entry(botId, directory);
      if (!entry) continue;
      entry.written.clear(); // know nothing: compare with the files themselves
      const result = this.tryExport(botId);
      if (result) results.push(result);
    }
    return results;
  }

  /** Exports bot `botId` now, from what server.db committed. Throws what failed. */
  exportNow(botId: string, directory?: string, dirtyOnly = false): ExportResult {
    const entry = this.entry(botId, directory);
    if (!entry) throw new Error(`no data folder known for bot ${botId}`);
    if (entry.timer) { this.clock.clearTimeout(entry.timer); entry.timer = undefined; }
    if (this.closed) throw new Error("exports are closed");
    const files: ExportFile[] = dirtyOnly ? EXPORT_FILES.filter((file) => entry.dirty.has(file)) : [...EXPORT_FILES];
    const written: ExportFile[] = [];
    if (files.length) {
      const began = performance.now();
      entry.failed = true; // until every file went through (a throw on the way leaves it set)
      const committed = readCommittedBot(this.reader ??= this.options.openReader(), botId, new Set(files));
      let failure: unknown;
      for (const file of files) {
        try {
          if (writeExport(entry, file, committed)) written.push(file);
          entry.dirty.delete(file);
        } catch (error) {
          entry.dirty.add(file); // retry on the next commit or turn end
          failure ??= error;
        }
      }
      slowPerf("export", began, { botId, files: files.join(","), written: written.join(",") });
      if (failure) throw failure;
      entry.failed = false;
    }
    const result = { botId, written };
    try { this.options.onExported?.(result); } catch { /* an observer never fails an export */ }
    return result;
  }

  private tryExport(botId: string, dirtyOnly = false): ExportResult | null {
    try { return this.exportNow(botId, undefined, dirtyOnly); } catch (error) { this.options.onError?.(botId, error); return null; }
  }

  /** Writes the exports still waiting for their timer or that failed last, then closes the read connection. */
  close(): void {
    if (this.closed) return;
    for (const [botId, entry] of this.bots) if (entry.timer || entry.failed) {
      this.tryExport(botId, entry.tracked);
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

/** What `file` should hold for `committed`, as JSON of its payload; null: leave the file as it is. */
function wanted(file: ExportFile, committed: CommittedBot, exists: () => boolean): unknown[] | null {
  const value = file === "chat.json" ? committed.chat : file === "subagents.json" ? committed.subagents : committed.lists[file];
  if (value !== null) return value;
  // No rows: never stored, or emptied (DbBotStore keeps no row for an empty chat or subagent index). 2.x writes an
  // emptied chat as [] and an emptied index as an empty index, so a file that is there is emptied too.
  return (file === "chat.json" || file === "subagents.json") && exists() ? [] : null;
}

/** Whether the file's text is exactly `text`; false when it is missing or unreadable. */
function holds(path: string, text: string): boolean {
  try { return readFileSync(path, "utf8") === text; } catch { return false; }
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

function writeExport(entry: BotEntry, file: ExportFile, committed: CommittedBot): boolean {
  const path = join(entry.directory, file);
  const known = entry.written.get(file);
  let disk: string | undefined;
  let diskLoaded = false;
  const readDisk = () => { if (!diskLoaded) { disk = onDisk(path, file); diskLoaded = true; } return disk; };
  const value = wanted(file, committed, () => known !== undefined || readDisk() !== undefined);
  if (value === null) return false;
  const payload = file === "chat.json" && value.length > HISTORY_LIMIT
    ? value.slice(-HISTORY_LIMIT)
    : file === "subagents.json"
      ? value.map((item) => indexEntry(item as Record<string, unknown>))
      : value;
  const text = JSON.stringify(payload);
  const hash = digest(text);
  const out = file === "subagents.json" ? `{"format":"${INDEX_FORMAT}","subagents":${text}}` : text;
  // Nothing known yet (a start): a file holding the very bytes this would write needs no parse to be found current.
  const current = known ?? (holds(path, out) ? hash : readDisk() !== undefined ? digest(readDisk()!) : undefined);
  if (hash === current) { entry.written.set(file, hash); return false; }
  writeDerivedAtomic(path, out);
  entry.written.set(file, hash);
  return true;
}
