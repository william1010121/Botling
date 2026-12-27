// What the window shows before botlingd answers: the bot list and the last shown chat, read from the files the
// server already keeps (projects.json and each bot's exported chat.json, src/server/exports). Read only, and no
// chat content is written anywhere; the one file written here holds bot ids. The answer is marked `offline`, so
// the page holds sending until a live snapshot replaces it.
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BotView, MessageView } from "../contract";
import { messageView } from "../core/bot/view-functions";
import { savedLanguage } from "../core/prompts";
import { settingsView, type RawSettings } from "../core/settings";
import { isChatRecord, isProjectRecord, swiftDateISO } from "../core/store/records";
import { Layout, mainProfile, projectProfile, type BotProfile } from "../core/store/workspace";
import type { Snapshot } from "./adapter-types";

/** The newest lines of the shown chat: more than a screenful, and quick to draw. */
export const OFFLINE_LINES = 60;
const MAX_CHAT_BYTES = 64 * 1024 * 1024;
const MAX_LIST_BYTES = 8 * 1024 * 1024;
const TAIL_BYTES = 16 * 1024;
const BOT_ID = /^[A-Za-z0-9-]{1,64}$/;
const MAINTAINER_NAME = "Maintainer";

/** Ids only: the chat on screen last, and which two rows projects.json does not hold. Without it there is no cached
 * view: the server's main bot id is its own, and a guessed one would be replaced on attach, hiding a typed draft. */
export interface LastShown { botId: string; mainId?: string; maintainerId?: string }

export interface OfflineSource {
  /** Null: nothing to show (no launch has reached the server yet, unreadable files); the page then waits for it. */
  snapshot(botId?: string): Snapshot | null;
  remember(value: LastShown): void;
}

/** A file another party can change (CS-17): one descriptor, a regular file, capped. Null when it cannot be read. */
function readJSONFile(path: string, cap: number): unknown {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > cap) return null;
    return JSON.parse(readFileSync(fd, "utf8"));
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

const idField = (value: unknown): string | undefined => typeof value === "string" && BOT_ID.test(value) ? value : undefined;

/** Where the shell goes by the window's language before settings arrive. */
function languageOf(settings: unknown, system: string): "en" | "zh-Hant" {
  const saved = savedLanguage((settings as { languageChoice?: unknown } | null)?.languageChoice);
  if (saved) return saved;
  return /^zh-(Hant|TW|HK|MO)/i.test(system.split(",")[0] ?? "") ? "zh-Hant" : "en";
}

/** A stored line as it can be shown without a server: nothing on it can be picked, approved or shown as running. */
function staticLine(value: unknown): MessageView[] {
  if (!isChatRecord(value)) return [];
  try {
    const { choices: _choices, chosen: _chosen, answer: _answer, questions: _questions, picks: _picks, approval: _approval, state, backgroundTasks: _tasks, ...line } = messageView(value);
    // The reply under way has nothing to read yet: no empty bubble.
    if (state === "streaming" && !line.text.trim() && !line.attachments?.length) return [];
    // A step saved unfinished would turn like one at work.
    if (line.steps) line.steps = line.steps.map((step) => ({ ...step, done: true }));
    return [line];
  } catch {
    return [];
  }
}

/** The newest line's time, as the live list orders by it, read from the end of the file only (there are many bots). */
function lastActivity(profile: BotProfile): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(`${profile.storeDir}/chat.json`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const tail = Buffer.alloc(Math.min(stat.size, TAIL_BYTES));
    const text = tail.toString("utf8", 0, readSync(fd, tail, 0, tail.length, stat.size - tail.length));
    // A key has bare quotes; the same words inside a line's text are escaped.
    const date = [...text.matchAll(/"date":(\d+(?:\.\d+)?)/g)].at(-1)?.[1];
    return date ? swiftDateISO(Number(date)) : stat.mtime.toISOString();
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function row(profile: BotProfile, maintainer: boolean): BotView {
  return {
    id: profile.id, name: profile.name.slice(0, 200), role: profile.role, avatar: profile.avatar.slice(0, 40), folder: profile.folder.slice(0, 4_000),
    phase: "asleep", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: profile.job?.slice(0, 4_000) ?? null,
    subagentRows: [], lastActivity: lastActivity(profile),
    ...(profile.parent ? { parent: profile.parent } : {}),
    ...(profile.ephemeral ? { ephemeral: true as const } : {}),
    ...(maintainer ? { maintainer: true as const } : {}),
  };
}

export function offlineSource(serverDir: string, stateFile: string, systemLanguages = ""): OfflineSource {
  let written = "";
  const lastShown = (): LastShown | null => {
    const value = readJSONFile(stateFile, 4_096) as Partial<LastShown> | null;
    const botId = idField(value?.botId);
    return botId ? { botId, mainId: idField(value?.mainId), maintainerId: idField(value?.maintainerId) } : null;
  };
  return {
    remember(value) {
      const text = JSON.stringify(value);
      if (text === written) return;
      try { writeFileSync(stateFile, text, { mode: 0o600 }); written = text; } catch { /* best effort: the next launch picks the newest chat */ }
    },
    snapshot(botId) {
      try {
        const projects = readJSONFile(Layout.projectsFile(serverDir), MAX_LIST_BYTES);
        const last = lastShown();
        if (!Array.isArray(projects) || !last?.mainId) return null;
        const main = mainProfile(serverDir, last.mainId);
        const profiles = [main, ...projects.filter(isProjectRecord)
          .filter((project) => BOT_ID.test(project.id) && !project.retired)
          .map((project) => projectProfile(serverDir, project))];
        const maintainerId = last.maintainerId;
        if (maintainerId && !profiles.some((profile) => profile.id === maintainerId)) {
          // As core/maintainer.ts makes it.
          profiles.push({ ...main, id: maintainerId, name: MAINTAINER_NAME, role: "manager", avatar: "diamond", storeDir: Layout.bot(serverDir, maintainerId), folder: join(serverDir, "plugins") });
        }
        const bots = profiles.map((profile) => row(profile, profile.id === maintainerId));
        const wanted = botId ?? last.botId;
        const newest = () => [...bots].filter((bot) => !bot.parent).sort((a, b) => (b.lastActivity ?? "").localeCompare(a.lastActivity ?? ""))[0]?.id;
        const chatId = wanted && profiles.some((profile) => profile.id === wanted) ? wanted : botId ? undefined : newest();
        const shown = profiles.find((profile) => profile.id === chatId);
        if (!shown) return null;
        const records = readJSONFile(`${shown.storeDir}/chat.json`, MAX_CHAT_BYTES);
        if (!Array.isArray(records)) return null;
        const messages = records.slice(-OFFLINE_LINES).flatMap(staticLine);
        // The settings too: without them the window draws the default look, and the whole page changes when the server answers.
        const saved = readJSONFile(Layout.settings(serverDir), MAX_LIST_BYTES);
        const raw = saved && typeof saved === "object" && !Array.isArray(saved) ? saved as RawSettings : {};
        const lang = languageOf(raw, systemLanguages);
        return {
          epoch: "offline", seq: 0, bots, imported: null, components: {},
          chat: { botId: shown.id, messages, running: null, live: [], runs: [], heads: null },
          settings: settingsView(raw, lang),
          offline: { lang },
        };
      } catch {
        return null;
      }
    },
  };
}
