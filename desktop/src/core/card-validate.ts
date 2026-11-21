// What a card worker's `<show>` JSON is checked against before the card is drawn (worker-cards.ts `cardContent`, rules.validate). Only for the two
// built-in components that have a schema the app can read here: inline-chart (its kinds and fields, the same checks as its template's drawer) and
// inline-report-block (its `type`, and the rules of a progress bar). Any other component (the library's, Maintainer's own) has none and is never
// rejected here. A message is one line, in English, and names the field, so the worker can fix it from the text alone.
//
// Kept in step with the drawers by hand: a test draws wrong data with the repo's templates (jsdom) and requires this check to say wrong too. The lists of kinds and
// types are the live template's own (`liveList`), so a kind Maintainer adds to a component is never rejected here; only the fields of the kinds below are checked.

// The kinds this check knows the fields of. The live template (the library's own copy, which Maintainer extends: `targets` came that way) decides which kinds exist: its
// `KINDS` list is read from it (`liveList`), a kind it lists that is not known here is never rejected, and a missing template falls back to these.
const CHART_KINDS = ["bars", "waterfall", "dumbbell", "line", "targets", "stacked", "columns", "grouped", "meter"] as const;
const CHART_TONES = ["good", "neutral", "bad", "accent", "warn"] as const;
const STACKED_DEFAULT_KEYS = ["done", "remaining", "cancelled"] as const;
const COLUMNS_RESERVED_KEYS = new Set(["label", "model", "date", "x", "items", "top"]);
/** inline-report-block's own `type` list (its template's TYPES); `flow` is the old name of `flowchart`. */
export const REPORT_BLOCK_TYPES = ["kpi", "table", "options", "proscons", "checklist", "progress", "timeline", "roadmap", "steps", "callout", "matrix", "flowchart", "sequence", "prose", "quote", "glossary", "sources", "image"] as const;
export const CHART_KIND_NAMES: readonly string[] = CHART_KINDS;

