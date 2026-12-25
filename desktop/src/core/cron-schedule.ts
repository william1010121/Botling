// Time in a zone and the crontab schedule of routines (routines.ts, which re-exports them).
import { parseCronFields, type CronFields } from "../contract/cron";

// ------------------------------------------------------------------------------------------------
// Time in a zone

interface LocalParts { year: number; month: number; day: number; hour: number; minute: number; weekday: number }

const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Whether `zone` is an IANA time zone this runtime knows ("Asia/Taipei", "UTC"). */
export function isTimeZone(zone: string): boolean {
  if (!zone || typeof zone !== "string") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The system's own zone (what `TimeZone.current.identifier` is in 1.x). */
export const localZone = (): string => process.env.TZ && isTimeZone(process.env.TZ) ? process.env.TZ : Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Calendar fields of an instant in `zone` (null: the system's local time). */
export function localParts(ms: number, zone: string | null): LocalParts {
  if (zone === null) {
    const date = new Date(ms);
    return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(), hour: date.getHours(), minute: date.getMinutes(), weekday: date.getDay() };
  }
  let format = formatters.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" });
    formatters.set(zone, format);
  }
  const parts: Record<string, string> = {};
  for (const part of format.formatToParts(new Date(ms))) parts[part.type] = part.value;
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour) % 24, minute: Number(parts.minute), weekday: WEEKDAYS[parts.weekday!] ?? 0 };
}

const MINUTE = 60_000;
const floorMinute = (ms: number) => Math.floor(ms / MINUTE) * MINUTE;
const sameDay = (a: LocalParts, b: LocalParts) => a.year === b.year && a.month === b.month && a.day === b.day;

// ------------------------------------------------------------------------------------------------
// CronSchedule

/**
 * The five time fields of a crontab line: minute, hour, day of month, month, day of week.
 * `*`, numbers, ranges `1-5`, lists `1,3,5`, steps `*\/15` or `0-30/10`; day of week 0–7 (0 and 7
 * Sunday). When both day of month and day of week are restricted, either matching is enough.
 */
export class CronSchedule {
  private constructor(
    readonly text: string,
    private readonly fields: CronFields,
  ) {}

  static parse(text: string): CronSchedule | null {
    const fields = parseCronFields(text);
    if (fields === null) return null;
    const normalized = [fields.minute, fields.hour, fields.dom, fields.month, fields.dow].join(" ");
    return new CronSchedule(normalized, fields);
  }

  private dayMatches(parts: LocalParts): boolean {
    const day = this.fields.days.has(parts.day);
    const weekday = this.fields.weekdays.has(parts.weekday);
    if (this.fields.daysRestricted && this.fields.weekdaysRestricted) return day || weekday;
    if (this.fields.daysRestricted) return day;
    if (this.fields.weekdaysRestricted) return weekday;
    return true;
  }

  matches(ms: number, zone: string | null): boolean {
    const parts = localParts(ms, zone);
    return this.fields.minutes.has(parts.minute) && this.fields.hours.has(parts.hour) && this.fields.months.has(parts.month) && this.dayMatches(parts);
  }

  /** The latest minute at or before `now` on `now`'s local day when this runs (`lastTime(atOrBefore:notBefore: startOfDay)`). */
  lastTimeToday(now: number, zone: string | null): number | null {
    const today = localParts(now, zone);
    let minute = floorMinute(now);
    for (let guard = 0; guard < 2_000; guard++) {
      const parts = localParts(minute, zone);
      if (!sameDay(parts, today)) return null;
      if (!this.fields.months.has(parts.month) || !this.dayMatches(parts)) return null; // The whole day cannot match.
      if (!this.fields.hours.has(parts.hour)) { minute -= (parts.minute + 1) * MINUTE; continue; }
      if (this.fields.minutes.has(parts.minute)) return minute;
      minute -= MINUTE;
    }
    return null;
  }

  /** The first minute after `after` when this runs, within a year; null when none. */
  nextTime(after: number, zone: string | null): number | null {
    let time = floorMinute(after) + MINUTE;
    const limit = after + 366 * 24 * 3600_000;
    while (time <= limit) {
      const parts = localParts(time, zone);
      if (!this.fields.months.has(parts.month) || !this.dayMatches(parts)) { time += ((23 - parts.hour) * 60 + (60 - parts.minute)) * MINUTE; continue; }
      if (!this.fields.hours.has(parts.hour)) { time += (60 - parts.minute) * MINUTE; continue; }
      if (this.fields.minutes.has(parts.minute)) return time;
      time += MINUTE;
    }
    return null;
  }

  /** `HH:mm` when it runs once a day at one time; null otherwise. */
  get dailyTime(): { hour: number; minute: number } | null {
    if (this.fields.minutes.size !== 1 || this.fields.hours.size !== 1) return null;
    return { hour: [...this.fields.hours][0]!, minute: [...this.fields.minutes][0]! };
  }

  /** "Every day 08:15", "Weekdays 09:00", or the cron fields (English: 2.0's page is in English). */
  get description(): string {
    const { dom, month, dow, weekdays } = this.fields;
    const time = this.dailyTime;
    if (!time || dom !== "*" || month !== "*") return this.text;
    const clock = `${String(time.hour).padStart(2, "0")}:${String(time.minute).padStart(2, "0")}`;
    switch (dow) {
      case "*": return `Every day ${clock}`;
      case "1-5": return `Weekdays ${clock}`;
      case "0,6": case "6,0": case "6-7": return `Weekends ${clock}`;
      default: {
        const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
        return `${[...weekdays].sort((a, b) => a - b).map((day) => names[day]).join(", ")} ${clock}`;
      }
    }
  }
}
