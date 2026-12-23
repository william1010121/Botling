// Routines, ported from the Swift app's Routines.swift and ScheduledRoutines.swift:
//
// - `routines.cron` in the bot's working folder: one job per line in crontab format
//   ("15 8 * * * Daily summary: …"), which the bot edits itself; a leading # pauses a job. They run
//   in the system's local time. A job is due when its latest time today has passed and it has not
//   run since (bot.json `routineRuns`, 1.x's key); a job seen for the first time starts from now.
// - `scheduled-routines.json` beside it: app-owned schedules (Codex's `app_routines` tool and the
//   app's own UI): once (`at`, an instant) or recurring (`cron` in an IANA time zone). Each change is
//   a short locked read/modify/atomic-write transaction (durable/atomic.ts, as Phase 0's removed JobStore);
//   persistence precedes dispatch: a job is written `claimed` before it is handed to the bot and
//   `fired`/`pending` after, so a crash in between leaves it `claimed` — shown as
//   `delivery_uncertain` and never sent again. Corrupt state is reported, never read as empty.
//
// Routines run only while the app runs (decided for 2.0); a once job missed while it was closed
// runs at the next check, a recurring one catches up only today, in its saved time zone.
//
// The file format is 1.x's (Swift JSONEncoder: dates as seconds since 2001-01-01, nil keys left
// out), so either app can read the other's file. 2.0 locks with its own lock file
// (`scheduled-routines.json.botling2.lock`, not 1.x's flock).
import { isEngine, type Engine } from "./heads";
import { routineWake, routineWakeMain } from "./prompt-arch/notes";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { withFileLock, writeFileAtomic } from "./durable/atomic";
import { fromSwiftDate, toSwiftDate } from "./store/records";
import type { RoutineWait } from "./routine-wait";
import { watchCommand, watchLine } from "./routine-watch";
import { parseCronFields, type CronFields } from "../contract/cron";
import { z } from "zod";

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

// ------------------------------------------------------------------------------------------------
// routines.cron

export interface Routine {
  /** "<cron> <task>": what makes it the same job across edits elsewhere. */
  id: string;
  schedule: CronSchedule;
  /** As written: "Name: what to do", or "Name: @file". */
  task: string;
  /** A line starting with # is paused. */
  enabled: boolean;
  /** "@once Name: what to do": runs at the next check, then the app takes the line out (a script waking its bot). */
  once?: boolean;
}

export function routine(schedule: CronSchedule, task: string, enabled = true): Routine {
  return { id: `${schedule.text} ${task}`, schedule, task, enabled };
}

/** A one-shot line's job; its schedule (every minute) is only there for the views that read one. */
export function onceRoutine(task: string, enabled = true): Routine {
  return { id: `${ONCE} ${task}`, schedule: CronSchedule.parse("* * * * *")!, task, enabled, once: true };
}

/** What starts a one-shot line in place of the five cron fields. */
export const ONCE = "@once";

/** Where "Name: what to do" divides: the first full-width "：", or ":" followed by a space or the end. */
function nameEnd(task: string): { name: string; rest: string } | null {
  const chars = [...task];
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i]!;
    const next = chars[i + 1];
    if (char === "：" || (char === ":" && (next === undefined || /\s/.test(next)))) {
      const name = chars.slice(0, i).join("").trim();
      return name ? { name, rest: chars.slice(i + 1).join("") } : null;
    }
  }
  return null;
}

export function routineTitle(task: string): string {
  const parts = nameEnd(task);
  if (parts) return parts.name;
  const chars = [...task];
  return chars.length > 16 ? `${chars.slice(0, 16).join("")}…` : task;
}

export function routineInstruction(task: string): string {
  const parts = nameEnd(task);
  return parts ? parts.rest.trim() : task;
}

/** `@path`: a file the bot should open and follow. */
export function routineFile(task: string): string | null {
  const text = routineInstruction(task);
  if (!text.startsWith("@")) return null;
  const path = text.slice(1).trim();
  return path || null;
}

const routineLine = (job: Routine) => `${job.enabled ? "" : "#"}${job.once ? ONCE : job.schedule.text} ${job.task}`;

