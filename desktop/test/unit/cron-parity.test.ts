// Cron regression coverage: core and Web share Botling's parser. C25's effect/Cron comparison is kept below.
//
// Both schedulers get the same expression, zone and start instant. Their answers are compared as ISO strings.
// Rows that differ pin both answers and are named `DIFF[<class>]`.
//
// Differences found (classes): parse-seconds-field, parse-names, parse-step-over-max, day-fields-star-step,
// dst-gap, dst-overlap-default (identical with onDstOverlap "both"), horizon-366-days, impossible-date,
// prev-strictly-before, prev-no-day-bound, match-ignores-seconds.
import { Cron, Result } from "effect";
import { describe, expect, it } from "vitest";
import { CronSchedule } from "../../src/core/routines";
import { cronFieldValues, parseCronFields } from "../../../Web/src/cron-fields";

const MINUTE = 60_000;
type Overlap = "earlier" | "later" | "both";
/** An instant as an ISO string, "none" for no run (Botling: null) or "throws" (effect: no date found). */
type Outcome = string;

const iso = (ms: number): Outcome => new Date(ms).toISOString();
const at = (text: string): number => Date.parse(text);
const floorMinute = (ms: number): number => Math.floor(ms / MINUTE) * MINUTE;

const botlingNext = (expr: string, zone: string | null, after: number): Outcome => {
  const time = CronSchedule.parse(expr)?.nextTime(after, zone);
  if (time === undefined) throw new Error(`Botling cannot parse ${expr}`);
  return time === null ? "none" : iso(time);
};

const effectCron = (expr: string, zone: string | null, overlap?: Overlap): Cron.Cron => {
  const cron = Result.getOrNull(Cron.parse(expr, zone ?? undefined, overlap ? { onDstOverlap: overlap } : undefined));
  if (cron === null) throw new Error(`effect cannot parse ${expr}`);
  return cron;
};

const effectNext = (expr: string, zone: string | null, after: number, overlap?: Overlap): Outcome => {
  try {
    return iso(Cron.next(effectCron(expr, zone, overlap), new Date(after)).getTime());
  } catch (error) {
    if (error instanceof Error && error.message === "Unable to find cron date") return "throws";
    throw error;
  }
};

/** The calendar day of an instant in `zone` (null: the system zone), as yyyy-mm-dd. */
const dayIn = (ms: number, zone: string | null): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: zone ?? undefined, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);

/** What `lastTimeToday` answers, asked of effect: the latest run at or before `now` on `now`'s local day. */
const effectLastToday = (expr: string, zone: string | null, now: number, overlap?: Overlap): Outcome => {
  try {
    const previous = Cron.prev(effectCron(expr, zone, overlap), new Date(floorMinute(now) + 1)).getTime();
    return dayIn(previous, zone) === dayIn(now, zone) ? iso(previous) : "none";
  } catch (error) {
    if (error instanceof Error && error.message === "Unable to find cron date") return "throws";
    throw error;
  }
};

const botlingLastToday = (expr: string, zone: string | null, now: number): Outcome => {
  const time = CronSchedule.parse(expr)?.lastTimeToday(now, zone);
  if (time === undefined) throw new Error(`Botling cannot parse ${expr}`);
  return time === null ? "none" : iso(time);
};

const botlingAccepts = (expr: string): boolean => CronSchedule.parse(expr) !== null;
const effectAccepts = (expr: string): boolean => Result.isSuccess(Cron.parse(expr, "UTC"));

// ------------------------------------------------------------------------------------------------
// 1. Which expressions each side accepts