/** The list a template names in `<marker> = [...]` (its `KINDS`, its `TYPES`), or null when it has none that can be read. */
export function liveList(template: string | null | undefined, marker: "KINDS" | "TYPES"): string[] | null {
  const found = new RegExp(`\\b${marker} = \\[([^\\]]+)\\]`).exec(template ?? "");
  if (!found) return null;
  const names = found[1]!.split(",").map((entry) => entry.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
  return names.length ? names : null;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** The JSON a component was given, the way its drawer reads it (a string of JSON; a one-element array and `{output}` / `{block}` wrappers for report blocks). */
function read(data: string, wrappers: "chart" | "block"): { value: Record<string, unknown> } | { error: string } | null {
  const text = data.trim();
  if (!text || text === "null") return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch (error) { return { error: `not valid JSON (${(error as Error).message.slice(0, 120)})` }; }
  if (isObject(value) && typeof value.output === "string" && (wrappers === "chart" ? !value.kind : !value.type)) { try { value = JSON.parse(value.output); } catch { /* keep it */ } }
  if (wrappers === "block") {
    if (Array.isArray(value)) { if (value.length === 1) value = value[0]; else return { error: `an array of ${value.length} blocks; one <show> holds one block` }; }
    if (isObject(value) && !value.type && isObject(value.block)) value = value.block;
  }
  if (value == null) return null;
  if (!isObject(value)) return { error: `must be one JSON object, got ${Array.isArray(value) ? "an array" : typeof value}` };
  return { value };
}

/** A number ≥ 0, as inline-chart wants every value. */
function plainNumber(value: unknown, path: string): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return `${path} must be a number (got ${value === undefined ? "no such field" : JSON.stringify(value)})`;
  if (value < 0) return `${path} must not be negative (${value})`;
  return null;
}
/** A number that may be below zero (a line's value, a reference line). */
function signedNumber(value: unknown, path: string): string | null {
  return typeof value !== "number" || !Number.isFinite(value) ? `${path} must be a number (got ${value === undefined ? "no such field" : JSON.stringify(value)})` : null;
}
const label = (value: unknown, path: string): string | null => (value == null || String(value) === "" ? `${path} is missing` : null);
const list = (value: unknown, path: string, min: number): string | null => (!Array.isArray(value) ? `${path} must be an array` : value.length < min ? `${path} needs at least ${min} entr${min === 1 ? "y" : "ies"}` : null);
const ownProp = (obj: Record<string, unknown>, key: string): unknown => (Object.hasOwn(obj, key) ? obj[key] : undefined);
const isTone = (value: unknown): boolean => typeof value === "string" && (CHART_TONES as readonly string[]).includes(value);

/** `items` works as the main array of every kind, an alias for the kind's own field (the live template's `field()`): the own field wins; for a line only when every element is a series. */
function arrayField(chart: Record<string, unknown>, own: string, fits?: (item: unknown) => boolean): [unknown, string] {
  if (chart[own] != null || own === "items" || !Array.isArray(chart.items) || (fits && !chart.items.every(fits))) return [chart[own], own];
  return [chart.items, "items"];
}

type EachFn = (items: unknown[], path: string, check: (item: Record<string, unknown>, at: string) => string | null) => string | null;

function checkChart(chart: Record<string, unknown>, kinds: readonly string[]): string | null {
  const kind = chart.kind;
  if (!kind) return `kind is missing (${kinds.join(" / ")})`;
  if (typeof kind !== "string" || !kinds.includes(kind)) return `kind ${JSON.stringify(kind)} is unknown (${kinds.join(" / ")})`;
  if (chart.better != null && chart.better !== "higher" && chart.better !== "lower") return `better must be "higher" or "lower" (got ${JSON.stringify(chart.better)})`;
  const each: EachFn = (items, path, check) => {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!isObject(item)) return `${path}[${i}] must be an object`;
      const bad = check(item, `${path}[${i}]`);
      if (bad) return bad;
    }
    return null;
  };
  if (kind === "bars") {
    const bad = list(chart.items, "items", 1);
    if (bad) return bad;
    const items = chart.items as unknown[];
    const inner = each(items, "items", (item, at) => label(item.label, `${at}.label`) ?? plainNumber(item.value, `${at}.value`));
    if (inner) return inner;
    if (chart.base != null && !items.some((item) => String((item as Record<string, unknown>).label) === chart.base)) return `base ${JSON.stringify(chart.base)} is not the label of an item`;
    return null;
  }
  if (kind === "waterfall") {
    const [steps, at] = arrayField(chart, "steps");
    return list(steps, at, 1) ?? each(steps as unknown[], at, (step, path) => label(step.label, `${path}.label`) ?? plainNumber(step.value, `${path}.value`) ?? (step.start != null ? plainNumber(step.start, `${path}.start`) : null));
  }
  if (kind === "dumbbell") {
    const [rows, at] = arrayField(chart, "rows");
    return list(rows, at, 1) ?? each(rows as unknown[], at, (row, path) => label(row.label, `${path}.label`) ?? plainNumber(row.before, `${path}.before`) ?? plainNumber(row.after, `${path}.after`));
  }
  if (kind === "line") {
    const shape = list(chart.x, "x", 1);
    if (shape) return shape;
    const xs = chart.x as unknown[];
    const [lines, at] = arrayField(chart, "series", (one) => isObject(one) && Array.isArray(one.values));
    const found = list(lines, at, 1);
    if (found) return found;
    const series = lines as unknown[];
    if (series.length > 4) return `${at} holds at most 4 lines (got ${series.length})`;
    const bad = each(series, at, (one, path) => {
      const empty = list(one.values, `${path}.values`, 1);
      if (empty) return empty;
      const values = one.values as unknown[];
      if (values.length !== xs.length) return `${path}.values has ${values.length} values but x has ${xs.length}`;
      // A place with no number is null; a value may be below zero (the drawer's `snum`).
      for (let i = 0; i < values.length; i++) { if (values[i] != null) { const wrong = signedNumber(values[i], `${path}.values[${i}]`); if (wrong) return wrong; } }
      if (values.every((value) => value == null)) return `${path}.values needs at least one number (all null)`;
      return null;
    });
    if (bad) return bad;
    const refs: Array<[unknown, string]> = [];
    if (chart.ref != null) refs.push([chart.ref, "ref"]);
    if (chart.refs != null) {
      const many = list(chart.refs, "refs", 0);
      if (many) return many;
      (chart.refs as unknown[]).forEach((one, i) => refs.push([one, `refs[${i}]`]));
    }
    for (const [one, path] of refs) {
      if (typeof one === "number") { const wrong = signedNumber(one, path); if (wrong) return wrong; continue; }
      if (!isObject(one)) return `${path} must be an object {value, label} or a number`;
      const wrong = signedNumber(one.value, `${path}.value`);
      if (wrong) return wrong;
    }
    return null;
  }
  if (kind === "targets") return checkTargets(chart, each);
  if (kind === "stacked") return checkStacked(chart, each);
  if (kind === "columns") return checkColumns(chart, each);
  if (kind === "grouped") return checkGrouped(chart, each);
  if (kind === "meter") return checkMeter(chart);
  // A kind the live template lists and this check does not know the fields of (Maintainer added it): nothing to say.
  return null;
}

