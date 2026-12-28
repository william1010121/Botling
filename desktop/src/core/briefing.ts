// What a bot is told besides the system prompt, ported from the Swift `Bot` and
// `ReactionContext` (Bot.swift, MessageReactions.swift) so a 2.0 bot hears what a 1.x bot hears:
// - the wake-up's recent lines (`Bot.recentChat`): a new session remembers nothing but memory.md;
// - the chat archive, one markdown file a month (`Bot.archiveEntry`, `Bot.archive`), which a head
//   Greps (Claude) or searches with app_archive_search (Codex, Antigravity; app-tools/archive-search.ts);
// - reactions (`ReactionContext.intro` once a session, then `update` with what changed).
// test/unit/prompts.test.ts compares these with strings the Swift code wrote.
import { messageIdNote, reactionsChangedNote, reactionsIntroNote, historicalChatNote, recentChatNote, subagentUnsaid } from "./prompt-arch/notes";
import { appendFileSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MEMORY_LIMIT } from "./prompt-arch/words";
import { swiftJSON } from "./swift-json";
import { answerSummary, savedPicks, savedQuestions, type Question } from "./questions";
import { fromSwiftDate, HISTORY_LIMIT, type ChatRecord, type ReactionRecord, type Role } from "./store/records";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Swift's `String.count`: characters, not UTF-16 units. */
export const characterCount = (text: string) => { let n = 0; for (const _ of segmenter.segment(text)) n++; return n; };
/** Swift's `String(text.prefix(n))`. */
export function characterPrefix(text: string, n: number): string {
  if (text.length <= n) return text; // Fewer UTF-16 units than n: fewer characters too.
  let out = "";
  let count = 0;
  for (const { segment } of segmenter.segment(text)) {
    if (count++ >= n) break;
    out += segment;
  }
  return out;
}
/** `trimmingCharacters(in: .whitespacesAndNewlines)`. */
export const trimmed = (text: string) => text.replace(/^[\s\u0085]+|[\s\u0085]+$/g, "");

/** `Bot.speaker(_ role:)`: who said a line, as the bot reads it. */
export function speaker(role: Role): string {
  switch (role) {
    case "user": return "User";
    case "bot": return "You";
    case "relay": return "Handed to you";
    case "notice": return "App notice";
    case "divider": return "—";
    case "error": return "Error";
  }
}

const filePath = (url: string) => { try { return url.startsWith("file:") ? fileURLToPath(url) : url; } catch { return url; } };

export interface Clock {
  /** IANA zone; the process's own when left out. */
  timeZone?: string;
  /** BCP 47; the process's own when left out. */
  locale?: string;
  /** Force a 12- or 24-hour clock (Swift follows the region's choice). */
  hour12?: boolean;
}

/**
 * `date.formatted(.dateTime.month(.twoDigits).day(.twoDigits).hour(.twoDigits(amPM: .omitted)).minute(.twoDigits))`:
 * month and day in the locale's order, the hour without am/pm ("24/10, 01:05" in en-GB with a 12-hour clock).
 */
export function shortStamp(swiftDate: number, clock: Clock = {}): string {
  const format = new Intl.DateTimeFormat(clock.locale, {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: clock.timeZone,
    ...(clock.hour12 === undefined ? {} : { hour12: clock.hour12 }),
  });
  const parts = format.formatToParts(new Date(fromSwiftDate(swiftDate)));
  const kept: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.type === "dayPeriod") continue;
    // The space next to an am/pm that was left out goes with it.
    if (part.type === "literal" && (parts[i + 1]?.type === "dayPeriod" || parts[i - 1]?.type === "dayPeriod") && /^\s+$/.test(part.value)) continue;
    kept.push(part.value);
  }
  return kept.join("").trim();
}

/** "2025-10-24 13:05" in the zone (the archive's stamp). */
function longStamp(swiftDate: number, timeZone?: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone,
  }).formatToParts(new Date(fromSwiftDate(swiftDate))).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

