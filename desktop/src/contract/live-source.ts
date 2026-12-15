// A live source (core/live-sources): where a long run writes how far it got (a log, a JSON file), read by the app while a
// view shows it. A worker names it once (`ticket step … --watch "ssh:howard-32:~/runs/3537/train.log"`); the app decides
// when to read it (only while a view is visible) and how (core/live-sources/progress.ts). Pure: the tickets CLI checks a
// source with the same rules the core reads it by.

/** Bytes read from the end of a source: a log's last lines, or a small JSON file whole. */
export const LIVE_TAIL_BYTES = 64 * 1024;
/** The longest source text (`ssh:<host>:<path>` or a path). */
export const LIVE_SOURCE_MAX = 1024;
/** Sources one view may watch at once. */
export const LIVE_VIEW_SOURCES = 20;
/**
 * What the `tail`s of one watch's answer take together, JSON-escaped UTF-8: shared evenly by its sources (one source gets
 * all of its 64 KB read but for the escapes; twenty get the newest 6 KiB each), so the answer stays under a 256 KiB frame.
 */
export const LIVE_TAILS_BYTES = 128 * 1024;

/**
 * An ssh destination Botling passes to the system OpenSSH: a `Host` alias or host name, optionally `user@` first. Letters,
 * digits, `.`, `_`, `-` only, never a leading `-` (no option injection), no `%`, spaces or shell characters.
 */
const HOST = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]{0,63}@)?[A-Za-z0-9_][A-Za-z0-9._-]{0,254}$/;
// Control characters (NUL, line breaks, escapes): never in a path that goes on a command line or into a reading.
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/;

export type LiveSource =
  | { kind: "file"; path: string }
  | { kind: "ssh"; host: string; path: string };

/**
 * Reads a source text: `ssh:<host>:<path>` (a file on a host of the user's ssh config; `~/` is the remote home) or a
 * local path (absolute, `~/…`, or relative to the bot's folder). Throws a message that says what is wrong.
 */
export function parseLiveSource(text: string): LiveSource {
  if (typeof text !== "string" || !text.trim()) throw new Error("A live source names a file: a path, or ssh:<host>:<path>.");
  if (text.length > LIVE_SOURCE_MAX) throw new Error(`A live source is at most ${LIVE_SOURCE_MAX} characters.`);
  if (CONTROLS.test(text)) throw new Error("A live source may not hold control characters.");
  if (text !== text.trim()) throw new Error("A live source may not start or end with spaces.");
  if (!text.startsWith("ssh:")) return { kind: "file", path: text };
  const rest = text.slice(4);
  const colon = rest.indexOf(":");
  const host = colon < 0 ? rest : rest.slice(0, colon);
  const path = colon < 0 ? "" : rest.slice(colon + 1);
  if (!HOST.test(host)) throw new Error("ssh:<host>:<path> needs a host from your ssh config (letters, digits, . _ - and an optional user@; not starting with -).");
  if (!path || path === "~") throw new Error("ssh:<host>:<path> needs the file's path after the host.");
  return { kind: "ssh", host, path };
}

/**
 * What the user allows once per host (in the bot's folder), on the app's approval sheet, before the app reads a file
 * there. A shell comment on purpose: it is a key, and run as a command it does nothing.
 */
export function liveApprovalCommand(host: string): string {
  return `# Botling live source: ssh ${host} tail -c ${LIVE_TAIL_BYTES} (read only)`;
}

/** What the app could read of a source's tail. `percent` is 0–100; `lines` are the last two non-empty lines, cleaned. */
export interface LiveProgress {
  /** steps `41200/100000`, a percent, a tqdm bar, JSON fields, or only the tail (nothing recognized). */
  kind: "steps" | "percent" | "tqdm" | "json" | "tail";
  current: number | null;
  total: number | null;
  percent: number | null;
  /** One short line beside the bar: tqdm's `12:34<18:00, 54.6it/s`, JSON's `loss 0.31`, or the matched line. */
  detail: string | null;
  lines: string[];
}

export interface LiveReading {
  source: string;
  /**
   * approve: the user has not allowed this host yet (nothing was run); waiting: not read yet; ok: read at `readAt`;
   * error: the last read failed (`progress` keeps the last good one).
   */
  status: "approve" | "waiting" | "ok" | "error";
  progress: LiveProgress | null;
  error: string | null;
  /** When the last good read was (ms since epoch). */
  readAt: number | null;
  /** status approve: what the view passes to `ccb.requestApproval` (the command and folder the app's sheet asks about). */
  approval: { host: string; command: string; folder: string } | null;
  /**
   * The last good read's lines, oldest first (from a line start; terminal escapes and control characters other than tab
   * taken out): as many of the newest as fit this source's share of LIVE_TAILS_BYTES; empty before a good read. The
   * default progress chart and a worker's own card draw from it.
   */
  tail?: string[];
}