/** [expression, Botling accepts, effect accepts]. */
const PARSE_ROWS: ReadonlyArray<readonly [string, boolean, boolean]> = [
  // Both accept
  ["* * * * *", true, true], ["0 0 * * *", true, true], ["*/15 * * * *", true, true], ["0-30/10 * * * *", true, true],
  ["1,3,5 * * * *", true, true], ["5/10 * * * *", true, true], ["0 0 * * 7", true, true], ["0 0 * * 5-7", true, true],
  ["0 0 1,15 * *", true, true], ["59 23 31 12 6", true, true], ["  0 0 * * *  ", true, true], ["0\t0\t*\t*\t*", true, true],
  ["*/1 * * * *", true, true], ["0 0 * * 0-7", true, true], ["1-5/2 * * * *", true, true], ["0 0 */2 * *", true, true],
  // Both refuse
  ["", false, false], ["* * * *", false, false], ["60 * * * *", false, false], ["* 24 * * *", false, false],
  ["0 0 0 * *", false, false], ["0 0 32 * *", false, false], ["0 0 * 0 *", false, false], ["0 0 * 13 *", false, false],
  ["0 0 * * 8", false, false], ["*/0 * * * *", false, false], ["1-5/0 * * * *", false, false], ["5-1 * * * *", false, false],
  ["1,,2 * * * *", false, false], ["1- * * * *", false, false], ["-1 * * * *", false, false], ["1.5 * * * *", false, false],
  ["+1 * * * *", false, false], ["0x1 * * * *", false, false], ["@daily", false, false], ["L * * * *", false, false],
  ["*/5/2 * * * *", false, false], ["1--2 * * * *", false, false], ["1-2-3 * * * *", false, false], ["a * * * *", false, false],
  // DIFF[parse-seconds-field]: effect reads six fields as seconds-first
  ["* * * * * *", false, true], ["0 0 0 * * *", false, true], ["*/10 * * * * *", false, true],
  // DIFF[parse-names]: effect knows jan..dec and sun..sat
  ["0 0 1 jan *", false, true], ["0 0 * * mon", false, true], ["0 0 * * Mon-Fri", false, true], ["0 0 * dec *", false, true],
  // DIFF[parse-step-over-max]: Botling reads `*/60` as "at 0"; effect refuses a step above the field's maximum
  ["*/60 * * * *", true, false], ["5/70 * * * *", true, false], ["0 0 */32 * *", true, false], ["0 0 * * */8", true, false],
];