/** targets: rows `{label, median, p90}` (p90 ≥ median) against one `target`; `log` only true / false, and a log scale asked for with `log: true` cannot draw a 0. */
function checkTargets(chart: Record<string, unknown>, each: EachFn): string | null {
  const at = chart.items != null || chart.rows == null ? "items" : "rows";
  const rows = chart[at];
  const bad = list(rows, at, 1);
  if (bad) return bad;
  const wrongTarget = plainNumber(chart.target, "target");
  if (wrongTarget) return wrongTarget;
  if (chart.log != null && typeof chart.log !== "boolean") return `log must be true or false (got ${JSON.stringify(chart.log)})`;
  const inner = each(rows as unknown[], at, (row, path) => {
    const wrong = label(row.label, `${path}.label`) ?? plainNumber(row.median, `${path}.median`) ?? plainNumber(row.p90, `${path}.p90`);
    if (wrong) return wrong;
    return (row.p90 as number) < (row.median as number) ? `${path}.p90 (${row.p90}) must not be below median (${row.median})` : null;
  });
  if (inner) return inner;
  const shown = (rows as Array<Record<string, number>>).slice(0, 12);
  // Chosen by `log: true` only: the drawer also switches to log by itself when every value is above 0 and they span more than 20×, and then there is no 0 left to fail on.
  const log = chart.log === true;
  if (log) {
    if (!((chart.target as number) > 0)) return `a log scale cannot draw a target of 0: make target above 0, or give "log": false`;
    const zero = shown.findIndex((row) => !(row.median! > 0));
    if (zero >= 0) return `${at}[${zero}].median is 0, and a log scale cannot draw 0: make it above 0, or give "log": false`;
  }
  return null;
}

