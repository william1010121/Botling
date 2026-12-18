// app_archive_search (2026-12-18, the user's "做 1＋2＋3"): a head searches its own chat archive, one Markdown file a month
// (briefing.ts `archiveLine`, "[2026-12-15 10:02] User: …" blocks), on every engine. Codex's app_read stops at 1 MiB and
// Antigravity reads by line range, so neither could find an old passage itself (.bot/artifacts/archive-lookup/report.md).
// Plain text, no index: a 6 MB month is read and split in tens of milliseconds.
//
// Scope: the folder the caller passes, the calling bot's own archive (`profilePaths(profile).archive`); there is no path
// argument. Only its "YYYY-MM.md" files are read, each through one descriptor opened without following a link and checked
// to be a regular file (CS-17); a linked archive folder reads as empty.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const ARCHIVE_SEARCH_TOOL = "app_archive_search";
/** The most a result carries: its messages counted as JSON-escaped UTF-8 (about 8k tokens of Chinese, 7k of English). */
export const ARCHIVE_OUTPUT_BYTES = 24 * 1024;
/** A longer message is shown in part: around its first match, or its start. */
export const ARCHIVE_MESSAGE_CHARS = 3000;
export const ARCHIVE_DEFAULT_LIMIT = 10;
export const ARCHIVE_MAX_LIMIT = 50;
const QUERY_TERMS = 10;
const QUERY_LENGTH = 200;
const MONTH_FILE = /^\d{4}-\d{2}\.md$/;
const FILE_BYTES = 64 * 1024 * 1024;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
/** A message's first line: "[date time] Who: ". */
const HEAD = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\] (.+?): /;
const DAY = /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/;
const KEYS = new Set(["query", "since", "until", "who", "limit", "recent"]);

interface Message { stamp: string; who: string; text: string }
/** One phrasing of query: its text, and its words when it has several (a message with all of them, anywhere, also matches). */
interface Term { text: string; words: string[] }
export interface ArchiveSearchResult {
  order: "newest first" | "oldest first";
  /** How many messages matched in all (recent: how many are given). */
  matches: number;
  shown: number;
  /** The messages as the archive has them, "[date time] Who: text", a blank line between. */
  messages: string;
  /** What was left out, and why. */
  cut?: string;
  note?: string;
}

/** One app_archive_search call on `folder` (null: this bot keeps no archive). `exclude`: whole entries to leave out (the message being answered). */
export function searchArchive(folder: string | null, args: Record<string, unknown>, options: { exclude?: readonly string[] } = {}): ArchiveSearchResult {
  const unknown = Object.keys(args).filter((key) => !KEYS.has(key));
  if (unknown.length) throw new Error(`Unknown parameter ${unknown.join(", ")}: this searches only your own chat archive (query, since, until, who, limit, recent).`);
  const terms = queryTerms(args.query);
  const recent = count(args.recent, "recent");
  const limit = count(args.limit, "limit");
  if (terms && recent !== undefined) throw new Error("Give query or recent, not both.");
  if (!terms && recent === undefined) throw new Error("Give query (words to find) or recent (how many of the last messages).");
  if (recent !== undefined && limit !== undefined) throw new Error("recent is the count already; leave limit out.");
  const since = day(args.since, "since", "00:00");
  const until = day(args.until, "until", "23:59");
  const who = typeof args.who === "string" && args.who.trim() ? args.who.trim().toLowerCase() : undefined;
  if (args.who !== undefined && typeof args.who !== "string") throw new Error("who must be text, such as User or You.");
  const excluded = new Set((options.exclude ?? []).map((entry) => entry.trimEnd()));

  const inScope = (message: Message) => !excluded.has(message.text)
    && (since === undefined || message.stamp >= since) && (until === undefined || message.stamp <= until)
    && (who === undefined || message.who.toLowerCase().startsWith(who));
  // Feedback 2026-12-18: an Antigravity head sent "OFTTA 候選 資料集" as one phrasing and got nothing, though one message had
  // all three words apart. A phrasing of several words matches as a whole or by all its words; each word's own count is
  // kept for the note when nothing matched.
  const words = [...new Set((terms ?? []).flatMap((term) => term.words.length > 1 ? term.words : []))];
  const wordHits = new Map(words.map((word) => [word, 0]));
  const wanted = (message: Message) => {
    if (!inScope(message)) return false;
    if (!terms) return true;
    const lower = message.text.toLowerCase();
    for (const word of words) if (lower.includes(word)) wordHits.set(word, wordHits.get(word)! + 1);
    return terms.some((term) => lower.includes(term.text) || (term.words.length > 1 && term.words.every((word) => lower.includes(word))));
  };

  // Newest month first, newest message first in each; months outside since/until are not read.
  const found: Message[] = [];
  let total = 0;
  const take = recent ?? limit ?? ARCHIVE_DEFAULT_LIMIT;
  for (const month of months(folder)) {
    if ((since && month < since.slice(0, 7)) || (until && month > until.slice(0, 7))) continue;
    const text = readMonth(join(folder!, `${month}.md`));
    if (text === null) continue;
    const messages = split(text);
    for (let at = messages.length - 1; at >= 0; at--) {
      if (!wanted(messages[at]!)) continue;
      total++;
      if (found.length < take) found.push(messages[at]!);
    }
    if (recent !== undefined && found.length >= recent) break;
  }
  if (recent !== undefined) {
    found.reverse();
    total = found.length;
  }

  const shown: string[] = [];
  let bytes = 0;
  let sizeCut = 0;
  // Newest first for a search; for recent the newest are kept when the size cap cuts, so it is filled from the end.
  const order = recent !== undefined ? [...found].reverse() : found;
  for (const message of order) {
    const piece = clip(message.text, terms && [...terms.map((term) => term.text), ...words]);
    const size = Buffer.byteLength(JSON.stringify(piece)) - 2 + 4;
    if (bytes + size > ARCHIVE_OUTPUT_BYTES) { sizeCut = order.length - shown.length; break; }
    shown.push(piece);
    bytes += size;
  }
  if (recent !== undefined) shown.reverse();

  const result: ArchiveSearchResult = {
    order: recent !== undefined ? "oldest first" : "newest first", matches: recent !== undefined ? shown.length + sizeCut : total,
    shown: shown.length, messages: shown.join("\n\n"),
  };
  const cuts: string[] = [];
  if (sizeCut) cuts.push(`${sizeCut} older message${sizeCut === 1 ? "" : "s"} left out at the size cap (about ${ARCHIVE_OUTPUT_BYTES / 1024} KB)`);
  const overLimit = recent === undefined ? total - found.length : 0;
  if (overLimit > 0) cuts.push(`${overLimit} older match${overLimit === 1 ? "" : "es"} past limit ${take}`);
  if (cuts.length) result.cut = `${cuts.join("; ")}. Narrow it with since, until, who or other words${recent === undefined ? ", or raise limit" : ""}.`;
  if (!total) result.note = !months(folder).length ? "Your chat archive is empty."
    : words.length ? "Nothing matched. A phrasing of several words needs all of them in one message; alone: " +
      `${words.map((word) => `${JSON.stringify(word)} ${wordHits.get(word)}`).join(", ")} message(s). Give the words as separate query items, or fewer of them.`
    : "Nothing matched. Try other words (several at once) or a wider since/until.";
  return result;
}