/** `15 8 * * * Daily summary: …`, with an optional leading # for paused; plain comments are not jobs. */
export function parseRoutine(line: string): Routine | null {
  let text = line.trim();
  let enabled = true;
  if (text.startsWith("#")) {
    enabled = false;
    text = text.slice(1).trim();
  }
  const once = /^@once\s+([\s\S]+)$/.exec(text);
  if (once) return once[1]!.trim() ? onceRoutine(once[1]!.trim(), enabled) : null;
  const match = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+([\s\S]+)$/.exec(text);
  if (!match) return null;
  const schedule = CronSchedule.parse(match.slice(1, 6).join(" "));
  const task = match[6]!.trim();
  if (!schedule || !task) return null;
  return routine(schedule, task, enabled);
}

export const ROUTINE_HEADER = [
  "# Routines: one job per line, crontab format.",
  "# minute hour day month weekday  Name: what to do (a one-line prompt, or @file-path to follow that file)",
  "# A leading # pauses a job; deleting the whole line removes it.",
];

export const DAILY_SUMMARY = "15 8 * * * Daily summary: Read each project's memory file; list what is waiting on the user first, then one line of current status per project, 5 lines at most. Do not wake the managers.";

/** How often the core rereads routines.cron and the app-owned schedules (1.x: 30 s; 15 s so a script's @once line wakes its bot sooner). */
export const ROUTINE_TICK_MS = 15_000;

export class RoutineError extends Error {}

/**
 * One `app_routines` call, as every engine's coordinator makes it (Codex's dynamic tool, Claude's and Antigravity's botling
 * MCP server): the bot's scheduled-routines.json (null: none for this session) and the payload the model reads.
 */
export function appRoutinesCall(file: string | null | undefined, args: Record<string, unknown>, creatorEngine?: Engine): { payload: Record<string, unknown>; success: boolean } {
  if (!file) return { payload: { error: "Routine storage is unavailable for this session. Open this bot in Botling and retry; do not write cron or schedule state as a workaround." }, success: false };
  try {
    return { payload: new ScheduledRoutineStore(file, creatorEngine).perform(args), success: true };
  } catch (error) {
    return { payload: { error: error instanceof RoutineError ? error.message : `Routine storage failed: ${(error as Error).message}` }, success: false };
  }
}

/** The whole of an open file, from its start (whatever was written to it since it was opened, too). */
function readAll(fd: number): string {
  const size = fstatSync(fd).size;
  const buffer = Buffer.alloc(size);
  let read = 0;
  while (read < size) {
    const n = readSync(fd, buffer, read, size - read, read);
    if (n === 0) break;
    read += n;
  }
  return buffer.toString("utf8", 0, read);
}

/** The lines of `after` beyond those of `before`, counted as a multiset and kept in order: what another program wrote meanwhile. */
export function addedLines(before: string, after: string): string[] {
  const left = new Map<string, number>();
  for (const line of before.split("\n")) left.set(line, (left.get(line) ?? 0) + 1);
  const added: string[] = [];
  for (const line of after.split("\n")) {
    const n = left.get(line) ?? 0;
    if (n > 0) left.set(line, n - 1);
    else if (line.trim()) added.push(line);
  }
  return added;
}

/**
 * A bot's routines.cron (`RoutineFile`): comments and blank lines are kept as they are.
 *
 * Scripts the bot starts append lines to it (`echo "@once …" >> routines.cron`) without any lock, at any moment, so
 * every change the app makes (`rewrite`) keeps them: it reads the file through a handle it keeps open, writes the new
 * file and renames it over the old one, then reads the old file again through that handle. A line that reached the old
 * file after the app read it (an append landing between the read and the rename) is in that second read and is
 * appended back to the new file. The lines the app read are never put back, so a line it removed (a taken @once line,
 * a cancelled job) or changed stays removed or changed.
 */
export class RoutineFile {
  constructor(readonly file: string) {}

  get exists(): boolean {
    return existsSync(this.file);
  }

  private lines(): string[] {
    let text: string;
    try { text = readFileSync(this.file, "utf8"); } catch { return []; }
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    return lines;
  }

