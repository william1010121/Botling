// How the app reads progress from a source's tail (contract/live-source.ts): pure functions, no I/O.
// Tried on the newest line first, and on each line in this order: a JSON object, a tqdm bar, steps `x/y`, a percent.
// A whole file that is one JSON object is read as JSON. Nothing recognized: the last two lines.
import type { LiveProgress } from "../../contract/live-source";
import type { WaitProgress } from "../../contract/waits";

/** Lines looked at, newest first. */
const SCAN_LINES = 200;
const LINE_MAX = 200;
const DETAIL_MAX = 120;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/** One clean, short line: escapes and control characters out, spaces folded, at most `max` characters. */
export function cleanLine(text: string, max = LINE_MAX): string {
  const flat = text.replace(ANSI, "").replace(/\t/g, " ").replace(CONTROLS, "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * A read's lines as LiveReading.tail carries them, oldest first: escapes and control characters out (tab kept), split at
 * \r\n, \r (tqdm redraws with it) or \n, without the empty line after the last break.
 */
export function tailLines(text: string): string[] {
  const lines = text.replace(ANSI, "").split(/\r\n|\r|\n/).map((line) => line.replace(CONTROLS, ""));
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

const encoder = new TextEncoder();

/** The newest of `lines` whose JSON array takes at most `bytes` (UTF-8, escapes, quotes and commas counted). */
export function fitLines(lines: readonly string[], bytes: number): string[] {
  let used = 2, start = lines.length;
  while (start > 0) {
    const cost = encoder.encode(JSON.stringify(lines[start - 1])).length + (start < lines.length ? 1 : 0);
    if (used + cost > bytes) break;
    used += cost;
    start--;
  }
  return lines.slice(start);
}

const round = (value: number) => Math.round(value * 10) / 10;
const ratio = (current: number, total: number) => round(Math.min(100, Math.max(0, (current / total) * 100)));

/** `41.2k` → 41200 (tqdm's unit scale). */
function scaled(text: string): number {
  const unit = text.at(-1)!;
  const factor = unit === "k" ? 1e3 : unit === "M" ? 1e6 : unit === "G" ? 1e9 : 1;
  return Number(factor === 1 ? text : text.slice(0, -1)) * factor;
}

type Found = Omit<LiveProgress, "lines">;

const TQDM = /(\d{1,3}(?:\.\d+)?)%\|[^|]*\|\s*(\d+(?:\.\d+)?[kMG]?)\/(\d+(?:\.\d+)?[kMG]?)\s*\[([^\]]*)\]?/;

export function tqdmLine(line: string): Found | null {
  const match = TQDM.exec(line);
  if (!match) return null;
  const current = scaled(match[2]!), total = scaled(match[3]!);
  if (!Number.isFinite(current) || !Number.isFinite(total)) return null;
  const percent = total > 0 ? ratio(current, total) : Math.min(100, Number(match[1]));
  const detail = match[4] ? cleanLine(match[4], DETAIL_MAX) : null;
  return { kind: "tqdm", current, total, percent, detail: detail || null };
}

// `41200/100000`, `41,200 / 100,000`, `step 3 of 10`; not part of a path, a date or a version (`a/1/2`, `2026/12/15`, `1.2/3`),
// nor a month/day before a time (`[12/15 10:23:45]`).
const STEPS = /(?<![\w./:-])(\d{1,3}(?:,\d{3})+|\d{1,12})\s*(?:\/|\bof\b)\s*(\d{1,3}(?:,\d{3})+|\d{1,12})(?![\w/%.:-]|\.\d)(?!\s+\d{1,2}:\d{2})/gi;

export function stepsLine(line: string): Found | null {
  let found: Found | null = null, wrapped: Found | null = null;
  for (const match of line.matchAll(STEPS)) {
    const current = Number(match[1]!.replace(/,/g, "")), total = Number(match[2]!.replace(/,/g, ""));
    if (!(total > 0 && current <= total)) continue;
    const pair: Found = { kind: "steps", current, total, percent: ratio(current, total), detail: cleanLine(line, DETAIL_MAX) };
    // A pair alone in brackets (`saved (12/15)`) may be a date: it counts only when the line has no bare pair
    // (`Epoch [3/10]`). Else the last pair wins (`epoch 3/10 step 400/1000`: the finer count).
    const end = match.index + match[0].length;
    if (/[([]/.test(line[match.index - 1] ?? "") && /[)\]]/.test(line[end] ?? "")) wrapped = pair;
    else found = pair;
  }
  return found ?? wrapped;
}

const PERCENT = /(?<![\d.])(\d{1,3}(?:\.\d+)?)\s*%/g;

export function percentLine(line: string): Found | null {
  let found: Found | null = null;
  for (const match of line.matchAll(PERCENT)) {
    const value = Number(match[1]);
    if (value <= 100) found = { kind: "percent", current: null, total: null, percent: round(value), detail: cleanLine(line, DETAIL_MAX) };
  }
  return found;
}

const STEP_KEYS = ["step", "global_step", "iter", "iteration"] as const;
const TOTAL_KEYS = ["total", "total_steps", "max_steps", "steps"] as const;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const first = (object: Record<string, unknown>, keys: readonly string[]) => {
  for (const key of keys) if (Object.hasOwn(object, key) && finite(object[key])) return object[key] as number;
  return null;
};

/** An object's obvious keys: step/total (or iter, max_steps …), progress (0–1 or 0–100), percent, loss, epoch. */
export function jsonObject(object: unknown): Found | null {
  if (!object || typeof object !== "object" || Array.isArray(object)) return null;
  const row = object as Record<string, unknown>;
  const current = first(row, STEP_KEYS), total = first(row, TOTAL_KEYS);
  const progress = first(row, ["progress"]), percentKey = first(row, ["percent"]);
  const loss = first(row, ["loss"]), epoch = first(row, ["epoch"]);
  let percent: number | null = null;
  if (current !== null && total !== null && total > 0 && current >= 0 && current <= total) percent = ratio(current, total);
  else if (progress !== null && progress >= 0 && progress <= 100) percent = round(progress <= 1 ? progress * 100 : progress);
  else if (percentKey !== null && percentKey >= 0 && percentKey <= 100) percent = round(percentKey);
  if (percent === null && current === null && loss === null) return null;
  const detail = [loss !== null ? `loss ${Number(loss.toPrecision(4))}` : "", epoch !== null ? `epoch ${epoch}` : ""].filter(Boolean).join(" · ");
  return { kind: "json", current, total: percent !== null && current !== null ? total : null, percent, detail: detail || null };
}

function jsonLine(line: string): Found | null {
  if (!line.startsWith("{") || !line.endsWith("}")) return null;
  try { return jsonObject(JSON.parse(line)); } catch { return null; }
}

/** The progress a source's tail shows (the newest line that says one), with its last two lines. */
export function readProgress(text: string): LiveProgress {
  const plain = text.replace(ANSI, "");
  const rows = plain.split(/\r\n|\r|\n/).map((line) => line.trim()).filter(Boolean);
  const lines = rows.slice(-2).map((line) => cleanLine(line)).filter(Boolean);
  const whole = plain.trim();
  if (whole.startsWith("{") && whole.endsWith("}")) {
    try {
      const found = jsonObject(JSON.parse(whole));
      if (found) return { ...found, lines };
    } catch { /* a JSON-lines log, read line by line below */ }
  }
  for (const line of rows.slice(-SCAN_LINES).reverse()) {
    const found = jsonLine(line) ?? tqdmLine(line) ?? stepsLine(line) ?? percentLine(line);
    if (found) return { ...found, lines };
  }
  return { kind: "tail", current: null, total: null, percent: null, detail: null, lines };
}

/** Lines a row of the waiting pane takes numbers from, so an old "Downloading 100%" does not stay as progress. */
const ROW_LINES = 3;

function isJson(text: string): boolean {
  try { JSON.parse(text); return true; } catch { return false; }
}

/** What a check or an output file says for a row of the waiting pane: its last line, and how far the job is if it says. */
export function rowProgress(output: string): { line?: string; progress?: WaitProgress } {
  // A file that is one JSON object is read whole.
  const found = readProgress(isJson(output.trim()) ? output
    : output.split(/\r\n|\r|\n/).filter((line) => line.replace(ANSI, "").trim()).slice(-ROW_LINES).join("\n"));
  const line = found.lines.at(-1);
  return {
    ...(line ? { line } : {}),
    ...(found.percent === null ? {} : { progress: { percent: found.percent,
      ...(found.current !== null && found.total !== null ? { current: found.current, total: found.total } : {}) } }),
  };
}
