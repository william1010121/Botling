// app_archive_search (2026-12-18, the user's "做 1＋2＋3"): a head searches its own chat archive, one Markdown file a month
// (briefing.ts `archiveLine`, "[2026-12-15 10:02] User: …" blocks), on every engine. Codex's app_read stops at 1 MiB and
// Antigravity reads by line range, so neither could find an old passage itself (.bot/artifacts/archive-lookup/report.md).
// Plain text, no index: a 6 MB month is read and split in tens of milliseconds.
//
// Ranking (2026-12-18, the user's "先做第一階段 BM25 排名"; .bot/artifacts/archive-search-research/report.md): a message with
// any query word counts, ranked by BM25 over the messages in scope; English and other Latin words count whole (lowercase,
// "sleep-edf" also as "sleep" and "edf"), Chinese and Japanese by character pairs, so no segmenter is needed. Equal scores:
// newest first. "All words of a phrasing, newest first" found the right message in the top 5 for 7% of 42 labelled cases,
// this for 67%. Each query word's own count is always given, so the caller sees which word was too common or absent.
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
/** BM25's usual constants (as in the bench, bench/archive-search on branch bot/archive-search-bench). */
const K1 = 1.2;
const B = 0.75;
const CJK_CHARS = "\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af";
const CJK = new RegExp(`[${CJK_CHARS}]`);
/** A letter, digit or _ that is not CJK, so "OFTTA候選" splits into "oftta" and "候選" (review fdab8144). */
const WORD_CHAR = `[[\\p{L}\\p{N}_]--[${CJK_CHARS}]]`;
const TOKEN_RUN = new RegExp(`[${CJK_CHARS}]+|${WORD_CHAR}(?:${WORD_CHAR}|[.\\-])*${WORD_CHAR}|${WORD_CHAR}`, "gv");
/** A message's length: its CJK characters and its Latin words. */
const TOKEN_COUNT = new RegExp(`[${CJK_CHARS}]|${WORD_CHAR}+`, "gv");
/** The most distinct tokens one query is scanned for (each is a pass over every message in scope); the rest are named in note. */
export const ARCHIVE_QUERY_TOKENS = 64;

interface Message { stamp: string; who: string; text: string }
/** A message with at least one query token: its place in time (for ties), its length in tokens and each token's count. */
interface Hit { message: Message; seq: number; length: number; counts: Uint16Array }
export interface ArchiveSearchResult {
  order: "best match first (ties: newest first)" | "oldest first";
  /** How many messages matched in all (recent: how many are given). */
  matches: number;
  shown: number;
  /** The messages as the archive has them, "[date time] Who: text", a blank line between. */
  messages: string;
  /** What was left out, and why. */
  cut?: string;
  note?: string;
  /** For a query: each of its words (lowercase, split at spaces) and how many messages in scope it matched (Chinese: by any of its character pairs). */
  words?: Record<string, number>;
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
  const take = recent ?? limit ?? ARCHIVE_DEFAULT_LIMIT;
  const months = archiveMonths(folder).filter((month) => !((since && month < since.slice(0, 7)) || (until && month > until.slice(0, 7))));
  const ranked = terms ? rankArchive(folder!, months, terms, inScope) : undefined;
  const found = ranked ? ranked.found.slice(0, take) : lastMessages(folder, months, inScope, recent!);
  const total = ranked ? ranked.found.length : found.length;

  const shown: string[] = [];
  let bytes = 0;
  let sizeCut = 0;
  // Best first for a search; for recent the newest are kept when the size cap cuts, so it is filled from the end.
  const order = recent !== undefined ? [...found].reverse() : found;
  for (const message of order) {
    const piece = clip(message.text, ranked?.rarestFirst);
    const size = Buffer.byteLength(JSON.stringify(piece)) - 2 + 4;
    if (bytes + size > ARCHIVE_OUTPUT_BYTES) { sizeCut = order.length - shown.length; break; }
    shown.push(piece);
    bytes += size;
  }
  if (recent !== undefined) shown.reverse();

