// Two plain facts `report --preview` prints about a saved report: how long its text is, and which result numbers it shows
// more than once (in report.md and the cards' visible text), with where. Pure functions: no files, no browser.
//
// A "result number" here is one with a percent sign, a decimal point, a thousands separator or a time/size unit
// (12.3%, 1.682, 2,844, 676 ms). Left out on purpose: ids glued to letters (p080, s1, k10, T-01), dates (12/8, 2026-12-08),
// bare integers (page counts, setting names such as 512, years), and a card's axis ticks (bare numbers in even steps).
// It is a heuristic: a repeated bare integer, a value written two ways (54% and 54.2%) or a tick-like data label is missed.

const RENDER_LINE = /^<render file="cards\/([A-Za-z0-9_-]+)\.html"\/>\s*$/;
const SECTION_HEADING = /^#{1,6}\s.*\{#([A-Za-z][\w-]*)\}\s*$/;
const SECTION_DETAILS = /^<details\s+id="([A-Za-z][\w-]*)"/;
const NUMBER = /[+\-−]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[kKM](?![A-Za-z]))?%?/g;
const UNIT = /^\s?(?:ms|s|sec|秒|分鐘|小時|h|KB|MB|GB|KiB|MiB|GiB)(?![A-Za-z])/;
const BARE = /^[+\-−]?\d[\d,]*(?:\.\d+)?%?$/;

/** The report's body length in characters: report.md without render lines, `{#id}`, Markdown marks and white space. */
export function bodyChars(text: string): number {
  const body = text.split("\n").filter(line => !RENDER_LINE.test(line)).join("\n")
    .replace(/\{#[\w-]+\}/g, "").replace(/[#*|`>\-\s]/g, "");
  return [...body].length;
}

/** The result numbers in one piece of text as written (without a sign), in order; `skip`: values (no separators) to leave out. */
export function resultNumbers(text: string, skip: ReadonlySet<string> = new Set()): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(NUMBER)) {
    const raw = match[0], at = match.index!, before = text.slice(Math.max(0, at - 1), at), after = text.slice(at + raw.length);
    const digits = raw.replace(/^[+\-−]/, "");
    // Glued to a word, an id, a path or a date: not a result.
    if (/[A-Za-z0-9_./]/.test(before) || (before === "-" && /[A-Za-z0-9]/.test(text.slice(Math.max(0, at - 2), at - 1)))) continue;
    if (/^[/\-]\d|^[A-Za-z_]/.test(after) || /^\.\d/.test(after)) continue;
    const value = digits.replace(/,/g, "");
    const plain = !/[.%kKM]/.test(value) && !digits.includes(",");
    if (plain && !UNIT.test(after)) continue;
    if (skip.has(value)) continue;
    found.push(digits);
  }
  return found;
}

/** Values that sit in an even run of at least three among `values` (0, 5, 10, 15 …): a chart's axis ticks. */
export function tickValues(values: readonly string[]): Set<string> {
  const ticks = new Set<string>();
  for (const percent of [true, false]) {
    // Each number with the ways it is written (2 and 2.0 are one tick).
    const written = new Map<number, string[]>();
    for (const value of values) {
      if (value.endsWith("%") !== percent) continue;
      const n = Number(value.replace(/[%,]/g, ""));
      if (Number.isFinite(n)) written.set(n, [...(written.get(n) ?? []), value]);
    }
    const sorted = [...written.keys()].sort((a, b) => a - b), has = (n: number) => written.has(+n.toFixed(9));
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const step = sorted[j]! - sorted[i]!;
        if (!has(sorted[j]! + step)) continue;
        for (let v = sorted[i]!; has(v); v = +(v + step).toFixed(9)) for (const value of written.get(+v.toFixed(9))!) ticks.add(value);
      }
    }
  }
  return ticks;
}

/** A card's visible text pieces: tags, styles, scripts, tooltips and comments taken out. */
export function cardTexts(html: string): string[] {
  return html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(style|script|title)\b[\s\S]*?<\/\1>/gi, "")
    .split(/<[^>]*>/).map(piece => piece.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").trim()).filter(Boolean);
}

export type Repeat = { value: string; places: string[] };

/** The result numbers shown more than once across report.md (by section; "top" before the first) and its cards. */
export function repeatedNumbers(text: string, cards: ReadonlyMap<string, string | null>): Repeat[] {
  // By value (2,844 and 2844 are one), shown as first written.
  const seen = new Map<string, { value: string; places: string[] }>();
  const add = (value: string, place: string) => {
    const key = value.replace(/,/g, ""), entry = seen.get(key) ?? { value, places: [] };
    entry.places.push(place); seen.set(key, entry);
  };
  let section = "top", fenced = false;
  const placed: string[] = [];
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const render = RENDER_LINE.exec(line);
    if (render) { placed.push(render[1]!); continue; }
    const id = SECTION_HEADING.exec(line)?.[1] ?? SECTION_DETAILS.exec(line)?.[1];
    if (id) section = id;
    for (const value of resultNumbers(line.replace(/\{#[\w-]+\}/g, "").replace(/`[^`]*`/g, ""))) add(value, section);
  }
  for (const name of new Set(placed)) {
    const html = cards.get(name);
    if (!html) continue;
    const pieces = cardTexts(html);
    const bare = pieces.filter(piece => BARE.test(piece)).map(piece => piece.replace(/^[+\-−]/, "").replace(/,/g, ""));
    // Ticks: bare numbers in an even run, or round ones (one significant digit: 2%, 1000, 0.5) as on log or root axes.
    const ticks = tickValues(bare);
    for (const value of bare) if (/^0*\.?0*[1-9]0*(?:\.0*)?%?$/.test(value)) ticks.add(value);
    for (const piece of pieces) for (const value of resultNumbers(piece, ticks)) add(value, `cards/${name}.html`);
  }
  return [...seen.values()].filter(({ places }) => places.length > 1)
    .sort((a, b) => b.places.length - a.places.length);
}

/** One line per repeated number: "10.1% — s1, s2 ×2, cards/kpi.html". */
export function repeatLines(repeats: readonly Repeat[]): string[] {
  return repeats.map(({ value, places }) => {
    const counts = new Map<string, number>();
    for (const place of places) counts.set(place, (counts.get(place) ?? 0) + 1);
    return `${value} — ${[...counts].map(([place, n]) => n > 1 ? `${place} ×${n}` : place).join(", ")}`;
  });
}