/** stacked: horizontal stacked rows (`items`/`rows`), optional `segments` (1–6 unique keys, not "label", valid tone), non-negative segment values. */
function checkStacked(chart: Record<string, unknown>, each: EachFn): string | null {
  const at = chart.items != null || chart.rows == null ? "items" : "rows";
  const bad = list(chart[at], at, 1);
  if (bad) return bad;
  let segKeys: string[] = [...STACKED_DEFAULT_KEYS];
  if (chart.segments != null) {
    const badSegs = list(chart.segments, "segments", 1);
    if (badSegs) return badSegs;
    const segments = chart.segments as unknown[];
    const seen = new Set<string>();
    segKeys = [];
    for (let k = 0; k < segments.length; k++) {
      const p = `segments[${k}]`;
      const s = segments[k];
      if (!isObject(s)) return `${p} must be an object {key, label, tone}`;
      if (s.key == null || String(s.key) === "") return `${p}.key is missing`;
      const key = String(s.key);
      if (key === "label") return `${p}.key must not be "label"`;
      if (seen.has(key)) return `${p}.key ${JSON.stringify(key)} is duplicated`;
      seen.add(key);
      if (s.tone != null && !isTone(s.tone)) return `${p}.tone must be ${CHART_TONES.join(" / ")} (got ${JSON.stringify(s.tone)})`;
      segKeys.push(key);
    }
    if (segKeys.length > 6) return `segments holds at most 6 segments (got ${segKeys.length})`;
  }
  return each(chart[at] as unknown[], at, (row, path) => {
    const missingLabel = label(row.label, `${path}.label`);
    if (missingLabel) return missingLabel;
    for (const key of segKeys) {
      const value = ownProp(row, key);
      if (value != null) {
        const wrong = plainNumber(value, `${path}.${key}`);
        if (wrong) return wrong;
      }
    }
    return null;
  });
}

/** columns: vertical stacked columns (`items`/`rows`), either fixed `segments` (1–7 unique non-reserved keys) or per-column `items: [{label, value}]`. */
function checkColumns(chart: Record<string, unknown>, each: EachFn): string | null {
  const at = chart.items != null || chart.rows == null ? "items" : "rows";
  const bad = list(chart[at], at, 1);
  if (bad) return bad;
  let segKeys: string[] | null = null;
  if (chart.segments != null) {
    const badSegs = list(chart.segments, "segments", 1);
    if (badSegs) return badSegs;
    const segments = chart.segments as unknown[];
    const seen = new Set<string>();
    segKeys = [];
    for (let k = 0; k < segments.length; k++) {
      const p = `segments[${k}]`;
      const s = segments[k];
      if (!isObject(s)) return `${p} must be an object {key, label, tone}`;
      if (s.key == null || String(s.key) === "") return `${p}.key is missing`;
      const key = String(s.key);
      if (COLUMNS_RESERVED_KEYS.has(key)) return `${p}.key must not be ${JSON.stringify(key)}`;
      if (seen.has(key)) return `${p}.key ${JSON.stringify(key)} is duplicated`;
      seen.add(key);
      if (s.tone != null && !isTone(s.tone)) return `${p}.tone must be ${CHART_TONES.join(" / ")} (got ${JSON.stringify(s.tone)})`;
      segKeys.push(key);
    }
    if (segKeys.length > 7) return `segments holds at most 7 segments (got ${segKeys.length})`;
  }
  if (chart.topKey != null && (typeof chart.topKey !== "string" || !chart.topKey)) return `topKey must be a non-empty string (got ${JSON.stringify(chart.topKey)})`;
  if (chart.extra != null) {
    const badExtra = list(chart.extra, "extra", 0);
    if (badExtra) return badExtra;
    const extras = chart.extra as unknown[];
    for (let k = 0; k < extras.length; k++) {
      const e = extras[k];
      if (!isObject(e) || e.key == null || String(e.key) === "") return `extra[${k}].key is missing`;
    }
  }
  const checkTop = (v: unknown, path: string): string | null => {
    if (v == null || v === "") return null;
    if ((typeof v === "number" && Number.isFinite(v)) || typeof v === "string") return null;
    return `${path} must be a number or string (got ${JSON.stringify(v)})`;
  };
  const topKey = typeof chart.topKey === "string" && chart.topKey ? chart.topKey : null;
  return each(chart[at] as unknown[], at, (col, path) => {
    const dl = col.date != null ? col.date : col.label != null ? col.label : col.model != null ? col.model : col.x;
    if (dl == null || String(dl) === "") return `${path}.${segKeys ? "label" : "date"} is missing`;
    if (segKeys) {
      for (const key of segKeys) {
        const value = ownProp(col, key);
        if (value != null) {
          const wrong = plainNumber(value, `${path}.${key}`);
          if (wrong) return wrong;
        }
      }
    } else {
      if (!Array.isArray(col.items)) return `${path}.items must be an array`;
      const badItems = each(col.items, `${path}.items`, (item, q) => label(item.label, `${q}.label`) ?? plainNumber(item.value, `${q}.value`));
      if (badItems) return badItems;
    }
    if (col.top != null) return checkTop(col.top, `${path}.top`);
    if (topKey) return checkTop(ownProp(col, topKey), `${path}.${topKey}`);
    return null;
  });
}