  load(): Routine[] {
    return this.lines().map(parseRoutine).filter((job): job is Routine => job !== null);
  }

  /**
   * One change: `change` gets the file's text and returns the new text (or only a result: nothing to write). "r" needs
   * the file (ENOENT is thrown); "a+" makes an empty one first. A file another program replaced as a whole while the
   * change was made (an editor's save) is read again, up to 5 times.
   */
  private rewrite<T>(mode: "r" | "a+", change: (text: string) => { text: string; result: T } | { result: T }): T {
    for (let attempt = 0; attempt < 5; attempt++) {
      if (mode === "a+") mkdirSync(dirname(this.file), { recursive: true });
      const fd = openSync(this.file, mode);
      try {
        const before = readAll(fd);
        const next = change(before);
        if (!("text" in next)) return next.result;
        if (!this.holds(fd)) continue;
        writeFileAtomic(this.file, next.text);
        const added = addedLines(before, readAll(fd));
        if (added.length) this.appendBack(added);
        return next.result;
      } finally {
        closeSync(fd);
      }
    }
    throw new RoutineError("routines.cron kept being replaced while the app changed it; nothing was changed.");
  }

  /** The open file is still the one at the path (not replaced as a whole since it was opened). */
  private holds(fd: number): boolean {
    try {
      const open = fstatSync(fd);
      const now = statSync(this.file);
      return open.ino === now.ino && open.dev === now.dev;
    } catch {
      return false;
    }
  }

