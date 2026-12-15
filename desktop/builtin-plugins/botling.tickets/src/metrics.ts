// The numbers a worker's log repeats, read into series for the live chart (chart.ts). Pure: no DOM, no clock.
//
// One line can hold an x (「page 14/20」, 「step 6420/10000」, 「epoch 3」) and named values: 「CER 10.6%」, 「loss=0.0213」,
// 「acc: 91.2%」, or a value and its unit (「0.11331 bpp」). Dates and times are taken out first, so they never become
// points. A value keeps the text it was written with (`yText`), which is what the chart shows. Lines with no x are placed
// by their order. The source sends only the newest lines of the log each time; `feed` keeps the points across sends: the
// lines the last send already had are skipped, and a point at an x already seen replaces it.

export type Reading = Readonly<{
  /** The x's name (「page」), or null when the line has none (it is placed by order). */
  axis: string | null;
  x: number | null;
  /** The x as written (「page 14/20」). */
  xText: string | null;
  /** The x's end when written (the 20 of 「page 14/20」). */
  xMax: number | null;
  values: readonly Readonly<{ name: string; y: number; yText: string }>[];
}>;

export type Point = Readonly<{ x: number; xText: string | null; y: number; yText: string }>;

export type Series = Readonly<{ name: string; axis: string | null; xMax: number | null; points: readonly Point[] }>;

export type History = Readonly<{
  /** The lines of the last send, to find where the next send's new lines start. */
  last: readonly string[];
  /** Lines with values and no x, so far: the x of the next one. */
  order: number;
  series: readonly Series[];
}>;

/** A series is drawn from this many points; fewer is not a trend. */
export const MIN_POINTS = 3;
/** Charts drawn at most, in the order their series first appeared. */
export const MAX_CHARTS = 4;
/** Points kept per series, newest last. */
export const MAX_POINTS = 400;
const LAST_LINES = 50;

/** Words naming an x when a number follows. */
const X_KEYS = /^(page|step|epoch|iter|iteration|round|batch|arm|trial|fold)$/i;
/**
 * Words whose number is a name, a count or a setting, not a measure; also matched on a word's last `_` part, so job_id,
 * task_id and num_steps are too.
 */
const NOT_MEASURES = /^(job|jobid|id|pid|uid|seed|gpu|gpus|cuda|rank|port|node|task|array|version|pages|steps|epochs|workers|threads|sample|samples|index|idx)$/i;
const notMeasure = (word: string) => NOT_MEASURES.test(word) || NOT_MEASURES.test(word.split("_").at(-1) ?? "");
/** Words that are never a value's name, as its key or its unit: small English words and log levels. */
const NOT_NAMES = /^(of|on|in|at|to|from|for|with|and|or|by|per|after|before|the|an?|is|was|are|vs|INFO|DEBUG|WARN|WARNING|ERROR|TRACE|FATAL|CRITICAL|NOTICE)$/i;
/** Units of time: a number with one (took 12.3s, 5 min) is a duration, not a measure, unless its key measures time. */
const TIME_UNITS = /^(s|sec|secs|seconds?|ms|us|min|mins|minutes?|h|hr|hrs|hours?)$/i;
/** Keys that measure a time (latency 20ms, step_time 0.4s, p99: 31ms); also matched on a word's last `_` part. */
const TIMED = /^(latency|lat|delay|rtt|ping|time|ttft|tpot|p\d{2,3})$/i;
const timed = (word: string) => TIMED.test(word) || TIMED.test(word.split("_").at(-1) ?? "");
const MONTH = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?";
const CLOCK = "\\d{1,2}:\\d{2}(?::\\d{2}(?:[.,]\\d+)?)?";
/**
 * Dates and times, taken out of a line before it is read: 2026-12-15 (with a time and zone), 12/15/2026, Dec 15 (2026),
 * 15 Dec 2026, March 2026 (in any case), and times (17:04, 17:04:12.5); also dotted numbers (IP addresses with a port,
 * versions: 10.0.0.1:8080, 1.2.3), which are names.
 */
const STAMP = new RegExp([
  `\\b\\d+(?:\\.\\d+){2,}(?::\\d+)?\\b`,
  `\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}(?:[T\\s]+${CLOCK}(?:Z|[+-]\\d{2}:?\\d{2})?)?`,
  `\\b\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{4}\\b`,
  `\\b${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?\\b`,
  `\\b\\d{1,2}\\s+${MONTH}(?:,?\\s+\\d{4})?\\b`,
  `\\b${MONTH},?\\s+\\d{4}\\b`,
  `\\b${CLOCK}(?![\\d.])`,
].join("|"), "gi");
/** A word (letters first: loss, val_loss, it/s, v3b) or a number with its % and an 「/ end」 (14/20). */
const TOKEN = /([A-Za-z_][A-Za-z0-9_.\-/@]*)|([-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][-+]?\d+)?)(%?)(?:\s*\/\s*(\d+))?/g;

type Token = { word: string | null; num: number; text: string; of: number | null; start: number; end: number; used: boolean };

function tokens(text: string): Token[] {
  const list: Token[] = [];
  for (const match of text.matchAll(TOKEN)) {
    const start = match.index, end = start + match[0].length;
    if (match[1]) list.push({ word: match[1].replace(/[._\-/@]+$/, ""), num: NaN, text: match[1], of: null, start, end, used: false });
    else list.push({ word: null, num: Number(match[2]!.replace(/,/g, "")), text: match[2]! + match[3], of: match[4] ? Number(match[4]) : null, start, end, used: false });
  }
  return list;
}