/** grouped: clustered vertical bars (`categories`/`items`), optional `series` (1–8), signed values (numbers, `{mean, se2?}`, or `{value, low?, high?}`), optional `threshold`/`ref` and `decimals`. */
function checkGrouped(chart: Record<string, unknown>, each: EachFn): string | null {
  const [cats, at] = arrayField(chart, "categories", (one) => isObject(one) && Array.isArray(one.values));
  const bad = list(cats, at, 1);
  if (bad) return bad;
  let expectedLen: number | null = null;
  if (chart.series != null) {
    const badSeries = list(chart.series, "series", 1);
    if (badSeries) return badSeries;
    const series = chart.series as unknown[];
    for (let k = 0; k < series.length; k++) {
      const p = `series[${k}]`;
      const s = series[k];
      if (isObject(s)) {
        if (s.tone != null && !isTone(s.tone)) return `${p}.tone must be ${CHART_TONES.join(" / ")} (got ${JSON.stringify(s.tone)})`;
      } else if (typeof s !== "string" && typeof s !== "number") {
        return `${p} must be a string or object {label, tone}`;
      }
    }
    if (series.length > 8) return `series holds at most 8 series (got ${series.length})`;
    expectedLen = series.length;
  }
  const inner = each(cats as unknown[], at, (cat, path) => {
    const missingLabel = label(cat.label, `${path}.label`);
    if (missingLabel) return missingLabel;
    const badVals = list(cat.values, `${path}.values`, 1);
    if (badVals) return badVals;
    const values = cat.values as unknown[];
    if (expectedLen === null) expectedLen = values.length;
    if (values.length !== expectedLen) return `${path}.values has ${values.length} values but expected ${expectedLen}`;
    for (let k = 0; k < values.length; k++) {
      const q = `${path}.values[${k}]`;
      const v = values[k];
      if (typeof v === "number" || !isObject(v)) {
        const wrong = signedNumber(v, q);
        if (wrong) return wrong;
        continue;
      }
      if (v.mean !== undefined || v.value === undefined) {
        const wrongMean = signedNumber(v.mean, `${q}.mean`);
        if (wrongMean) return wrongMean;
        if (v.se2 != null) {
          const wrongSe = plainNumber(v.se2, `${q}.se2`);
          if (wrongSe) return wrongSe;
        }
      } else {
        const wrongVal = signedNumber(v.value, `${q}.value`);
        if (wrongVal) return wrongVal;
        if (v.low != null || v.high != null) {
          if (v.low != null) { const w = signedNumber(v.low, `${q}.low`); if (w) return w; }
          if (v.high != null) { const w = signedNumber(v.high, `${q}.high`); if (w) return w; }
          const lo = (v.low == null ? v.value : v.low) as number;
          const hi = (v.high == null ? v.value : v.high) as number;
          if (lo > hi) return `${q}.low (${lo}) must not be above high (${hi})`;
        }
      }
    }
    return null;
  });
  if (inner) return inner;
  const tf = chart.threshold != null ? "threshold" : chart.ref != null ? "ref" : null;
  if (tf) {
    const tv = chart[tf];
    const wrongThr = isObject(tv) ? signedNumber(tv.value, `${tf}.value`) : signedNumber(tv, tf);
    if (wrongThr) return wrongThr;
  }
  if (chart.decimals != null) {
    const d = chart.decimals;
    if (typeof d !== "number" || !Number.isFinite(d) || d < 0 || d > 8 || Math.floor(d) !== d) {
      return `decimals must be an integer 0-8 (got ${JSON.stringify(d)})`;
    }
  }
  return null;
}

