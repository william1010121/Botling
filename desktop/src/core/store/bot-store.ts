// One bot's files, in the same folder layout and formats as the Swift app's `BotStore`:
//   chat.json        its chat lines (the newest HISTORY_LIMIT), an array of ChatMessage
//   bot.json         its settings (model, alwaysAllowed, unread, …); keys 2.0 does not use are kept
//   subagents.json + subagents/<id>.jsonl      2.1+: a small index, and each subagent's steps appended to its own file
//   pins.json, specs.json                      complete atomic files
//   tasks.json       no longer read or written (task cards are gone, 2026-11-08); still cleared with the chat
//   head.json        2.0 only: the claude session its head resumes
// Every write is atomic. A file that exists but cannot be read is never replaced: the bot is
// reported as broken instead, and the file stays for the user (or 1.x) to look at.
import { z } from "zod";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../durable/atomic";
import { SubagentStore, type SubagentHistory, type SubagentLine } from "./subagent-store";
import { HISTORY_LIMIT, isChatRecord, type ChatRecord } from "./records";

export class StoreError extends Error {
  constructor(readonly file: string, reason: string) {
    super(`${file}: ${reason}`);
  }
}

const HeadToolStamp = z.object({ tabToolStamp: z.string().optional().catch(undefined) });

export const CHAT_FILES = ["chat.json", "subagents.json", "pins.json", "specs.json", "tasks.json"] as const;

export interface HeadState {
  /** The claude session the bot's head runs (`--session-id` the first time, `--resume` after). */
  sessionId: string;
  /** claude has written that session (it answered once), so it can be resumed. */
  started: boolean;
  /** A hash of the system prompt the session was created with (claude keeps it on --resume); absent in older files. */
  promptHash?: string;
  /** When claude's coordinator last made a model call (ms since the epoch): the prompt cache's clock, kept across a restart. */
  lastModelAt?: number;
  tabToolStamp?: string;
  /** The conversation's size after its last turn (tokens; the engine's count): at its engine's cap the next turn is a new session. */
  contextTokens?: number;
}

/** Reads a JSON file: undefined when missing, StoreError when present but unreadable. */
export function readJSON(file: string): unknown {
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new StoreError(file, `not valid JSON (${(error as Error).message})`);
  }
}

export type ChatFile = (typeof CHAT_FILES)[number];

/**
 * What a bot keeps: its chat lines, settings, lists, subagents and head session. Synchronous on purpose: the core
 * calls it from synchronous code and reads its own writes at once. 2.x uses `FileBotStore` (the files above) and
 * nothing else; Botling 3 adds `DbBotStore` on server.db rows (`src/server/botstore/`).
 */
export interface BotStore {
  /** The bot's data folder (other files of the bot, such as its worker ledger, live there). */
  readonly directory: string;
  /** Cancels derived file writes before a closed store's directory is permanently removed. */
  retireExports?(): void;
  loadMessages(): { records: ChatRecord[]; dropped: number };
  saveMessages(records: ChatRecord[]): void;
  loadSettings(requireReadable?: boolean): Record<string, unknown>;
  saveSetting(key: string, value: unknown): void;
  loadAlwaysAllowed(): string[];
  loadUnread(): number;
  loadModel(): string | null;
  loadList(name: ChatFile): unknown[];
  saveList(name: ChatFile, list: unknown[]): void;
  stageSubagentLine(id: string, line: SubagentLine): void;
  commitSubagents(list: unknown[], changedIds?: ReadonlySet<string>): void;
  readSubagentSteps(id: string): SubagentHistory;
  flushSubagents(): void;
  loadHead(): HeadState | null;
  saveHead(state: HeadState): void;
}

/** 2.x's store: one bot's files, in the layout described at the top of this file. */
export class FileBotStore implements BotStore {
  constructor(readonly directory: string) {}

  private subagentStore?: SubagentStore;
  private get subagents(): SubagentStore { return this.subagentStore ??= new SubagentStore(this.directory); }

  /** Append what is still staged (a subagent's steps) to its file. Called when the core stops or swaps. */
  flushSubagents(): void { this.subagentStore?.flush(); }

  private path(name: string) {
    return join(this.directory, name);
  }