/** The x and the named values of one log line, or null when it has no value. */
export function readLine(line: string): Reading | null {
  const text = line.replace(STAMP, m => " ".repeat(m.length));
  const list = tokens(text);
  const gap = (a: Token, b: Token) => text.slice(a.end, b.start);
  const keyGap = (a: Token, b: Token) => /^\s*[:=#]?\s*$/.test(gap(a, b));
  let axis: string | null = null, x: number | null = null, xText: string | null = null, xMax: number | null = null;
  // 「x of y」: a count (file 3 of 10), or the end of an x (page 3 of 20).
  const ofAfter = (i: number) => {
    const of = list[i + 1], end = list[i + 2];
    return of?.word?.toLowerCase() === "of" && end && !end.word && Number.isFinite(end.num) ? end : null;
  };
  for (let i = 0; i + 1 < list.length && axis === null; i++) {
    const key = list[i]!, value = list[i + 1]!;
    if (key.word && X_KEYS.test(key.word) && !value.word && Number.isFinite(value.num) && keyGap(key, value)) {
      const end = value.of === null ? ofAfter(i + 1) : null;
      axis = key.word.toLowerCase();
      x = value.num;
      xMax = value.of ?? end?.num ?? null;
      xText = line.slice(key.start, (end ?? value).end).replace(/\s+/g, " ");
      key.used = value.used = true;
      if (end) list[i + 2]!.used = end.used = true;
    }
  }
  const values: { name: string; y: number; yText: string }[] = [];
  list.forEach((token, i) => {
    if (token.used || token.word || token.of !== null || !Number.isFinite(token.num)) return;
    const next = list[i + 1], after = list[i + 2], before = list[i - 1];
    // A count (3 of 10) and a duration (12.3s, 5 min) are not measures.
    const end = ofAfter(i);
    if (end) {
      next!.used = end.used = true;
      return;
    }
    const spaced = !!next?.word && /^\s*$/.test(gap(token, next));
    // The word before (loss 0.31, acc: 91.2%) names it; a name, a count or a setting (job 48213, seed 3) drops it.
    const key = before?.word && !before.used && keyGap(before, token) && !NOT_NAMES.test(before.word) ? before : null;
    if (spaced && TIME_UNITS.test(next!.word!)) {
      next!.used = true;
      // A time its key measures (latency 20ms) is kept with its unit; any other (took 12.3s) is a duration.
      if (!key || !timed(key.word!) || values.some(value => value.name === key.word)) return;
      key.used = true;
      values.push({ name: key.word!, y: token.num, yText: token.text + gap(token, next!) + next!.text });
      return;
    }
    if (key && notMeasure(key.word!)) {
      key.used = true;
      return;
    }
    // A word right after it is its unit (0.11331 bpp, 20ms/step), unless it is the key of the number after it.
    const unit = spaced && !next!.used && !NOT_NAMES.test(next!.word!)
      && (gap(token, next!) === "" || !(after && !after.word && keyGap(next!, after))) ? next! : null;
    // The key names it, but a label key with a digit (QP0 0.11331 bpp) gives way to a unit after the number.
    const by = key && !(unit && /\d/.test(key.word!)) ? key : unit;
    if (!by) return;
    by.used = true;
    const name = by.word!;
    if (notMeasure(name) || X_KEYS.test(name) || values.some(value => value.name === name)) return;
    values.push({ name, y: token.num, yText: token.text });
  });
  return values.length ? { axis, x, xText, xMax, values } : null;
}

/** How many of `next`'s first lines are the last lines of `last` (the part of the log already read). */
function overlap(last: readonly string[], next: readonly string[]) {
  for (let k = Math.min(last.length, next.length); k > 0; k--) {
    let same = true;
    for (let i = 0; i < k && same; i++) same = last[last.length - k + i] === next[i];
    if (same) return k;
  }
  return 0;
}

/** `points` with `point` in x order; a point at the same x is replaced (the newer reading wins). */
function put(points: readonly Point[], point: Point) {
  const list = [...points];
  const tail = list.at(-1);
  if (!tail || tail.x < point.x) list.push(point);
  else {
    const at = list.findIndex(old => old.x >= point.x);
    if (list[at]!.x === point.x) list[at] = point;
    else list.splice(at, 0, point);
  }
  return list.length > MAX_POINTS ? list.slice(-MAX_POINTS) : list;
}

/** The history after one send of the log's newest `lines` (`history` null: the first send). */
export function feed(history: History | null, lines: readonly string[]): History {
  const fresh = lines.slice(overlap(history?.last ?? [], lines));
  let order = history?.order ?? 0;
  const series = new Map((history?.series ?? []).map(entry => [entry.name, entry] as const));
  for (const line of fresh) {
    const reading = readLine(line);
    if (!reading) continue;
    const x = reading.x ?? ++order;
    for (const value of reading.values) {
      const old = series.get(value.name);
      // A series keeps the x it started with: a value written once by page and once by order is not one line.
      if (old && old.axis !== reading.axis) continue;
      series.set(value.name, {
        name: value.name, axis: reading.axis, xMax: reading.xMax ?? old?.xMax ?? null,
        points: put(old?.points ?? [], { x, xText: reading.xText, y: value.y, yText: value.yText }),
      });
    }
  }
  return { last: lines.slice(-LAST_LINES), order, series: [...series.values()] };
}

/** The series worth a chart: those with MIN_POINTS points or more, at most MAX_CHARTS. */
export function chartable(history: History | null): Series[] {
  return (history?.series ?? []).filter(entry => entry.points.length >= MIN_POINTS).slice(0, MAX_CHARTS);
}