/** The archive file's month, "2025-10". */
export function archiveMonth(swiftDate: number, timeZone?: string): string {
  return longStamp(swiftDate, timeZone).slice(0, 7);
}

/** `Bot.recentLines`: how many of the chat's last lines a wake-up brings along, and how long each may be. */
export const RECENT_LINES = 20;
export const RECENT_LINE_LENGTH = 600;
/** An older reply of a bot's, its open questions and the latest exchange aside: enough to say what it was about. */
export const RECENT_OLD_REPLY_LENGTH = 200;
/** An attached chart's own line: its id means nothing to a head reading the chat back. */
const RENDER_LINE = /^[ \t]*<render\s+id="[^"\n]*"\s*\/>[ \t]*(?:\r?\n|$)/gm;

/** A question of this line still waits for the user. */
function openQuestion(record: ChatRecord): boolean {
  const group = savedQuestions(record.questions);
  if (group) return !savedPicks(group, record.picks) && record.answer == null;
  return !!record.choices?.length && typeof record.chosen !== "number" && record.answer == null;
}

/** memory.md past `MEMORY_LIMIT`, or null (also for no file, or one that is not a regular file). Reads only. */
export function memoryOversize(file: string): { bytes: number; lines: number } | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return null;
    const content = readFileSync(fd);
    let lines = content.length && content[content.length - 1] !== 10 ? 1 : 0;
    for (const byte of content) if (byte === 10) lines++;
    return content.length > MEMORY_LIMIT.bytes || lines > MEMORY_LIMIT.lines ? { bytes: content.length, lines } : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** `Bot.recentChat(leavingOut:)`: the chat's last lines for a bot that just woke up; empty in a new chat. */
/** `Bot.speaker(_:head:)`: who said a line as `head` (the head being told) reads it, in a bot with two heads. */
export function headSpeaker(record: ChatRecord, head: "claude" | "codex" | "agy"): string {
  const name = (engine: string) => (engine === "agy" ? "Antigravity" : engine === "claude" ? "Claude" : engine === "codex" ? "Codex" : engine);
  if (record.role === "bot") {
    return record.engine && record.engine !== head && (record.engine === "agy" || record.engine === "claude" || record.engine === "codex") ? name(record.engine) : speaker("bot");
  }
  if (record.role === "user") return record.to && record.to !== "both" && (record.to === "agy" || record.to === "claude" || record.to === "codex") ? `User (to ${name(record.to)} only)` : speaker("user");
  return speaker(record.role);
}

/** A question group in one line: "questions: 1. Which database? (Postgres / SQLite); 2. … (several: …)". */
function groupOptions(questions: Question[]): string {
  return `questions: ${questions.map((question, index) => `${index + 1}. ${question.question || "?"} (${question.multiple ? "several: " : ""}${question.options.map((option) => option.label).join(" / ")})`).join("; ")}`;
}

/**
 * `tail`: keep only the last this many characters of the lines (a Codex or Antigravity wake's history), so the note's own words
 * before them are never cut.
 */