/** meter: capacity gauge bar with `used` ≤ `max`/`cap` (> 0), optional `cap` ≤ `max`, optional `forecast` (≥ used, ≤ max), optional `watch` (≤ max). */
function checkMeter(chart: Record<string, unknown>): string | null {
  const wrongUsed = plainNumber(chart.used, "used");
  if (wrongUsed) return wrongUsed;
  const used = chart.used as number;
  if (chart.max == null && chart.cap == null) return `max or cap is missing`;
  if (chart.max != null) { const w = plainNumber(chart.max, "max"); if (w) return w; }
  if (chart.cap != null) { const w = plainNumber(chart.cap, "cap"); if (w) return w; }
  const maxVal = (chart.max != null ? chart.max : chart.cap) as number;
  const maxField = chart.max != null ? "max" : "cap";
  if (!(maxVal > 0)) return `${maxField} must be above 0 (got ${maxVal})`;
  const capVal = (chart.cap != null ? chart.cap : maxVal) as number;
  if (!(capVal > 0)) return `cap must be above 0 (got ${capVal})`;
  if (capVal > maxVal) return `cap (${capVal}) must not be above max (${maxVal})`;
  if (used > maxVal) return `used (${used}) exceeds ${maxField} (${maxVal})`;
  if (chart.forecast != null) {
    const f = chart.forecast;
    let lo: number;
    let hi: number;
    let lp: string;
    let hp: string;
    if (typeof f === "number") {
      const w = plainNumber(f, "forecast");
      if (w) return w;
      lo = f; hi = f; lp = "forecast"; hp = "forecast";
    } else if (isObject(f)) {
      if (f.low == null && f.high == null) {
        if (f.value == null) return `forecast needs low / high (or value)`;
        const w = plainNumber(f.value, "forecast.value");
        if (w) return w;
        lo = f.value as number; hi = lo; lp = "forecast.value"; hp = "forecast.value";
      } else {
        if (f.low != null) { const w = plainNumber(f.low, "forecast.low"); if (w) return w; }
        if (f.high != null) { const w = plainNumber(f.high, "forecast.high"); if (w) return w; }
        lo = (f.low != null ? f.low : f.high) as number;
        hi = (f.high != null ? f.high : f.low) as number;
        lp = f.low == null ? "forecast.high" : "forecast.low";
        hp = f.high == null ? "forecast.low" : "forecast.high";
        if (lo > hi) return `forecast.low (${lo}) must not be above high (${hi})`;
      }
    } else {
      return `forecast must be a number or object {low, high} (got ${JSON.stringify(f)})`;
    }
    if (lo < used) return `${lp} (${lo}) must not be below used (${used})`;
    if (hi > maxVal) return `${hp} (${hi}) exceeds ${maxField} (${maxVal})`;
  }
  if (chart.watch != null) {
    const w = chart.watch;
    let watchVal: number;
    let wp: string;
    if (typeof w === "number") {
      const err = plainNumber(w, "watch");
      if (err) return err;
      watchVal = w; wp = "watch";
    } else if (isObject(w)) {
      const err = plainNumber(w.value, "watch.value");
      if (err) return err;
      watchVal = w.value as number; wp = "watch.value";
    } else {
      return `watch must be a number or object {value, label} (got ${JSON.stringify(w)})`;
    }
    if (watchVal > maxVal) return `${wp} (${watchVal}) exceeds ${maxField} (${maxVal})`;
  }
  return null;
}