  /** Appends lines another program wrote into the file the app replaced; a job line the new file already has is not repeated (an @once line always is its own run). */
  private appendBack(lines: string[]) {
    let text = "";
    try { text = readFileSync(this.file, "utf8"); } catch { /* gone: append makes it */ }
    const have = new Set(text.split("\n"));
    const missing = lines.filter((line) => parseRoutine(line)?.once || !have.has(line));
    if (!missing.length) return;
    appendFileSync(this.file, `${text && !text.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
  }

  /** Writes the file with its header and `jobs` when it is not there yet. */
  create(jobs: string[]) {
    if (this.exists) return;
    this.rewrite("a+", (text) => (text ? { result: undefined } : { text: `${[...ROUTINE_HEADER, ...jobs].join("\n")}\n`, result: undefined }));
  }

  add(job: Routine) {
    this.rewrite("a+", (text) => {
      const lines = text ? text.split("\n") : [];
      if (lines.at(-1) === "") lines.pop();
      return { text: `${[...lines, routineLine(job)].join("\n")}\n`, result: undefined };
    });
  }

  /**
   * Takes a one-shot line out before it runs (true: it was there, so run it once; false: gone, run nothing). Other
   * lines and comments stay, and so does anything appended meanwhile (`rewrite`); the taken line is never put back.
   */
  takeOnce(id: string): boolean {
    try {
      return this.rewrite("r", (text) => {
        const lines = text.split("\n");
        const index = lines.findIndex((line) => { const job = parseRoutine(line); return !!job?.once && job.enabled && job.id === id; });
        if (index < 0) return { result: false };
        lines.splice(index, 1);
        return { text: lines.join("\n"), result: true };
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  /** Checked change for the app's tools (`update(id:operation:)`): cancel removes the line, pause/resume set its #. */
  update(id: string, operation: string) {
    try {
      this.rewrite("r", (text) => {
        let found = false;
        const changed = text.split("\n").flatMap((line) => {
          const job = parseRoutine(line);
          if (!job || job.id !== id) return [line];
          found = true;
          if (operation === "cancel") return [];
          return [routineLine({ ...job, enabled: operation === "resume" })];
        });
        if (!found) throw new RoutineError("Unknown legacy routine id. Call list to refresh IDs after cron edits.");
        return { text: changed.join("\n"), result: undefined };
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw new RoutineError(`Cannot read routines.cron: ${(error as Error).message}`);
    }
  }
}

// ------------------------------------------------------------------------------------------------
// scheduled-routines.json

export type ScheduledKind = "once" | "recurring";
export type ScheduledState = "pending" | "paused" | "claimed" | "fired" | "cancelled";

/** One app-owned schedule, with 1.x's keys (`ScheduledRoutine`); dates are Swift dates. `fired` means handed to the bot, never success. */
export interface ScheduledRoutine {
  id: string;
  kind: ScheduledKind;
  creatorEngine?: Engine;
  task: string;
  at?: number;
  cron?: string;
  timezone: string;
  state: ScheduledState;
  createdAt: number;
  baseline: number;
  lastClaim?: number;
  dispatchedAt?: number;
  requestID: string;
  /** A wait routine (routine-wait.ts): a recurring "Name: !command" that ends itself. */
  wait?: RoutineWait;
}

/** When it is due at `now` (ms): the occurrence it would claim, or null (`dueTime(at:)`). */
export function dueTime(job: ScheduledRoutine, now: number): number | null {
  if (job.state !== "pending") return null;
  if (job.kind === "once") {
    if (job.at === undefined) return null;
    const at = fromSwiftDate(job.at);
    return at <= now ? at : null;
  }
  // A wait past its deadline is due at once (the last check), whatever its schedule says.
  if (job.wait && fromSwiftDate(job.wait.until) <= now) return fromSwiftDate(job.wait.until);
  const schedule = job.cron ? CronSchedule.parse(job.cron) : null;
  if (!schedule || !isTimeZone(job.timezone)) return null;
  const time = schedule.lastTimeToday(now, job.timezone);
  if (time === null) return null;
  const since = fromSwiftDate(Math.max(job.lastClaim ?? job.baseline, job.baseline));
  return time > since ? time : null;
}

/** `status(at:)`: a claim that never got its confirmation is `delivery_uncertain`. */
export function routineStatus(job: ScheduledRoutine, now: number): string {
  if (job.state === "claimed") return "delivery_uncertain";
  return dueTime(job, now) === null ? job.state : "due";
}

/** ISO8601DateFormatter's default: seconds, Z. */
const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

export function routinePayload(job: ScheduledRoutine, now: number): Record<string, unknown> {
  const result: Record<string, unknown> = { id: job.id, kind: job.kind, task: job.task, timezone: job.timezone, status: routineStatus(job, now), request_id: job.requestID };
  if (job.at !== undefined) result.at = iso(fromSwiftDate(job.at));
  if (job.cron !== undefined) result.cron = job.cron;
  if (job.dispatchedAt !== undefined) result.dispatched_at = iso(fromSwiftDate(job.dispatchedAt));
  // A watch is saved as a recurring schedule whose task is "Name: !command" (so 1.x still reads the file).
  const command = job.kind === "recurring" ? watchCommand(job.task) : null;
  if (command) { result.kind = "watch"; result.command = command; }
  if (job.wait) {
    const { until, worker, handover, checkedAt, result: last, outcome } = job.wait;
    result.kind = "wait";
    result.until = iso(fromSwiftDate(until));
    if (worker) result.worker = worker;
    if (handover) result.handover = handover;
    if (checkedAt !== undefined) result.last_check = iso(fromSwiftDate(checkedAt));
    if (last) result.last_result = last;
    if (outcome) result.outcome = outcome;
  }
  return result;
}

/** The scheduled routine's job as a Routine (its task and schedule), for its divider and prompt. */
export function scheduledRoutine(job: ScheduledRoutine): Routine {
  return routine(CronSchedule.parse(job.cron ?? "* * * * *")!, job.task);
}

function valid(job: unknown): job is ScheduledRoutine {
  if (!job || typeof job !== "object") return false;
  const j = job as Record<string, unknown>;
  const date = (key: string, required = false) => (j[key] === undefined ? !required : typeof j[key] === "number" && Number.isFinite(j[key]));
  return typeof j.id === "string" && !!j.id && typeof j.requestID === "string" && !!j.requestID && typeof j.task === "string" && !!j.task
    && (j.creatorEngine === undefined || isEngine(j.creatorEngine))
    && typeof j.timezone === "string" && isTimeZone(j.timezone)
    && ["pending", "paused", "claimed", "fired", "cancelled"].includes(j.state as string)
    && (j.wait === undefined || (j.kind === "recurring" && Number.isFinite((j.wait as { until?: unknown } | null)?.until)))
    && date("createdAt", true) && date("baseline", true) && date("lastClaim") && date("dispatchedAt") && date("at")
    && (j.kind === "once" ? j.at !== undefined && j.cron === undefined : j.kind === "recurring" && j.at === undefined && typeof j.cron === "string" && CronSchedule.parse(j.cron) !== null);
}

/** Swift JSONEncoder (`.prettyPrinted, .sortedKeys`): keys sorted, nil keys left out. */
function encode(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v as object).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => [k, sort((v as Record<string, unknown>)[k])]));
    return v;
  };
  return JSON.stringify(sort(value), null, 2);
}

/** A short, locked read/modify/atomic-write transaction (`ScheduledRoutineStore`), shared by the UI, the scheduler and Codex. */
export class ScheduledRoutineStore {
  constructor(readonly file: string, private readonly creatorEngine?: Engine) {}

  /** routines.cron beside it. */
  get cronFile(): RoutineFile {
    return new RoutineFile(join(dirname(this.file), "routines.cron"));
  }

  /** Reads and validates scheduled-routines.json without taking a write lock (writes use writeFileAtomic). */
  private readDocument(): { version: number; routines: ScheduledRoutine[] } {
    let rawText: string;
    try {
      rawText = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, routines: [] };
      throw new RoutineError(`Cannot read routine state. Preserve scheduled-routines.json and check its data/storage before retrying: ${(error as Error).message}`);
    }
    let value: any;
    try { value = JSON.parse(rawText); } catch (error) {
      throw new RoutineError(`Cannot read routine state. Preserve scheduled-routines.json and check its data/storage before retrying: ${(error as Error).message}`);
    }
    if (!value || typeof value !== "object" || !Array.isArray(value.routines)) throw new RoutineError("Invalid routine state. Preserve scheduled-routines.json for recovery; no schedules were changed or dispatched.");
    if (value.version !== 1) throw new RoutineError("Unsupported routine state version. Update Botling before changing schedules.");
    const routines = value.routines as unknown[];
    if (!routines.every(valid) || new Set(routines.map((job) => job.id)).size !== routines.length || new Set(routines.map((job) => job.requestID)).size !== routines.length) {
      throw new RoutineError("Invalid routine state. Preserve scheduled-routines.json for recovery; no schedules were changed or dispatched.");
    }
    return { version: 1, routines: routines.map((job) => ({ ...job })) };
  }

  private transaction<T>(body: (jobs: ScheduledRoutine[]) => T): T {
    mkdirSync(dirname(this.file), { recursive: true });
    return withFileLock(`${this.file}.botling2`, () => {
      const document = this.readDocument();
      const before = encode(document);
      const result = body(document.routines);
      const after = encode(document);
      if (after !== before) writeFileAtomic(this.file, after);
      return result;
    });
  }

  load(): ScheduledRoutine[] {
    return this.readDocument().routines;
  }

  /** Persistence precedes dispatch: a crash after this leaves `claimed`, never a retry. */
  claim(id: string, now: number): ScheduledRoutine | null {
    return this.transaction((jobs) => {
      const job = jobs.find((candidate) => candidate.id === id);
      const occurrence = job ? dueTime(job, now) : null;
      if (!job || occurrence === null) return null;
      job.state = "claimed";
      job.lastClaim = toSwiftDate(occurrence);
      return { ...job };
    });
  }

  didDispatch(id: string, now: number) {
    this.transaction((jobs) => {
      const job = jobs.find((candidate) => candidate.id === id);
      if (!job || job.state !== "claimed") return;
      job.dispatchedAt = toSwiftDate(now);
      // A worker's own wait also ends when its check kept breaking: that worker is resumed and waits anew.
      job.state = job.kind === "once" || job.wait?.outcome || (job.wait?.resume && job.wait.told) ? "fired" : "pending";
    });
  }

  /** Ends a claim that will not be sent again (`lastClaim` keeps its occurrence used): recurring goes on, once is closed. */
  release(id: string): ScheduledState | null {
    return this.transaction((jobs) => {
      const job = jobs.find((candidate) => candidate.id === id);
      if (!job || job.state !== "claimed") return null;
      job.state = job.kind === "once" ? "cancelled" : "pending";
      return job.state;
    });
  }

  /** A wait whose check is due: the occurrence is taken (it stays pending; only an ending is claimed). */
  claimCheck(id: string, now: number): ScheduledRoutine | null {
    return this.transaction((jobs) => {
      const job = jobs.find((candidate) => candidate.id === id);
      const occurrence = job?.wait ? dueTime(job, now) : null;
      if (!job || occurrence === null) return null;
      job.lastClaim = toSwiftDate(occurrence);
      return { ...job };
    });
  }

  /** Marks a wait just created as a worker's own (app_wait): never from a tool's arguments. */
  resumeWorker(id: string, folder: string) {
    this.transaction((jobs) => {
      const job = jobs.find((candidate) => candidate.id === id);
      if (job?.wait) job.wait = { ...job.wait, resume: true, folder };
    });
  }

  /** A claimed wake that could not be handed over just now (its worker was busy): due again. */
  unclaim(id: string) {
    this.transaction((jobs) => {
      const job = jobs.find((candidate) => candidate.id === id);
      if (job?.wait && job.state === "claimed") { job.state = "pending"; job.wait = { ...job.wait, outcome: undefined, told: false }; }
    });
  }

  /**
   * Keeps what a check found, if the wait is still pending (false: paused, cancelled or gone meanwhile, so nothing is to be
   * sent). `claim`: it ends now, so it is `claimed` before it is handed to the bot (`didDispatch` then marks it fired).
   */
  recordCheck(id: string, wait: RoutineWait, claim = false): boolean {
    return this.transaction((jobs) => {
      const job = jobs.find((candidate) => candidate.id === id);
      if (!job?.wait || job.state !== "pending") return false;
      job.wait = wait;
      if (claim) job.state = "claimed";
      return true;
    });
  }

  /** The same interface for Codex's `app_routines` tool and the app's UI (`perform`). */
  perform(args: Record<string, unknown>, now: number = Date.now()): Record<string, unknown> {
    const operation = typeof args.operation === "string" ? args.operation : "";
    if (operation === "list") {
      const jobs = this.load().map((job) => routinePayload(job, now));
      const legacy = this.cronFile.load().map((job) => {
        const command = job.once ? null : watchCommand(job.task);
        return { id: `cron:${job.id}`, kind: job.once ? "legacy_once" : command ? "legacy_watch" : "legacy_recurring", task: job.task, ...(command ? { command } : {}), cron: job.once ? ONCE : job.schedule.text, timezone: "system_local", status: job.enabled ? "enabled" : "paused" };
      });
      return { routines: [...jobs, ...legacy], checked_at: iso(now) };
    }
    if (operation === "create") {
      let task = (typeof args.task === "string" ? args.task : "").trim();
      if (!task || task.includes("\n") || task.includes("\r")) throw new RoutineError("task must be a nonempty one-line instruction, optionally 'Name: instruction' or 'Name: @file'.");
      let wait: RoutineWait | undefined;
      const command = typeof args.command === "string" ? args.command.trim() : "";
      if (args.kind === "wait") {
        if (!watchCommand(task) && (!command || /[\r\n]/.test(command))) {
          throw new RoutineError("wait requires command, a one-line check script the app runs in this bot's folder; task is the wait's name.");
        }
        if (args.cron === undefined || args.at !== undefined) throw new RoutineError("wait requires cron (how often to check) with five valid fields and no at; the deadline is until.");
        const until = parseAt(args.until, true, "until", "wait requires until, the deadline, as an ISO-8601 timestamp with Z or an explicit UTC offset.")!;
        const worker = oneLine(args.worker, "worker");
        const handover = oneLine(args.handover, "handover");
        wait = { until: toSwiftDate(until), ...(worker ? { worker } : {}), ...(handover ? { handover } : {}) };
        if (!watchCommand(task)) task = watchLine(task, command, "Wait");
        args = { ...args, kind: "recurring" };
      }
      if (args.kind === "watch") {
        // A watch: the app runs `command` on the cron schedule and wakes the bot only when it fails. Saved as recurring "Name: !command".
        if (!watchCommand(task) && (!command || command.includes("\n") || command.includes("\r"))) throw new RoutineError("watch requires command, a one-line shell command the app runs in this bot's folder; task is the watch's name.");
        if (args.cron === undefined || args.at !== undefined) throw new RoutineError("watch requires cron with five valid fields (minute hour day month weekday) and no at.");
        if (!watchCommand(task)) task = watchLine(task, command, "Watch");
        args = { ...args, kind: "recurring" };
      }
      const request = typeof args.request_id === "string" ? args.request_id : "";
      if (!request) throw new RoutineError("create requires a unique request_id; reuse it on retries to avoid duplicate schedules.");
      const zone = typeof args.timezone === "string" ? args.timezone : localZone();
      if (!isTimeZone(zone)) throw new RoutineError("Unknown timezone. Supply an IANA name such as Asia/Taipei.");
      const kind = args.kind === "once" || args.kind === "recurring" ? args.kind : null;
      if (!kind) throw new RoutineError("create requires kind='once' with at, kind='recurring' with cron, kind='watch' with cron and command, or kind='wait' with cron, command and until.");
      const at = parseAt(args.at, kind === "once");
      const cron = typeof args.cron === "string" ? args.cron : args.cron === undefined ? undefined : null;
      if (cron === null) throw new RoutineError("recurring requires cron with five valid fields: minute hour day month weekday.");
      if (kind === "recurring" && (cron === undefined || CronSchedule.parse(cron) === null)) throw new RoutineError("recurring requires cron with five valid fields: minute hour day month weekday.");
      if (!((kind === "once" && cron === undefined) || (kind === "recurring" && at === undefined))) throw new RoutineError("Use at for once, or cron for recurring, never both.");
      return this.transaction((jobs) => {
        const existing = jobs.find((job) => job.requestID === request);
        if (existing) {
          const sameAt = existing.at === undefined ? at === undefined : at !== undefined && Math.abs(existing.at - toSwiftDate(at)) < 1e-6;
          const was = existing.wait;
          const sameWait = wait === undefined || was === undefined ? wait === was
            : Math.abs(was.until - wait.until) < 1e-3 && was.worker === wait.worker && was.handover === wait.handover;
          if (existing.task !== task || existing.kind !== kind || !sameAt || !sameWait || existing.cron !== cron || (args.timezone !== undefined && existing.timezone !== zone)) {
            throw new RoutineError("request_id already belongs to a different schedule. List routines; use a new request_id for new work.");
          }
          return routinePayload(existing, now);
        }
        if (at !== undefined && at <= now) throw new RoutineError("at must be in the future. Supply ISO-8601 with an explicit UTC offset, e.g. 2026-10-25T09:00:00+08:00.");
        if (wait && fromSwiftDate(wait.until) <= now) {
          throw new RoutineError("until must be in the future. Supply the deadline as ISO-8601 with an explicit UTC offset, e.g. 2026-10-25T09:00:00+08:00.");
        }
        const job: ScheduledRoutine = {
          id: randomUUID().toLowerCase(), kind, task, ...(at !== undefined ? { at: toSwiftDate(at) } : {}), ...(cron !== undefined ? { cron } : {}),
          ...(this.creatorEngine ? { creatorEngine: this.creatorEngine } : {}),
          timezone: zone, state: "pending", createdAt: toSwiftDate(now), baseline: toSwiftDate(now), requestID: request, ...(wait ? { wait } : {}),
        };
        jobs.push(job);
        return routinePayload(job, now);
      });
    }
    if (!["cancel", "pause", "resume"].includes(operation)) throw new RoutineError("Supported operations: list, create, cancel, pause, resume. To reschedule, cancel the saved ID and create a new schedule with a new request_id.");
    const id = typeof args.id === "string" ? args.id : "";
    if (!id) throw new RoutineError("This operation requires the persisted id returned by create or list.");
    if (id.startsWith("cron:")) {
      return this.transaction(() => {
        this.cronFile.update(id.slice(5), operation);
        return { id, status: operation === "cancel" ? "cancelled" : operation === "pause" ? "paused" : "enabled" };
      });
    }
    return this.transaction((jobs) => {
      const job = jobs.find((candidate) => candidate.id === id);
      if (!job) throw new RoutineError("Unknown routine id. Call list and use an id from this bot.");
      if (operation === "cancel") {
        // Cancellation stops future dispatch only; it never interrupts already handed-off work.
        if (job.state === "claimed") throw new RoutineError("This routine was already claimed for dispatch. Check chat before creating a replacement; cancellation cannot retract dispatched work.");
        if (job.state !== "fired") job.state = "cancelled";
      } else {
        if (job.state !== "pending" && job.state !== "paused") throw new RoutineError("Only pending or paused routines can be paused/resumed. Fired, cancelled or delivery_uncertain jobs cannot be rearmed; create a new schedule explicitly.");
        if (operation === "resume" && job.state === "paused") job.baseline = toSwiftDate(now);
        job.state = operation === "pause" ? "paused" : "pending";
      }
      return routinePayload(job, now);
    });
  }
}

/** `at`: ISO-8601 with seconds and Z or an explicit offset (a zone alone does not resolve ambiguous local times). */
function parseAt(value: unknown, required: boolean, name = "at", missing = "once requires at, an ISO-8601 timestamp with Z or an explicit UTC offset."): number | undefined {
  if (value === undefined || value === null) {
    if (required) throw new RoutineError(missing);
    return undefined;
  }
  if (typeof value !== "string" || !/T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new RoutineError(`${name} must be ISO-8601 with seconds and Z or an explicit UTC offset; timezone alone does not resolve ambiguous local times.`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || !/^\d{4}-\d{2}-\d{2}T/.test(value)) throw new RoutineError(`Invalid ${name} timestamp. Use e.g. 2026-10-25T09:00:00+08:00.`);
  return ms;
}

const OneLine = z.string().trim().max(1_000).regex(/^[^\r\n]*$/);

/** An optional one-line string argument (a task_id, a file path). */
function oneLine(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = OneLine.safeParse(value);
  if (!text.success) throw new RoutineError(`${name} must be a short one-line string.`);
  return text.data || undefined;
}

// ------------------------------------------------------------------------------------------------
// A bot's routines

/** The legacy routines bot.json's `routines` held, as routines.cron lines (`legacyRoutineLines`). */
export function legacyRoutineLines(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const r = entry as { title?: unknown; instruction?: unknown; hour?: unknown; minute?: unknown; enabled?: unknown };
    if (typeof r.title !== "string" || typeof r.hour !== "number" || typeof r.minute !== "number") return [];
    const pause = r.enabled === false ? "#" : "";
    const instruction = typeof r.instruction === "string" ? r.instruction : "";
    // The old daily summary had no written task; older builds saved its title in Chinese (1.x's literal).
    if (r.title === "每日摘要" && !instruction && r.hour === 8 && r.minute === 15) return [pause + DAILY_SUMMARY];
    const task = instruction ? `${r.title}: ${instruction}` : r.title;
    return [`${pause}${r.minute} ${r.hour} * * * ${task}`];
  });
}

/** bot.json's `routineRuns` (1.x's: routine id → Swift date), as it is. */
export function fromRoutineRuns(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1])));
}

/** "Name · 08:15": the divider a routine's run starts with (24-hour, as 1.x's `.twoDigits` clock). */
export function routineDivider(job: Routine, ms: number): string {
  const date = new Date(ms);
  return `${routineTitle(job.task)} · ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/**
 * What the bot is told when a routine's time comes (`Workspace.prompt(for:of:)`). The main bot's note no longer carries the project list (prompt
 * architecture B3, 2026-11-20): a wake says it (`wakeNote`), and for a warm main bot `BotDelivery.compose` puts it ahead of a routine turn (once; a
 * queued "list changed" note, which carries the list, stands in for it).
 */
export function routinePrompt(job: Routine, role: "main" | "manager" | "bot"): string {
  const file = routineFile(job.task);
  const ask = file ? `Open ${file} (relative to your working folder) and do what it says.` : routineInstruction(job.task);
  const title = routineTitle(job.task);
  return role === "main" ? routineWakeMain(title, ask) : routineWake(title, ask);
}