export function recentChat(records: ChatRecord[], options: Clock & { archive: string | null; leavingOut?: string | null; head?: "claude" | "codex" | "agy" | null; tail?: number; grep?: boolean }): string {
  const kept = records.filter((record) => record.id !== options.leavingOut).slice(-RECENT_LINES);
  // The latest exchange is kept as the user's own lines are: their last line, the reply to it, and the bot's last word.
  const asked = kept.map((record) => (record.role === "user" && (trimmed(record.text) || record.attachments?.length) ? "user" : "")).lastIndexOf("user");
  const reply = kept.findIndex((record, index) => index > asked && record.role === "bot");
  const last = kept.map((record) => record.role).lastIndexOf("bot");
  const lines = kept.flatMap((record, index) => {
    let text = trimmed(record.role === "bot" ? record.text.replace(RENDER_LINE, "") : record.text);
    const older = record.role === "bot" && asked >= 0 && index !== reply && index !== last && !openQuestion(record);
    const limit = older ? RECENT_OLD_REPLY_LENGTH : RECENT_LINE_LENGTH;
    if (characterCount(text) > limit) text = `${characterPrefix(text, limit)}…`;
    if (record.attachments?.length) text += `${text ? " " : ""}(files: ${record.attachments.map((file) => filePath(file.url)).join(", ")})`;
    const group = savedQuestions(record.questions);
    if (group) {
      const picks = savedPicks(group, record.picks);
      const answered = picks ? answerSummary(group, picks) : record.answer;
      text += ` [${groupOptions(group)}]${answered != null ? ` → answered: ${answered}` : " (not answered yet)"}`;
    } else if (record.choices?.length) {
      const picked = (typeof record.chosen === "number" ? record.choices[record.chosen]?.label : undefined) ?? record.answer;
      text += ` [options: ${record.choices.map((choice) => choice.label).join(" / ")}]${picked != null ? ` → picked: ${picked}` : " (not answered yet)"}`;
    }
    if (!text) return [];
    return [`[${shortStamp(record.date, options)}] ${options.head ? headSpeaker(record, options.head) : speaker(record.role)}: ${text}`];
  });
  if (!lines.length) return "";
  const all = lines.join("\n");
  const history = options.tail === undefined ? all : [...all].slice(-options.tail).join("");
  return options.archive ? recentChatNote(options.archive, history, options.grep) : historicalChatNote(history);
}

/** `Bot.archiveEntry`: "[2026-10-20 13:16] User: …", with files and options; nil for a blank line. */
type ArchiveSpeakerName = (id: string) => string | null;

export function archiveEntry(record: ChatRecord, { timeZone, speakerName }: { timeZone?: string; speakerName?: ArchiveSpeakerName } = {}): string | null {
  let text = trimmed(record.text);
  if (record.attachments?.length) text += `${text ? " " : ""}(files: ${record.attachments.map((file) => filePath(file.url)).join(", ")})`;
  const group = savedQuestions(record.questions);
  if (group) text += ` [${groupOptions(group)}]`;
  else if (record.choices?.length) text += ` [options: ${record.choices.map((choice) => choice.label).join(" / ")}]`;
  if (record.interrupted === true && text) text += " (interrupted)";
  if (!text) return null;
  // Feedback carries a transcript in its body. Quote it so its timestamps cannot read as top-level entries.
  if (record.feedback) text = text.replaceAll("\n", "\n> ");
  return `[${longStamp(record.date, timeZone)}] ${archiveSpeaker(record, speakerName)}: ${text}`;
}

/**
 * Who said an archived line: a reply names its head ("You (Claude)"), so a reader of a two-head bot's archive tells the
 * heads apart (Math, 2026-11-06: Claude's rounds were archived as "You:", like Antigravity's own). No engine: "You".
 */
function archiveSpeaker(record: ChatRecord, speakerName?: ArchiveSpeakerName): string {
  const names: Record<string, string> = { claude: "Claude", codex: "Codex", agy: "Antigravity" };
  const name = record.role === "bot" && record.engine ? names[record.engine] : undefined;
  const source = record.role === "bot" && record.sourceID ? speakerName?.(record.sourceID) || "Guest bot" : speaker(record.role);
  return name ? `${source} (${name})` : source;
}

/** Adds a line to this month's archive file (`Bot.archive`). */
export function archiveLine(folder: string | null, record: ChatRecord, speakerName?: ArchiveSpeakerName) {
  if (!folder) return;
  const entry = archiveEntry(record, { speakerName });
  if (!entry) return;
  try {
    mkdirSync(folder, { recursive: true });
    appendFileSync(join(folder, `${archiveMonth(record.date)}.md`), `${entry}\n\n`);
  } catch { /* The archive is a convenience for the bot; a chat line is never lost for it. */ }
}

