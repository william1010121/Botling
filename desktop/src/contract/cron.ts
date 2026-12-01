// The five numeric cron fields shared by routine scheduling and the Web schedule display.

/** A parsed five-field cron line. `minute`..`dow` are the fields as written; the sets are what they mean. */
export interface CronFields {
  minute: string;
  hour: string;
  dom: string;
  month: string;
  dow: string;
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  /** Days of the month, 1-31. */
  days: ReadonlySet<number>;
  /** Months, 1-12. */
  months: ReadonlySet<number>;
  /** Days of the week as `Date#getDay` counts them: 0 is Sunday; a written 7 is folded into 0. */
  weekdays: ReadonlySet<number>;
  /** The day-of-month / day-of-week field is not "*" (when both are, a day matches if either does). */
  daysRestricted: boolean;
  weekdaysRestricted: boolean;
}

/** Expand a field to distinct ascending values, or null for invalid syntax or bounds. */
export function cronFieldValues(field: string, low: number, high: number): number[] | null {
  const result = new Set<number>();
  for (const part of field.split(",")) {
    const pieces = part.split("/");
    if (pieces.length > 2) return null;
    const step = pieces.length === 2 ? int(pieces[1]!) : 1;
    if (step === null || step <= 0) return null;
    let from: number, to: number;
    const head = pieces[0]!;
    if (head === "*") { from = low; to = high; }
    else if (head.includes("-")) {
      const [a, b] = head.split("-");
      const x = int(a ?? ""), y = int(b ?? "");
      if (x === null || y === null || x > y || x < low || y > high || head.split("-").length !== 2) return null;
      from = x; to = y;
    } else {
      const single = int(head);
      if (single === null || single < low || single > high) return null;
      from = single; to = pieces.length === 2 ? high : single;
    }
    if (from > to) return null;
    for (let value = from; value <= to; value += step) result.add(value);
  }
  return [...result].sort((a, b) => a - b);
}

const int = (text: string): number | null => (/^\d+$/.test(text) ? Number(text) : null);

/** Five whitespace-separated cron fields, or null when the line is not exactly that (fail closed: a wrong field means no schedule). */
export function parseCronFields(expr: string): CronFields | null {
  const fields = expr.split(/\s+/).filter(Boolean);
  if (fields.length !== 5) return null;
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  const minutes = cronFieldValues(minute, 0, 59);
  const hours = cronFieldValues(hour, 0, 23);
  const days = cronFieldValues(dom, 1, 31);
  const months = cronFieldValues(month, 1, 12);
  const weekdays = cronFieldValues(dow, 0, 7);
  if (!minutes || !hours || !days || !months || !weekdays) return null;
  return {
    minute, hour, dom, month, dow,
    minutes: new Set(minutes),
    hours: new Set(hours),
    days: new Set(days),
    months: new Set(months),
    // Keep the numeric field order when iterating the Web API, then fold Sunday 7 into 0.
    weekdays: new Set(weekdays.map((value) => value % 7)),
    daysRestricted: dom !== "*",
    weekdaysRestricted: dow !== "*",
  };
}