function queryTerms(value: unknown): Term[] | undefined {
  if (value === undefined || value === null) return undefined;
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || list.some((term) => typeof term !== "string")) throw new Error("query is a list of words or phrasings (or one).");
  const terms = [...new Set((list as string[]).map((term) => term.trim().toLowerCase()).filter(Boolean))];
  if (!terms.length) return undefined;
  if (terms.length > QUERY_TERMS || terms.some((term) => term.length > QUERY_LENGTH)) throw new Error(`query takes at most ${QUERY_TERMS} phrasings of up to ${QUERY_LENGTH} characters.`);
  return terms.map((text) => ({ text, words: [...new Set(text.split(/\s+/))] }));
}

function count(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > ARCHIVE_MAX_LIMIT) throw new Error(`${name} is a whole number from 1 to ${ARCHIVE_MAX_LIMIT}.`);
  return value;
}

function day(value: unknown, name: string, time: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !DAY.test(value.trim())) throw new Error(`${name} is a date, YYYY-MM-DD (or YYYY-MM-DD HH:MM).`);
  const text = value.trim();
  return text.length === 10 ? `${text} ${time}` : text;
}

/** The archive's month files, newest first ("2026-12", …); none when the folder is missing, is not a folder, or is a link. */
function months(folder: string | null): string[] {
  if (!folder) return [];
  try {
    if (!lstatSync(folder).isDirectory()) return [];
    return readdirSync(folder).filter((name) => MONTH_FILE.test(name)).map((name) => name.slice(0, 7)).sort().reverse();
  } catch { return []; }
}

/** One month's text, read through the one descriptor that was checked; null for a link, a non-file or an unreadable file. */
function readMonth(path: string): string | null {
  let fd: number;
  try { fd = openSync(path, READ_FLAGS); } catch { return null; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > FILE_BYTES) return null;
    return readFileSync(fd, "utf8");
  } catch { return null; } finally { closeSync(fd); }
}

/** The month's messages, in the file's order: each starts on a "[date time] Who: " line after a blank line. */
function split(text: string): Message[] {
  const out: Message[] = [];
  let lines: string[] | null = null;
  let head: RegExpExecArray | null = null;
  const end = () => { if (lines && head) out.push({ stamp: head[1]!, who: head[2]!, text: lines.join("\n").trimEnd() }); };
  let blank = true;
  for (const line of text.split("\n")) {
    const start = blank ? HEAD.exec(line) : null;
    if (start) { end(); lines = [line]; head = start; }
    else lines?.push(line);
    blank = line.trim() === "";
  }
  end();
  return out;
}

/** A message as shown: whole, or past ARCHIVE_MESSAGE_CHARS the part around its first match (its start without one), marked. */
function clip(text: string, terms: string[] | undefined): string {
  if (text.length <= ARCHIVE_MESSAGE_CHARS) return text;
  const chars = Array.from(text);
  if (chars.length <= ARCHIVE_MESSAGE_CHARS) return text;
  const lower = text.toLowerCase();
  const hit = terms ? Math.min(...terms.map((term) => lower.indexOf(term)).filter((at) => at >= 0)) : 0;
  // The match's place in characters (code points), not UTF-16 units.
  const at = Number.isFinite(hit) && hit > 0 ? Array.from(text.slice(0, hit)).length : 0;
  const from = Math.max(0, Math.min(at - Math.floor(ARCHIVE_MESSAGE_CHARS / 3), chars.length - ARCHIVE_MESSAGE_CHARS));
  const firstLine = from > 0 ? `${text.slice(0, text.indexOf(": ") + 2)}… ` : "";
  const part = chars.slice(from, from + ARCHIVE_MESSAGE_CHARS).join("");
  const after = from + ARCHIVE_MESSAGE_CHARS < chars.length ? " …" : "";
  return `${firstLine}${part}${after} [shown in part: ${chars.length} characters in all]`;
}