/** `Bot.archiveAll`: a chat from before the archive, written once, a file per month. */
export function archiveAll(folder: string | null, records: ChatRecord[], speakerName?: ArchiveSpeakerName) {
  if (!folder || existsSync(folder)) return;
  const months = new Map<string, string[]>();
  for (const record of records) {
    const entry = archiveEntry(record, { speakerName });
    if (!entry) continue;
    const month = archiveMonth(record.date);
    months.set(month, [...(months.get(month) ?? []), entry]);
  }
  try {
    mkdirSync(folder, { recursive: true });
    for (const [month, entries] of months) writeFileSync(join(folder, `${month}.md`), entries.map((entry) => `${entry}\n\n`).join(""));
  } catch { /* As above. */ }
}

// ---------------------------------------------------------------------------------------------
// Reactions (`ReactionContext`)

export const REACTION_PALETTE = ["👍", "❤️", "😂", "🎉", "🤔", "👀"];
export type SeenReactions = Record<string, ReactionRecord[]>;

const retained = (records: ChatRecord[]) => records.slice(-HISTORY_LIMIT).filter((record) => record.role !== "divider");
const reactionsOf = (record: ChatRecord) => (Array.isArray(record.reactions) ? record.reactions : []);
const sameReactions = (a: ReactionRecord[], b: ReactionRecord[]) => a.length === b.length && a.every((r, i) => r.emoji === b[i]!.emoji && r.actor === b[i]!.actor);

function row(record: ChatRecord, excerpt: number, emptyReactions: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = { message_id: record.id, speaker: record.role, excerpt: characterPrefix(record.text, excerpt) };
  const reactions = reactionsOf(record);
  if (emptyReactions || reactions.length) out.reactions = reactions.map((r) => ({ emoji: r.emoji, actor: r.actor }));
  return out;
}

const idLine = (id: string | null | undefined) => (id ? messageIdNote(id) : "");

export function seenReactions(records: ChatRecord[]): SeenReactions {
  const seen: SeenReactions = {};
  for (const record of retained(records)) seen[record.id] = reactionsOf(record);
  return seen;
}

/** A new session's first message: how to react, the newest lines' ids, and every line with reactions. */
export function reactionIntro(records: ChatRecord[], current: string | null | undefined): string {
  const lines = retained(records);
  const recent = new Set(lines.slice(-5).map((record) => record.id));
  const rows = lines.filter((record) => recent.has(record.id) || reactionsOf(record).length > 0).map((record) => row(record, 40, false));
  const text = reactionsIntroNote(swiftJSON(rows));
  return [text, idLine(current)].filter(Boolean).join("\n");
}

/** A later message in the same session: its id, and only the lines whose reactions changed. */
export function reactionUpdate(records: ChatRecord[], seen: SeenReactions, current: string | null | undefined): string {
  const changed = retained(records).filter((record) => !sameReactions(reactionsOf(record), seen[record.id] ?? []));
  const parts = [idLine(current)];
  if (changed.length) {
    parts.push(reactionsChangedNote(swiftJSON(changed.map((record) => row(record, 60, true)))));
  }
  return parts.filter(Boolean).join("\n");
}

/** `ReactionContext.applying`: its own change is not news to the head's session. */
export function applyingReaction(seen: SeenReactions, messageId: string, emoji: string, present: boolean, actor: string): SeenReactions {
  const reactions = seen[messageId];
  if (!reactions) return seen;
  const next = reactions.filter((r) => !(r.emoji === emoji && r.actor === actor));
  if (present) next.push({ emoji, actor });
  next.sort(compareReactions);
  return { ...seen, [messageId]: next };
}

export const compareReactions = (a: ReactionRecord, b: ReactionRecord) =>
  a.emoji < b.emoji ? -1 : a.emoji > b.emoji ? 1 : a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : 0;

/** `Bot.reportNote`: a finished subagent's result went unsaid (the bot answered with <no-reply/>). */
export function reportNote(subagents: { description: string; status: string }[]): string {
  const names = subagents.map((subagent) => `"${subagent.description}" (${subagent.status})`).join(", ");
  return subagentUnsaid(names);
}