/**
 * The rules of a progress block (inline-report-block's usage, the report's own `progress` block): 1–8 items, each a label, a `value` ≥ 0 and an optional
 * `max` > 0; the value may not be more than the max (without `max` the value is a percent, so at most 100). A bar that is "more than full" is the
 * worker forcing the wrong component: it should pick another one or describe the chart it wants.
 */
function checkProgress(block: Record<string, unknown>): string | null {
  const bad = list(block.items, "items", 1);
  if (bad) return bad;
  const items = block.items as unknown[];
  if (items.length > 8) return `items holds at most 8 bars (got ${items.length})`;
  for (let i = 0; i < items.length; i++) {
    const item = items[i], at = `items[${i}]`;
    if (!isObject(item)) return `${at} must be an object {label, value, max?}`;
    const wrong = label(item.label, `${at}.label`) ?? plainNumber(item.value, `${at}.value`);
    if (wrong) return wrong;
    if (item.max != null && (typeof item.max !== "number" || !(item.max > 0))) return `${at}.max must be a number above 0 (got ${JSON.stringify(item.max)})`;
    const max = typeof item.max === "number" ? item.max : 100;
    if ((item.value as number) > max) return `${at}.value ${item.value} is more than ${typeof item.max === "number" ? `its max ${max}` : "100 (without max the value is a percent)"}: a progress bar shows a part of a whole, value must be ≤ max; use another component, or describe the chart you want in a <component> instead`;
  }
  return null;
}

/**
 * The error for a `<show name>` that is no component of the library (haiku wrote `name="progress"`: nothing draws it, and the card was accepted as done with no
 * error), or null when `name` is `known`. It names the components there are, and, when the name is one of inline-report-block's types or inline-chart's kinds,
 * the component and field that mean it. `names` is the list shown to the worker (the library's, without the pin-only ones).
 */
export function unknownComponentError(name: string, known: readonly string[], names: readonly string[]): string | null {
  if (known.includes(name)) return null;
  const lower = name.trim().toLowerCase();
  const hint = REPORT_BLOCK_TYPES.some((type) => type === lower) && known.includes("inline-report-block") ? `for a ${lower} block use inline-report-block with type "${lower}". `
    : CHART_KIND_NAMES.includes(lower) && known.includes("inline-chart") ? `for a ${lower} chart use inline-chart with "kind": "${lower}". ` : "";
  const shown = names.slice(0, 40).join(", ") + (names.length > 40 ? `, … (${names.length - 40} more)` : "");
  return `is not in the library: ${hint}Use name="…" of one of these components: ${shown}`;
}

/**
 * The error of one `<show>`'s JSON for the component `name`, or null when it is fine, the component has no schema here, or the check itself could not run. Never throws.
 * `template` is the component's live template.html (the library's copy, which Maintainer may have extended): its own list of kinds / types is the one that counts.
 */
export function validateCardShow(name: string, data: string, template?: string | null): string | null {
  try {
    if (name === "inline-chart") {
      const got = read(data, "chart");
      if (!got) return null;
      return "error" in got ? got.error : checkChart(got.value, liveList(template, "KINDS") ?? CHART_KINDS);
    }
    if (name === "inline-report-block") {
      const got = read(data, "block");
      if (!got) return null;
      if ("error" in got) return got.error;
      const block = got.value;
      const types: readonly string[] = liveList(template, "TYPES") ?? REPORT_BLOCK_TYPES;
      if (!block.type) return `type is missing (${types.join(", ")})`;
      const type = block.type === "flow" ? "flowchart" : block.type;
      if (typeof type !== "string" || !types.includes(type)) return `type ${JSON.stringify(block.type)} is unknown (${types.join(", ")})`;
      if (type === "progress") return checkProgress(block);
    }
  } catch { /* a check that cannot run says nothing: the component's own drawer still shows its error card */ }
  return null;
}