  /**
   * The chat lines. Lines 1.x would not decode are left out of what 2.0 shows; `dropped` counts
   * them, and a store with dropped lines is not written back until the chat changes.
   */
  loadMessages(): { records: ChatRecord[]; dropped: number } {
    const value = readJSON(this.path("chat.json"));
    if (value === undefined) return { records: [], dropped: 0 };
    if (!Array.isArray(value)) throw new StoreError(this.path("chat.json"), "not a list of chat lines");
    const records = value.filter(isChatRecord);
    return { records, dropped: value.length - records.length };
  }

  saveMessages(records: ChatRecord[]) {
    writeFileAtomic(this.path("chat.json"), JSON.stringify(records.slice(-HISTORY_LIMIT)));
  }

  /** Read-only views retain the 1.x fallback. A write needs the object's existing keys. */
  loadSettings(requireReadable = false): Record<string, unknown> {
    const file = this.path("bot.json");
    try {
      const value: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch (error) {
      // A dangling link occupies the destination too. Only a genuinely absent file can start empty.
      if (requireReadable && (error as NodeJS.ErrnoException).code === "ENOENT" && !lstatSync(file, { throwIfNoEntry: false })) return {};
    }
    if (requireReadable) throw new StoreError(file, "could not read a valid settings object");
    return {};
  }

  /** Sets one key of bot.json, keeping every other key as it was. */
  saveSetting(key: string, value: unknown) {
    const settings = this.loadSettings(true);
    if (value === undefined) delete settings[key];
    else settings[key] = value;
    writeFileAtomic(this.path("bot.json"), JSON.stringify(settings));
  }

  loadAlwaysAllowed(): string[] {
    const value = this.loadSettings().alwaysAllowed;
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  }

  loadUnread(): number {
    const value = this.loadSettings().unread;
    return typeof value === "number" && value >= 0 ? Math.floor(value) : 0;
  }

  /** The model 1.x saved for it ("haiku", "sonnet", "opus"), if any. */
  loadModel(): string | null {
    const value = this.loadSettings().model;
    return typeof value === "string" && /^[a-z0-9.-]+$/i.test(value) ? value : null;
  }

  /** A list file kept as it is (subagents.json, tasks.json, …): its entries, or [] when missing. */
  loadList(name: ChatFile): unknown[] {
    if (name === "subagents.json") {
      try { return this.subagents.load(); }
      catch (error) { throw error instanceof StoreError ? error : new StoreError(this.path(name), (error as Error).message); }
    }
    const value = readJSON(this.path(name));
    // subagents-progress.json belonged to an unreleased incompatible implementation.
    // It is not authoritative and is deliberately never read or removed: even malformed
    // leftovers must not hide a valid checkpoint or trigger Bot's empty-list fallback.
    return Array.isArray(value) ? value : [];
  }

  /** Other lists replace their file; the subagents are the index (their staged steps are appended first). */
  saveList(name: ChatFile, list: unknown[]) {
    if (name === "subagents.json") this.commitSubagents(list);
    else writeFileAtomic(this.path(name), JSON.stringify(list));
  }

  /** A subagent's step or run boundary, appended to its file at the next commit. */
  stageSubagentLine(id: string, line: SubagentLine): void { this.subagents.stage(id, line); }

  /** Appends the staged lines and rewrites the (small) index when an entry changed. Only `changedIds` are re-encoded. */
  commitSubagents(list: unknown[], changedIds?: ReadonlySet<string>): void {
    this.subagents.commit(list as Record<string, unknown>[], changedIds);
  }

  /** One subagent's steps and earlier runs, read from its file. */
  readSubagentSteps(id: string): SubagentHistory { return this.subagents.readSteps(id); }

  loadHead(): HeadState | null {
    try {
      const value = readJSON(this.path("head.json")) as Partial<HeadState> | undefined;
      if (value && typeof value.sessionId === "string" && typeof value.started === "boolean") return { sessionId: value.sessionId, started: value.started, ...HeadToolStamp.parse(value), ...(typeof value.promptHash === "string" ? { promptHash: value.promptHash } : {}), ...(typeof value.lastModelAt === "number" && Number.isFinite(value.lastModelAt) ? { lastModelAt: value.lastModelAt } : {}),
        ...(Number.isSafeInteger(value.contextTokens) && value.contextTokens! >= 0 ? { contextTokens: value.contextTokens } : {}) };
    } catch { /* a new session then */ }
    return null;
  }

  saveHead(state: HeadState) {
    writeFileAtomic(this.path("head.json"), JSON.stringify(state));
  }
}

/** `new BotStore(folder)` keeps meaning the 2.x file store, so every 2.x caller stays as it was. */
export const BotStore = FileBotStore;
