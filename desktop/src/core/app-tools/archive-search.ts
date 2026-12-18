// app_archive_search (user decision 2026-12-18: "改成單純 grep"): a plain grep over the calling head's own chat archive, one
// Markdown file a month (briefing.ts `archiveLine`, "[2026-12-15 10:02] User: …" blocks). Codex and Antigravity heads have no
// Grep of their own (Codex's app_read stops at 1 MiB, agy reads by line range), so they get this; a Claude head Greps the
// archive folder itself and is not given the tool (registry.ts).
//
// Scope: the folder the caller passes, the calling bot's own archive (`profilePaths(profile).archive`); there is no path
// argument. Only its "YYYY-MM.md" files are read, each through one descriptor opened without following a link and checked
// to be a regular file (CS-17); a linked archive folder reads as empty. Output is capped in lines and line length.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const ARCHIVE_SEARCH_TOOL = "app_archive_search";
/** The most matching lines one call returns. */
export const ARCHIVE_MAX_LINES = 80;
/** A longer line is cut here (characters). */
export const ARCHIVE_LINE_CHARS = 300;
export const ARCHIVE_PATTERN_LENGTH = 200;
const MONTH_FILE = /^\d{4}-\d{2}\.md$/;
const FILE_BYTES = 64 * 1024 * 1024;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const KEYS = new Set(["pattern", "regex"]);

/**
 * One app_archive_search call on `folder` (null: this bot keeps no archive): the matching lines as rg prints them,
 * "YYYY-MM.md:LINE: text", newest month first and top-down within a month. `exclude`: whole archive entries to leave out
 * (the message being answered, archived when it came in: research #7, a search found only the line just sent).
 */
export function searchArchive(folder: string | null, args: Record<string, unknown>, options: { exclude?: readonly string[] } = {}): string {
  const unknown = Object.keys(args).filter((key) => !KEYS.has(key));
  if (unknown.length) throw new Error(`Unknown parameter ${unknown.join(", ")}: this greps only your own chat archive (pattern, regex).`);
  if (typeof args.pattern !== "string" || !args.pattern || args.pattern.length > ARCHIVE_PATTERN_LENGTH) throw new Error(`pattern is text of 1 to ${ARCHIVE_PATTERN_LENGTH} characters.`);
  if (args.regex !== undefined && typeof args.regex !== "boolean") throw new Error("regex is true or false.");
  const matches = matcher(args.pattern, args.regex === true);
  const excluded = (options.exclude ?? []).map((entry) => entry.trimEnd()).filter(Boolean);

  const files = months(folder);
  if (!files.length) return "Your chat archive is empty.";
  const out: string[] = [];
  let total = 0;
  for (const file of files) {
    const text = readMonth(join(folder!, file));
    if (text === null) continue;
    const skip = skipped(text, excluded);
    const lines = text.split("\n");
    for (let at = 0; at < lines.length; at++) {
      if (skip.has(at) || !matches(lines[at]!)) continue;
      total++;
      if (out.length < ARCHIVE_MAX_LINES) out.push(`${file}:${at + 1}: ${clip(lines[at]!)}`);
    }
  }
  if (!total) return "No line matches.";
  if (total > out.length) out.push(`[${out.length} of ${total} matching lines shown; narrow the pattern to see the rest.]`);
  return out.join("\n");
}

/** Case-insensitive: a literal substring, or a JavaScript regular expression. */
function matcher(pattern: string, regex: boolean): (line: string) => boolean {
  if (!regex) {
    const lower = pattern.toLowerCase();
    return (line) => line.toLowerCase().includes(lower);
  }
  let re: RegExp;
  try { re = new RegExp(pattern, "i"); } catch (error) { throw new Error(`pattern is not a valid regular expression: ${(error as Error).message}`); }
  return (line) => re.test(line);
}

/** The line indexes of the last copy of each excluded entry in this month's text. */
function skipped(text: string, entries: readonly string[]): Set<number> {
  const out = new Set<number>();
  for (const entry of entries) {
    const at = text.lastIndexOf(entry);
    if (at < 0) continue;
    const first = text.slice(0, at).split("\n").length - 1;
    const count = entry.split("\n").length;
    for (let line = first; line < first + count; line++) out.add(line);
  }
  return out;
}

function clip(line: string): string {
  if (line.length <= ARCHIVE_LINE_CHARS) return line;
  const chars = Array.from(line);
  return chars.length <= ARCHIVE_LINE_CHARS ? line : `${chars.slice(0, ARCHIVE_LINE_CHARS).join("")}… [line cut: ${chars.length} characters]`;
}

/** The archive's month files, newest first ("2026-12.md", …); none when the folder is missing, is not a folder, or is a link. */
function months(folder: string | null): string[] {
  if (!folder) return [];
  try {
    if (!lstatSync(folder).isDirectory()) return [];
    return readdirSync(folder).filter((name) => MONTH_FILE.test(name)).sort().reverse();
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