describe("cron parity: which expressions parse", () => {
  const rows = (accepts: (row: readonly [string, boolean, boolean]) => boolean) => PARSE_ROWS.filter(accepts).map((row) => row[0]);
  it("covers 50+ expressions", () => expect(PARSE_ROWS.length).toBeGreaterThanOrEqual(50));
  it("Botling accepts exactly the rows marked so", () => {
    expect(PARSE_ROWS.filter(([expr, botling]) => botlingAccepts(expr) !== botling).map((row) => row[0])).toEqual([]);
  });
  it("effect accepts exactly the rows marked so", () => {
    expect(PARSE_ROWS.filter(([expr, , effect]) => effectAccepts(expr) !== effect).map((row) => row[0])).toEqual([]);
  });
  it("same verdict on every row outside the three DIFF classes", () => {
    expect(rows(([, botling, effect]) => botling === effect).length).toBe(PARSE_ROWS.length - 11);
  });
  it("DIFF[parse-seconds-field]: Botling needs five fields, effect takes five or six", () => {
    expect(botlingAccepts("* * * * * *")).toBe(false);
    expect(effectAccepts("* * * * * *")).toBe(true);
  });
  it("DIFF[parse-names]: Botling has no month or weekday names", () => {
    expect(botlingAccepts("0 0 * * mon")).toBe(false);
    expect(effectAccepts("0 0 * * mon")).toBe(true);
  });
  it("DIFF[parse-step-over-max]: a step above the field maximum", () => {
    expect(botlingAccepts("*/60 * * * *")).toBe(true);
    expect(effectAccepts("*/60 * * * *")).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------
// 2. Next run: ~200 generated expressions

/** Zones: no DST (Asia/Taipei, UTC), US DST, EU DST. */
const ZONES = ["UTC", "Asia/Taipei", "America/New_York", "Europe/Berlin"] as const;

/** Start instants away from every DST change and Feb 29 horizon, with milliseconds, month and year ends. */
const STARTS: readonly number[] = [
  at("2026-01-15T10:07:30.000Z"), at("2026-05-20T23:59:59.999Z"), at("2026-07-04T12:00:00.000Z"),
  at("2026-12-31T23:59:00.000Z"), at("2027-02-28T22:30:00.000Z"), at("2028-02-28T23:00:00.000Z"),
];

const POOLS = {
  minute: ["0", "30", "*/15", "5,35", "10-20/5", "*", "0-59/20"],
  hour: ["*", "0", "9", "*/6", "8-18", "0,12", "23"],
  dom: ["*", "1", "15", "31", "1,15", "10-20/5", "29"],
  month: ["*", "1", "5", "6-8", "*/3", "12"],
  dow: ["*", "1", "0", "7", "1-5", "0,6", "5-7"],
} as const;

/** Both day fields set, neither starting with `*`: Botling and effect both run when either matches. */
const DAY_OR_DAY: readonly string[] = [
  "0 9 1 * 1", "0 9 13 * 5", "30 8 1,15 * 1-5", "0 0 29 * 0", "0 0 31 * 6", "0 0 1 1 1", "15 6 10-20/5 * 0,6", "0 12 15 6-8 5", "45 23 28 * 7", "0 0 1,15 */3 1",
];

function generated(count: number): string[] {
  const sizes = [POOLS.minute.length, POOLS.hour.length, POOLS.dom.length, POOLS.month.length, POOLS.dow.length];
  const total = sizes.reduce((product, size) => product * size, 1);
  const result: string[] = [];
  for (let i = 0; i < count; i++) {
    let rest = (i * 71) % total; // 71 and the total share no factor, so no combination repeats
    const picks = sizes.map((size) => { const pick = rest % size; rest = Math.floor(rest / size); return pick; });
    result.push([POOLS.minute[picks[0]!], POOLS.hour[picks[1]!], POOLS.dom[picks[2]!], POOLS.month[picks[3]!], POOLS.dow[picks[4]!]].join(" "));
  }
  return result;
}

const EXPRESSIONS: readonly string[] = [...generated(200), ...DAY_OR_DAY];

describe("cron parity: next run after a start instant", () => {
  it("has 200+ expressions, all accepted by both parsers", () => {
    expect(EXPRESSIONS.length).toBeGreaterThanOrEqual(200);
    expect(EXPRESSIONS.filter((expr) => !botlingAccepts(expr) || !effectAccepts(expr))).toEqual([]);
  });

  it.each(ZONES)("identical answers in %s", (zone) => {
    const differences: string[] = [];
    let concrete = 0;
    for (const expr of EXPRESSIONS) {
      for (const start of STARTS) {
        const botling = botlingNext(expr, zone, start);
        const effect = effectNext(expr, zone, start);
        if (botling !== "none" && botling !== "throws") concrete++;
        if (botling !== effect) differences.push(`${expr} after ${iso(start)}: botling ${botling}, effect ${effect}`);
      }
    }
    expect(differences).toEqual([]);
    expect(concrete).toBeGreaterThanOrEqual(EXPRESSIONS.length * STARTS.length * 0.95);
  });

  it("identical in the system zone (no zone given to either side)", () => {
    const differences: string[] = [];
    for (const expr of EXPRESSIONS.slice(0, 60)) {
      for (const start of STARTS) {
        const botling = botlingNext(expr, null, start);
        const effect = effectNext(expr, null, start);
        if (botling !== effect) differences.push(`${expr} after ${iso(start)}: botling ${botling}, effect ${effect}`);
      }
    }
    expect(differences).toEqual([]);
  });

  it("anchors: a known Friday-the-13th-or-1st-of-month answer, so equal is not just both empty", () => {
    expect(botlingNext("0 9 13 * 5", "UTC", at("2026-03-01T00:00:00Z"))).toBe("2026-03-06T09:00:00.000Z");
    expect(effectNext("0 9 13 * 5", "UTC", at("2026-03-01T00:00:00Z"))).toBe("2026-03-06T09:00:00.000Z");
  });

  it("the start is excluded: an exact match returns the following run, milliseconds are dropped", () => {
    expect(botlingNext("0 9 * * *", "UTC", at("2026-03-01T09:00:00.000Z"))).toBe("2026-03-02T09:00:00.000Z");
    expect(effectNext("0 9 * * *", "UTC", at("2026-03-01T09:00:00.000Z"))).toBe("2026-03-02T09:00:00.000Z");
    expect(botlingNext("* * * * *", "UTC", at("2026-03-01T09:00:59.999Z"))).toBe("2026-03-01T09:01:00.000Z");
    expect(effectNext("* * * * *", "UTC", at("2026-03-01T09:00:59.999Z"))).toBe("2026-03-01T09:01:00.000Z");
  });
});

// ------------------------------------------------------------------------------------------------
// 3. Day-of-month and day-of-week together

describe("cron parity: day-of-month and day-of-week", () => {
  // Start Wednesday 2026-03-04 00:00Z. Thursdays: 5, 12; the 1st and 15th: Mar 15 (Sunday).
  const wednesday = at("2026-03-04T00:00:00Z");
  it("both restricted without a leading `*`: either matches, on both sides", () => {
    expect(botlingNext("0 0 15 * 4", "UTC", wednesday)).toBe("2026-03-05T00:00:00.000Z");
    expect(effectNext("0 0 15 * 4", "UTC", wednesday)).toBe("2026-03-05T00:00:00.000Z");
  });
  it("`*/1` in the day-of-month field and a weekday: same answer (effect treats `*/1` as `*`; Botling's OR still covers a Monday)", () => {
    expect(botlingNext("0 0 */1 * 4", "UTC", wednesday)).toBe("2026-03-05T00:00:00.000Z");
    expect(effectNext("0 0 */1 * 4", "UTC", wednesday)).toBe("2026-03-05T00:00:00.000Z");
  });
  it("DIFF[day-fields-star-step]: `*/2` in day-of-month and a weekday: Botling ORs, effect ANDs (as Vixie cron does)", () => {
    // `*/2` is the odd days 1,3,5,...; Botling runs on any odd day or any Monday (Thu 5th), effect only on an odd Monday (Mon 9th).
    expect(botlingNext("0 0 */2 * 1", "UTC", wednesday)).toBe("2026-03-05T00:00:00.000Z");
    expect(effectNext("0 0 */2 * 1", "UTC", wednesday)).toBe("2026-03-09T00:00:00.000Z");
  });
  it("DIFF[day-fields-star-step]: `*/2` in day-of-week and a day of month", () => {
    // `*/2` is Sun, Tue, Thu, Sat: Botling runs on Thursday the 5th or the 10th; effect needs the 10th to be one of those days (Tue Mar 10).
    expect(botlingNext("0 0 10 * */2", "UTC", wednesday)).toBe("2026-03-05T00:00:00.000Z");
    expect(effectNext("0 0 10 * */2", "UTC", wednesday)).toBe("2026-03-10T00:00:00.000Z");
  });
});

// ------------------------------------------------------------------------------------------------
// 4. DST

interface DstRow {
  readonly name: string;
  readonly expr: string;
  readonly zone: string;
  readonly start: string;
  /** Botling's answer. */
  readonly botling: Outcome;
  /** effect with the default `onDstOverlap` ("earlier"). */
  readonly effect: Outcome;
  /** effect with `onDstOverlap: "both"`. */
  readonly both: Outcome;
}

const DST_ROWS: readonly DstRow[] = [
  // Gap: US 2026-03-08 02:00 -> 03:00 (07:00Z); EU 2026-03-29 02:00 -> 03:00 (01:00Z)
  { name: "dst-gap: 02:30 does not exist (New York)", expr: "30 2 * * *", zone: "America/New_York", start: "2026-03-07T12:00:00Z", botling: "2026-03-09T06:30:00.000Z", effect: "2026-03-08T07:30:00.000Z", both: "2026-03-08T07:30:00.000Z" },
  { name: "dst-gap: 02:30 does not exist (Berlin)", expr: "30 2 * * *", zone: "Europe/Berlin", start: "2026-03-28T12:00:00Z", botling: "2026-03-30T00:30:00.000Z", effect: "2026-03-29T01:30:00.000Z", both: "2026-03-29T01:30:00.000Z" },
  { name: "dst-gap: every 15 minutes in the missing hour", expr: "*/15 2 * * *", zone: "America/New_York", start: "2026-03-08T06:00:00Z", botling: "2026-03-09T06:00:00.000Z", effect: "2026-03-08T07:00:00.000Z", both: "2026-03-08T07:00:00.000Z" },
  { name: "same: the hour after the gap, hourly", expr: "0 * * * *", zone: "America/New_York", start: "2026-03-08T06:30:00Z", botling: "2026-03-08T07:00:00.000Z", effect: "2026-03-08T07:00:00.000Z", both: "2026-03-08T07:00:00.000Z" },
  { name: "same: a daily 09:00 keeps its wall time across the gap", expr: "0 9 * * *", zone: "America/New_York", start: "2026-03-07T15:00:00Z", botling: "2026-03-08T13:00:00.000Z", effect: "2026-03-08T13:00:00.000Z", both: "2026-03-08T13:00:00.000Z" },
  { name: "same: a daily 09:00 keeps its wall time across the gap (Berlin)", expr: "0 9 * * *", zone: "Europe/Berlin", start: "2026-03-28T09:00:00Z", botling: "2026-03-29T07:00:00.000Z", effect: "2026-03-29T07:00:00.000Z", both: "2026-03-29T07:00:00.000Z" },
  // Overlap: US 2026-11-01 02:00 -> 01:00 (06:00Z); EU 2026-10-25 03:00 -> 02:00 (01:00Z)
  { name: "same: before the overlap, hourly", expr: "0 * * * *", zone: "America/New_York", start: "2026-11-01T04:30:00Z", botling: "2026-11-01T05:00:00.000Z", effect: "2026-11-01T05:00:00.000Z", both: "2026-11-01T05:00:00.000Z" },
  { name: "dst-overlap-default: hourly, second 01:00 (New York)", expr: "0 * * * *", zone: "America/New_York", start: "2026-11-01T05:30:00Z", botling: "2026-11-01T06:00:00.000Z", effect: "2026-11-01T07:00:00.000Z", both: "2026-11-01T06:00:00.000Z" },
  { name: "dst-overlap-default: 01:30 happens twice (New York)", expr: "30 1 * * *", zone: "America/New_York", start: "2026-11-01T05:45:00Z", botling: "2026-11-01T06:30:00.000Z", effect: "2026-11-02T06:30:00.000Z", both: "2026-11-01T06:30:00.000Z" },
  { name: "dst-overlap-default: 02:30 happens twice (Berlin)", expr: "30 2 * * *", zone: "Europe/Berlin", start: "2026-10-25T00:45:00Z", botling: "2026-10-25T01:30:00.000Z", effect: "2026-10-26T01:30:00.000Z", both: "2026-10-25T01:30:00.000Z" },
  { name: "same: first 02:30 in Berlin", expr: "30 2 * * *", zone: "Europe/Berlin", start: "2026-10-24T12:00:00Z", botling: "2026-10-25T00:30:00.000Z", effect: "2026-10-25T00:30:00.000Z", both: "2026-10-25T00:30:00.000Z" },
  { name: "same: a daily 09:00 keeps its wall time across the overlap", expr: "0 9 * * *", zone: "America/New_York", start: "2026-10-31T14:00:00Z", botling: "2026-11-01T14:00:00.000Z", effect: "2026-11-01T14:00:00.000Z", both: "2026-11-01T14:00:00.000Z" },
  // Half-hour DST (Lord Howe: 02:00 -> 02:30 on 2026-10-04, instant 15:30Z the day before)
  { name: "dst-gap: every 20 minutes across Lord Howe's 30-minute gap", expr: "*/20 * * * *", zone: "Australia/Lord_Howe", start: "2026-10-03T15:10:00Z", botling: "2026-10-03T15:40:00.000Z", effect: "2026-10-03T15:30:00.000Z", both: "2026-10-03T15:30:00.000Z" },
  { name: "dst-gap: Lord Howe 02:10 does not exist", expr: "10 2 * * *", zone: "Australia/Lord_Howe", start: "2026-10-03T12:00:00Z", botling: "2026-10-04T15:10:00.000Z", effect: "2026-10-03T15:40:00.000Z", both: "2026-10-03T15:40:00.000Z" },
];

describe("cron parity: DST gaps and overlaps", () => {
  it.each(DST_ROWS)("$name", ({ expr, zone, start, botling, effect, both }) => {
    expect(botlingNext(expr, zone, at(start))).toBe(botling);
    expect(effectNext(expr, zone, at(start))).toBe(effect);
    expect(effectNext(expr, zone, at(start), "both")).toBe(both);
  });

  it("DIFF[dst-overlap-default]: with onDstOverlap \"both\" effect answers as Botling on every overlap row", () => {
    const overlapRows = DST_ROWS.filter((row) => row.name.startsWith("dst-overlap-default"));
    expect(overlapRows.length).toBe(3);
    expect(overlapRows.filter((row) => row.both !== row.botling).map((row) => row.name)).toEqual([]);
    expect(overlapRows.filter((row) => row.effect === row.botling).map((row) => row.name)).toEqual([]);
  });

  it("DIFF[dst-gap]: Botling skips a wall time that does not exist; effect moves it forward by the length of the gap, whatever the policy", () => {
    const gapRows = DST_ROWS.filter((row) => row.name.startsWith("dst-gap"));
    expect(gapRows.length).toBe(5);
    expect(gapRows.filter((row) => row.effect === row.botling).map((row) => row.name)).toEqual([]);
    expect(gapRows.filter((row) => row.both !== row.effect).map((row) => row.name)).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------
// 5. Search horizon and dates that never exist

describe("cron parity: horizon and impossible dates", () => {
  it("DIFF[horizon-366-days]: Botling gives up after 366 days, effect finds the next Feb 29", () => {
    expect(botlingNext("0 0 29 2 *", "UTC", at("2026-03-01T00:00:00Z"))).toBe("none");
    expect(effectNext("0 0 29 2 *", "UTC", at("2026-03-01T00:00:00Z"))).toBe("2028-02-29T00:00:00.000Z");
  });
  it("same: Feb 29 within a year of the start", () => {
    expect(botlingNext("0 0 29 2 *", "UTC", at("2027-03-01T00:00:00Z"))).toBe("2028-02-29T00:00:00.000Z");
    expect(effectNext("0 0 29 2 *", "UTC", at("2027-03-01T00:00:00Z"))).toBe("2028-02-29T00:00:00.000Z");
  });
  it("DIFF[impossible-date]: Feb 30 and Apr 31 — Botling returns null, effect throws \"Unable to find cron date\"", () => {
    for (const expr of ["0 0 30 2 *", "0 0 31 4 *"]) {
      expect(botlingNext(expr, "UTC", at("2026-03-01T00:00:00Z"))).toBe("none");
      expect(effectNext(expr, "UTC", at("2026-03-01T00:00:00Z"))).toBe("throws");
    }
  });
  it("same: day 31 skips the short months", () => {
    expect(botlingNext("0 0 31 * *", "UTC", at("2026-04-01T00:00:00Z"))).toBe("2026-05-31T00:00:00.000Z");
    expect(effectNext("0 0 31 * *", "UTC", at("2026-04-01T00:00:00Z"))).toBe("2026-05-31T00:00:00.000Z");
  });
});

// ------------------------------------------------------------------------------------------------
// 6. "Latest run today" (lastTimeToday) against effect's prev

const LAST_NOWS: readonly number[] = [
  at("2026-01-15T10:07:30.000Z"), at("2026-05-20T23:59:59.999Z"), at("2026-07-04T09:00:00.000Z"), at("2026-07-04T12:00:00.000Z"),
];

describe("cron parity: latest run today vs Cron.prev (adapted: prev from one millisecond past the minute, same local day only)", () => {
  it.each(["UTC", "America/New_York", "Europe/Berlin"] as const)("identical answers in %s", (zone) => {
    const differences: string[] = [];
    let concrete = 0;
    for (const expr of EXPRESSIONS.slice(0, 120)) {
      for (const now of LAST_NOWS) {
        const botling = botlingLastToday(expr, zone, now);
        const effect = effectLastToday(expr, zone, now);
        if (botling !== "none") concrete++;
        if (botling !== effect) differences.push(`${expr} at ${iso(now)}: botling ${botling}, effect ${effect}`);
      }
    }
    expect(differences).toEqual([]);
    expect(concrete).toBeGreaterThanOrEqual(20);
  });

  it("same on a match exactly at `now`: Botling is at-or-before", () => {
    expect(botlingLastToday("0 9 * * *", "UTC", at("2026-07-04T09:00:00.000Z"))).toBe("2026-07-04T09:00:00.000Z");
    expect(effectLastToday("0 9 * * *", "UTC", at("2026-07-04T09:00:00.000Z"))).toBe("2026-07-04T09:00:00.000Z");
  });

  it("DIFF[prev-strictly-before]: raw Cron.prev(now) on a match at `now` returns the run before it", () => {
    const now = at("2026-07-04T09:00:00.000Z");
    expect(iso(Cron.prev(effectCron("0 9 * * *", "UTC"), new Date(now)).getTime())).toBe("2026-07-03T09:00:00.000Z");
    expect(botlingLastToday("0 9 * * *", "UTC", now)).toBe("2026-07-04T09:00:00.000Z");
  });

  it("DIFF[prev-no-day-bound]: Cron.prev walks into earlier days, Botling answers null when nothing ran today", () => {
    const now = at("2026-07-04T08:00:00.000Z");
    expect(botlingLastToday("0 9 * * *", "UTC", now)).toBe("none");
    expect(iso(Cron.prev(effectCron("0 9 * * *", "UTC"), new Date(floorMinute(now) + 1)).getTime())).toBe("2026-07-03T09:00:00.000Z");
  });

  it("DIFF[dst-gap]: a run in the missing hour — Botling none today, effect moves it forward by the gap", () => {
    const now = at("2026-03-08T12:00:00Z");
    expect(botlingLastToday("30 2 * * *", "America/New_York", now)).toBe("none");
    expect(effectLastToday("30 2 * * *", "America/New_York", now)).toBe("2026-03-08T07:30:00.000Z");
  });

  it("DIFF[dst-overlap-default]: 01:30 twice — Botling the second one, effect the first unless \"both\"", () => {
    const now = at("2026-11-01T12:00:00Z");
    expect(botlingLastToday("30 1 * * *", "America/New_York", now)).toBe("2026-11-01T06:30:00.000Z");
    expect(effectLastToday("30 1 * * *", "America/New_York", now)).toBe("2026-11-01T05:30:00.000Z");
    expect(effectLastToday("30 1 * * *", "America/New_York", now, "both")).toBe("2026-11-01T06:30:00.000Z");
  });
});

// ------------------------------------------------------------------------------------------------
// 7. matches() against Cron.match

describe("cron parity: matches(instant) vs Cron.match", () => {
  it.each(["UTC", "America/New_York", "Europe/Berlin"] as const)("identical on each run time and the minutes beside it in %s", (zone) => {
    const differences: string[] = [];
    let checked = 0;
    for (const expr of EXPRESSIONS.slice(0, 100)) {
      const botling = CronSchedule.parse(expr)!;
      const cron = effectCron(expr, zone);
      for (const start of STARTS) {
        const run = botling.nextTime(start, zone);
        if (run === null) continue;
        for (const instant of [run - MINUTE, run, run + MINUTE]) {
          checked++;
          if (botling.matches(instant, zone) !== Cron.match(cron, new Date(instant))) differences.push(`${expr} at ${iso(instant)}`);
        }
      }
    }
    expect(differences).toEqual([]);
    expect(checked).toBeGreaterThanOrEqual(1_000);
  });

  it("DIFF[match-ignores-seconds]: Botling matches the whole minute, effect only second 0", () => {
    const instant = at("2026-07-04T09:00:30.000Z");
    expect(CronSchedule.parse("0 9 * * *")!.matches(instant, "UTC")).toBe(true);
    expect(Cron.match(effectCron("0 9 * * *", "UTC"), new Date(instant))).toBe(false);
  });
});


describe("core and Web cron parser compatibility", () => {
  it.each(PARSE_ROWS)("preserves acceptance or null on %j", (expr, accepted) => {
    expect(CronSchedule.parse(expr) !== null).toBe(accepted);
    expect(parseCronFields(expr) !== null).toBe(accepted);
  });

  it.each([
    ["3,1,1-2", 0, 59, [1, 2, 3]],
    ["*/15", 0, 59, [0, 15, 30, 45]],
    ["50/5", 0, 59, [50, 55]],
    ["00-30/10,35", 0, 59, [0, 10, 20, 30, 35]],
    ["5-7", 0, 7, [5, 6, 7]],
    ["0,7", 0, 7, [0, 7]],
    ["*/90", 1, 31, [1]],
    ["0", 1, 31, null],
    ["8", 0, 7, null],
    ["1,,2", 0, 59, null],
    ["5-2", 0, 59, null],
    ["1-2-3", 0, 59, null],
    ["*/0", 0, 59, null],
    ["*/2/3", 0, 59, null],
    ["*-5", 0, 59, null],
    [" 5", 0, 59, null],
    ["5\n", 0, 59, null],
  ] as const)("expands Web field %j in %i..%i", (field, low, high, expected) => {
    expect(cronFieldValues(field, low, high)).toEqual(expected);
  });

  it("keeps Web field spellings and iteration order, and the core's normalized schedule", () => {
    const expr = "  30,00,15\t9-12/2  15,1 4,3 5-7\n";
    const fields = parseCronFields(expr)!;
    expect([fields.minute, fields.hour, fields.dom, fields.month, fields.dow]).toEqual(["30,00,15", "9-12/2", "15,1", "4,3", "5-7"]);
    expect([...fields.minutes]).toEqual([0, 15, 30]);
    expect([...fields.hours]).toEqual([9, 11]);
    expect([...fields.days]).toEqual([1, 15]);
    expect([...fields.months]).toEqual([3, 4]);
    expect([...fields.weekdays]).toEqual([5, 6, 0]);
    expect([fields.daysRestricted, fields.weekdaysRestricted]).toEqual([true, true]);
    const core = CronSchedule.parse(expr)!;
    expect(core.text).toBe("30,00,15 9-12/2 15,1 4,3 5-7");
    expect(core.description).toBe(core.text);
    expect(core.nextTime(at("2026-03-01T08:59:00Z"), "UTC")).toBe(at("2026-03-01T09:00:00Z"));
    expect(core.nextTime(at("2026-03-02T09:00:00Z"), "UTC")).toBe(at("2026-03-06T09:00:00Z"));
  });

  it.each([
    ["*", [0, 1, 2, 3, 4, 5, 6], false, "Every day 09:00", "2026-03-05T09:00:00Z"],
    ["0", [0], true, "Sun 09:00", "2026-03-08T09:00:00Z"],
    ["7", [0], true, "Sun 09:00", "2026-03-08T09:00:00Z"],
    ["0,7", [0], true, "Sun 09:00", "2026-03-08T09:00:00Z"],
    ["5-7", [5, 6, 0], true, "Sun, Fri, Sat 09:00", "2026-03-06T09:00:00Z"],
    ["6-7", [6, 0], true, "Weekends 09:00", "2026-03-07T09:00:00Z"],
    ["*/7", [0], true, "Sun 09:00", "2026-03-08T09:00:00Z"],
  ] as const)("keeps weekday iteration, description and next run for %s", (dow, weekdays, restricted, description, next) => {
    const expr = `0 9 * * ${dow}`;
    const fields = parseCronFields(expr)!;
    expect([...fields.weekdays]).toEqual(weekdays);
    expect([fields.daysRestricted, fields.weekdaysRestricted]).toEqual([false, restricted]);
    const core = CronSchedule.parse(expr)!;
    expect(core.description).toBe(description);
    expect(core.nextTime(at("2026-03-05T00:00:00Z"), "UTC")).toBe(at(next));
  });
});
