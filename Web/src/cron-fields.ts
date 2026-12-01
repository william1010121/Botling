// Five cron fields as typed sets: the one parser behind the chat page's background-work row (tasks.ts, localized words and the next
// fire time) and the shared English routine words (routine-words.ts). Pure, no DOM, no i18n. Core's `CronSchedule`
// (desktop/src/core/routines.ts) is a separate copy on purpose: its "day-of-month OR day-of-week" and same-day catch-up rules
// need their own comparison before it may share this.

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

const PART = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/;

/** A cron field ("*", "5", "1-5", "1,3", "*\/15", "0-30/10") as its values, ascending; null when it is not one or leaves its range. */
export function cronFieldValues(field: string, low: number, high: number): number[] | null {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const match = PART.exec(part);
    if (!match) return null;
    const from = match[1] === undefined ? low : Number(match[1]);
    const to = match[1] === undefined ? high : match[2] === undefined ? (match[3] === undefined ? from : high) : Number(match[2]);
    const step = match[3] === undefined ? 1 : Number(match[3]);
    if (step < 1 || from < low || to > high || from > to) return null;
    for (let value = from; value <= to; value += step) out.add(value);
  }
  return [...out].sort((a, b) => a - b);
}

/** Five whitespace-separated cron fields, or null when the line is not exactly that (fail closed: a wrong field means no schedule). */
export function parseCronFields(expr: string): CronFields | null {
  const fields = expr.trim().split(/\s+/);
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
    weekdays: new Set(weekdays.map((value) => value % 7)),
    daysRestricted: dom !== "*",
    weekdaysRestricted: dow !== "*",
  };
}
