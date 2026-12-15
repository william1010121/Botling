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
/** Words whose number is a name, a count or a setting, not a measure. */
const NOT_MEASURES = /^(job|id|pid|seed|gpu|gpus|cuda|rank|port|node|task|version|pages|steps|epochs|workers|threads)$/i;
/** Dates (2026-12-15, 2026/12/15, with a time) and times (17:04, 17:04:12.5). */
const STAMP = /\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T\s]+\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?|\b\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?![\d.])/g;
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
  for (let i = 0; i + 1 < list.length && axis === null; i++) {
    const key = list[i]!, value = list[i + 1]!;
    if (key.word && X_KEYS.test(key.word) && !value.word && Number.isFinite(value.num) && keyGap(key, value)) {
      axis = key.word.toLowerCase();
      x = value.num;
      xMax = value.of;
      xText = line.slice(key.start, value.end).replace(/\s+/g, " ");
      key.used = value.used = true;
    }
  }
  const values: { name: string; y: number; yText: string }[] = [];
  list.forEach((token, i) => {
    if (token.used || token.word || token.of !== null || !Number.isFinite(token.num)) return;
    const next = list[i + 1], after = list[i + 2], before = list[i - 1];
    let name: string | null = null;
    // A word right after the number is its unit (0.11331 bpp, 20ms), unless it is the key of the number after it.
    if (next?.word && !next.used && /^\s*$/.test(gap(token, next))
      && (gap(token, next) === "" || !(after && !after.word && keyGap(next, after)))) {
      name = next.word;
      next.used = true;
    } else if (before?.word && !before.used && keyGap(before, token)) {
      name = before.word;
      before.used = true;
    }
    if (!name || NOT_MEASURES.test(name) || X_KEYS.test(name) || values.some(value => value.name === name)) return;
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