  const result: ArchiveSearchResult = {
    order: recent !== undefined ? "oldest first" : "best match first (ties: newest first)", matches: recent !== undefined ? shown.length + sizeCut : total,
    shown: shown.length, messages: shown.join("\n\n"),
  };
  const cuts: string[] = [];
  const kind = recent !== undefined ? "older" : "lower-ranked";
  if (sizeCut) cuts.push(`${sizeCut} ${kind} message${sizeCut === 1 ? "" : "s"} left out at the size cap (about ${ARCHIVE_OUTPUT_BYTES / 1024} KB)`);
  const overLimit = total - found.length;
  if (overLimit > 0) cuts.push(`${overLimit} ${kind} match${overLimit === 1 ? "" : "es"} past limit ${take}`);
  if (cuts.length) result.cut = `${cuts.join("; ")}. Narrow it with since, until, who or other words${recent === undefined ? ", or raise limit" : ""}.`;
  if (ranked) result.words = Object.fromEntries(ranked.words);
  const notes: string[] = [];
  if (ranked?.dropped) notes.push(`The query had too many words: only its first ${ARCHIVE_QUERY_TOKENS} were searched, ${ranked.dropped} more were not. Give fewer.`);
  if (!total) notes.push(!archiveMonths(folder).length ? "Your chat archive is empty."
    : "Nothing matched. Try other words (several at once, other spellings, both languages) or a wider since/until.");
  if (notes.length) result.note = notes.join(" ");
  return result;
}

/** The last `count` messages in scope, newest month first, returned oldest first. */
function lastMessages(folder: string | null, months: string[], inScope: (message: Message) => boolean, count: number): Message[] {
  const found: Message[] = [];
  for (const month of months) {
    const text = readMonth(join(folder!, `${month}.md`));
    if (text === null) continue;
    const messages = split(text);
    for (let at = messages.length - 1; at >= 0 && found.length < count; at--) if (inScope(messages[at]!)) found.push(messages[at]!);
    if (found.length >= count) break;
  }
  return found.reverse();
}

/**
 * Every message in scope with a query token, best BM25 score first (equal: newest first). Only those messages are kept;
 * the rest add to the count and the average length and are dropped month by month.
 */
function rankArchive(folder: string, months: string[], terms: string[], inScope: (message: Message) => boolean) {
  const allTokens = [...new Set(terms.flatMap(tokenize))];
  const tokens = allTokens.slice(0, ARCHIVE_QUERY_TOKENS);
  const words = [...new Set(terms.flatMap((term) => term.split(/\s+/)))];
  // Each word's count is of the messages its own tokens matched (for Chinese, any of its character pairs), as ranked.
  const wordTokens = words.map((word) => [...new Set(tokenize(word))].map((token) => tokens.indexOf(token)).filter((t) => t >= 0));
  const wordHits = new Array<number>(words.length).fill(0);
  const df = new Array<number>(tokens.length).fill(0);
  const hits: Hit[] = [];
  let n = 0;
  let lengths = 0;
  let seq = 0;
  for (const month of [...months].reverse()) {
    const text = readMonth(join(folder, `${month}.md`));
    if (text === null) continue;
    for (const message of split(text)) {
      seq++;
      if (!inScope(message)) continue;
      const lower = message.text.normalize("NFKC").toLowerCase();
      const length = lower.match(TOKEN_COUNT)?.length ?? 0;
      n++;
      lengths += length;
      let counts: Uint16Array | null = null;
      for (let t = 0; t < tokens.length; t++) {
        const token = tokens[t]!;
        let at = lower.indexOf(token);
        if (at < 0) continue;
        let c = 0;
        while (at >= 0 && c < 1000) { c++; at = lower.indexOf(token, at + token.length); }
        (counts ??= new Uint16Array(tokens.length))[t] = c;
        df[t]!++;
      }
      if (!counts) continue;
      for (let w = 0; w < words.length; w++) if (wordTokens[w]!.some((t) => counts![t])) wordHits[w]!++;
      hits.push({ message, seq, length, counts });
    }
  }
  const idf = df.map((d) => Math.log(1 + (n - d + 0.5) / (d + 0.5)));
  const average = lengths / Math.max(1, n);
  const score = (hit: Hit) => {
    let sum = 0;
    for (let t = 0; t < tokens.length; t++) {
      const f = hit.counts[t]!;
      if (f) sum += idf[t]! * (f * (K1 + 1)) / (f + K1 * (1 - B + B * hit.length / average));
    }
    return sum;
  };
  const scored = hits.map((hit) => ({ hit, score: score(hit) }));
  scored.sort((a, b) => b.score - a.score || b.hit.seq - a.hit.seq);
  const rarestFirst = tokens.map((token, t) => ({ token, idf: idf[t]! })).sort((a, b) => b.idf - a.idf).map(({ token }) => token);
  return { found: scored.map(({ hit }) => hit.message), words: words.map((word, w) => [word, wordHits[w]!] as const), rarestFirst,
    dropped: allTokens.length - tokens.length };
}

/** A query's tokens: Latin words whole (and "sleep-edf" also as its parts), runs of CJK characters as pairs (a lone one as itself). */
function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const run of text.toLowerCase().match(TOKEN_RUN) ?? []) {
    if (CJK.test(run[0]!)) {
      const chars = Array.from(run);
      if (chars.length === 1) out.push(chars[0]!);
      else for (let at = 0; at + 1 < chars.length; at++) out.push(chars[at]! + chars[at + 1]!);
    } else {
      out.push(run);
      if (/[.-]/.test(run)) for (const part of run.split(/[.-]+/)) if (part) out.push(part);
    }
  }
  return out;
}

function queryTerms(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || list.some((term) => typeof term !== "string")) throw new Error("query is a list of words or phrasings (or one).");
  const terms = [...new Set((list as string[]).map((term) => term.normalize("NFKC").trim().toLowerCase()).filter(Boolean))];
  if (!terms.length) return undefined;
  if (terms.length > QUERY_TERMS || terms.some((term) => term.length > QUERY_LENGTH)) throw new Error(`query takes at most ${QUERY_TERMS} phrasings of up to ${QUERY_LENGTH} characters.`);
  return terms;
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
function archiveMonths(folder: string | null): string[] {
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

/** A message as shown: whole, or past ARCHIVE_MESSAGE_CHARS the part around its rarest matched token (`rarestFirst`), marked. */
function clip(text: string, rarestFirst: string[] | undefined): string {
  if (text.length <= ARCHIVE_MESSAGE_CHARS) return text;
  const chars = Array.from(text);
  if (chars.length <= ARCHIVE_MESSAGE_CHARS) return text;
  const lower = text.toLowerCase();
  const hit = rarestFirst?.map((token) => lower.indexOf(token)).find((at) => at >= 0) ?? 0;
  // The match's place in characters (code points), not UTF-16 units.
  const at = Number.isFinite(hit) && hit > 0 ? Array.from(text.slice(0, hit)).length : 0;
  const from = Math.max(0, Math.min(at - Math.floor(ARCHIVE_MESSAGE_CHARS / 3), chars.length - ARCHIVE_MESSAGE_CHARS));
  const firstLine = from > 0 ? `${text.slice(0, text.indexOf(": ") + 2)}… ` : "";
  const part = chars.slice(from, from + ARCHIVE_MESSAGE_CHARS).join("");
  const after = from + ARCHIVE_MESSAGE_CHARS < chars.length ? " …" : "";
  return `${firstLine}${part}${after} [shown in part: ${chars.length} characters in all]`;
}
