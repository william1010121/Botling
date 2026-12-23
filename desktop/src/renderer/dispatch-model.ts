// The Resource dispatch tab's numbers (design B2), as pure functions over the rows the bots already carry
// (`subagentRows`): whose workers a bot's tab shows, today's worker lanes (chart 1), how many ran at once by engine
// (chart 2) and today's results (chart 3). Nothing is stored; the limits of that data are named where they bite.
import type { BotView, SubagentRowView } from "../contract";
import { startOfDay, workerRowsOf } from "./worker-panel";

export type Engine = "claude" | "codex" | "agy";
export const ENGINES: readonly Engine[] = ["claude", "codex", "agy"];
export type LaneStatus = SubagentRowView["status"] | "waiting";

/** `BotView.subagentRows` holds at most this many rows per bot (the contract's cap): a busy day can lose its first workers. */
export const ROWS_KEPT = 100;
/** Ended lanes shown before "show N more" (failed ones always show). */
export const ENDED_SHOWN = 8;

/** The bots whose workers a bot's tab shows: the main bot sees every bot; a project bot its project (itself or its parent, and the sub bots). */
export function scopeOf(bots: readonly BotView[], bot: Pick<BotView, "id" | "role" | "parent">): BotView[] {
  if (bot.role === "main") return [...bots];
  const root = bot.parent ?? bot.id;
  return bots.filter(candidate => candidate.id === root || candidate.parent === root);
}

/** The projects on the main bot's tab: each top bot with its sub bots, in the bots' order. */
export function projectsOf(bots: readonly BotView[]): { project: BotView; members: BotView[] }[] {
  const byRoot = new Map<string, { project: BotView; members: BotView[] }>();
  for (const bot of bots) if (!bot.parent) byRoot.set(bot.id, { project: bot, members: [bot] });
  for (const bot of bots) {
    if (!bot.parent) continue;
    const group = byRoot.get(bot.parent);
    if (group) group.members.push(bot); else byRoot.set(bot.id, { project: bot, members: [bot] }); // its parent is not listed
  }
  return [...byRoot.values()];
}

export interface Lane {
  key: string;
  owner: BotView;
  row: SubagentRowView;
  status: LaneStatus;
  engine: Engine | null;
  /** Where its bar starts (today's midnight at the earliest) and ends (now while running). */
  from: number;
  to: number;
  /** Running and waiting since then (`waitingOn.since`): the hatched tail. */
  waitSince: number | null;
  /** Running and cut off by the network: only a mark at the end (its start is not known). */
  network: boolean;
}

const laneStatus = (row: SubagentRowView): LaneStatus =>
  row.wait || row.status === "running" && (row.waitingOn || row.waitingForNetwork) ? "waiting" : row.status;

/** Today's workers of these bots: every running one, and those that ended since midnight. */
export function todayLanes(bots: readonly BotView[], now: number): Lane[] {
  const midnight = startOfDay(now);
  const lanes: Lane[] = [];
  for (const owner of bots) {
    for (const row of workerRowsOf(owner)) {
      const running = row.status === "running";
      const end = running ? now : row.endedAt ?? row.startedAt;
      if (!running && !row.wait && end < midnight) continue;
      const from = Math.min(Math.max(row.startedAt, midnight), end);
      const since = running && row.waitingOn ? Math.min(Math.max(row.waitingOn.since, from), now) : null;
      lanes.push({ key: JSON.stringify([owner.id, row.id]), owner, row, status: laneStatus(row), engine: row.workerEngine ?? row.head ?? null,
        from, to: Math.max(end, from), waitSince: since, network: running && !!row.waitingForNetwork && since === null });
    }
  }
  return lanes;
}

/** Running lanes by start (earliest first), ended ones newest first; ended beyond `shown` fold away, except failed ones. */
export function orderLanes(lanes: readonly Lane[], shown = ENDED_SHOWN) {
  // A waiting one (app_wait) is not over: it stays with the running lanes.
  const live = (lane: Lane) => lane.row.status === "running" || !!lane.row.wait;
  const running = lanes.filter(live).sort((a, b) => a.from - b.from || a.key.localeCompare(b.key));
  const ended = lanes.filter(lane => !live(lane)).sort((a, b) => b.to - a.to || a.key.localeCompare(b.key));
  const visible: Lane[] = [];
  const folded: Lane[] = [];
  for (const [index, lane] of ended.entries()) (index < shown || lane.status === "failed" ? visible : folded).push(lane);
  const span = folded.length ? { from: Math.min(...folded.map(lane => lane.from)), to: Math.max(...folded.map(lane => lane.to)) } : null;
  return { running, ended, visible, folded, span };
}

export interface Step { at: number; counts: Record<Engine, number>; total: number }

/** How many workers ran at once, by engine, from `from` to `now`: a step at every start and end (lanes with no known engine are left out). */
export function concurrency(lanes: readonly Lane[], from: number, now: number): { steps: Step[]; peak: number } {
  const edges = new Map<number, Record<Engine, number>>();
  const edge = (at: number) => {
    let found = edges.get(at);
    if (!found) edges.set(at, found = { claude: 0, codex: 0, agy: 0 });
    return found;
  };
  edge(from);
  for (const lane of lanes) {
    if (!lane.engine) continue;
    const start = Math.max(lane.from, from), end = Math.min(lane.to, now);
    if (end <= start && lane.row.status !== "running") continue;
    edge(start)[lane.engine]++;
    if (lane.row.status !== "running" || end < now) edge(end)[lane.engine]--;
  }
  const counts = { claude: 0, codex: 0, agy: 0 };
  let peak = 0;
  const steps: Step[] = [];
  for (const at of [...edges.keys()].sort((a, b) => a - b)) {
    const change = edges.get(at)!;
    for (const engine of ENGINES) counts[engine] += change[engine];
    const total = counts.claude + counts.codex + counts.agy;
    peak = Math.max(peak, total);
    steps.push({ at, counts: { ...counts }, total });
  }
  return { steps, peak };
}

/** Today's ended workers by result (chart 3). */
export function results(lanes: readonly Lane[]) {
  const ended = lanes.filter(lane => lane.row.status !== "running");
  const failed = ended.filter(lane => lane.status === "failed").sort((a, b) => b.to - a.to);
  return {
    completed: ended.filter(lane => lane.status === "completed").length,
    failed,
    stopped: ended.filter(lane => lane.status === "stopped").length,
    total: ended.length,
  };
}

/** The time axis: from the hour of the day's first lane (at least an hour back) to now, with a little room after now. */
export function axisOf(lanes: readonly Lane[], now: number) {
  const hour = 3_600_000;
  const midnight = startOfDay(now);
  const first = Math.min(now - hour, ...lanes.map(lane => lane.from));
  const from = Math.max(midnight, Math.floor(first / hour) * hour);
  const to = now + Math.max(60_000, (now - from) * 0.045);
  const ticks: number[] = [];
  for (let at = Math.ceil(from / hour) * hour; at <= now; at += hour) ticks.push(at);
  return { from, to, ticks, x: (at: number) => Math.min(100, Math.max(0, (at - from) / (to - from) * 100)) };
}

/** A bot holding the full row cap whose oldest kept row started today: earlier workers of today may be gone. */
export function rowsMayBeCut(bots: readonly BotView[], now: number): boolean {
  const midnight = startOfDay(now);
  return bots.some(bot => bot.subagentRows.length >= ROWS_KEPT && Math.min(...bot.subagentRows.map(row => row.startedAt)) > midnight);
}

/** The worker's task in one line: a "Task:" line of its assignment, else its first line, else its title. */
export function taskText(row: Pick<SubagentRowView, "prompt" | "title">): string {
  for (const line of row.prompt.split(/\r?\n/)) {
    const match = /^\s*(?:[-*]\s+)?(?:task|任務)\s*[:：]\s*(.+)/i.exec(line);
    if (match?.[1]?.trim()) return match[1].trim();
  }
  return row.prompt.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? row.title;
}

/** BotView reports bot phase, not the number of OS processes or the number of worker slots. */
export function processCounts(bots: readonly BotView[]) {
  const awake = bots.filter(bot => bot.phase === "awake");
  const active = awake.filter(bot => bot.working).length;
  return { active, idle: awake.length - active };
}

// ---- account quota (chart 6) ----

export interface BurnPoint { at: number; used: number }
export type Burn =
  | { kind: "few" }
  /** `perMs`: share used per ms over the last hour; `outAt`: when it reaches 100% at that rate (null: not before reset, or not rising). */
  | { kind: "rate"; perMs: number; outAt: number | null; beforeReset: boolean };

const QUARTER = 15 * 60_000;
const HOUR = 60 * 60_000;

/** The burn rate of one window from its readings: two in the last 15 minutes at least, the slope over the last hour. */
export function burnOf(points: readonly BurnPoint[], now: number, resetsAt: number | null): Burn {
  const recent = points.filter(point => point.at <= now && now - point.at <= QUARTER);
  if (recent.length < 2) return { kind: "few" };
  const hour = points.filter(point => point.at <= now && now - point.at <= HOUR);
  const first = hour[0]!, last = hour[hour.length - 1]!;
  const perMs = last.at > first.at ? Math.max(0, (last.used - first.used) / (last.at - first.at)) : 0;
  if (perMs <= 0) return { kind: "rate", perMs: 0, outAt: null, beforeReset: false };
  const outAt = Math.max(now, last.at + (1 - last.used) / perMs);
  const beforeReset = resetsAt === null || outAt < resetsAt;
  return { kind: "rate", perMs, outAt: beforeReset ? outAt : null, beforeReset };
}

/** The reading nearest to `at` (the earlier one on a tie) and the one before it; null when there are none. */
export function nearestReading(points: readonly BurnPoint[], at: number): { point: BurnPoint; previous: BurnPoint | null; index: number } | null {
  if (!points.length) return null;
  let index = 0;
  for (let i = 1; i < points.length; i++) if (Math.abs(points[i]!.at - at) < Math.abs(points[index]!.at - at)) index = i;
  return { point: points[index]!, previous: index ? points[index - 1]! : null, index };
}

/** Where a window's share used is headed at `at`, from its last reading at the burn rate (at most 1). */
export const projectedUse = (last: BurnPoint, perMs: number, at: number) => Math.min(1, last.used + perMs * Math.max(0, at - last.at));

/**
 * Where ← or → moves the quota chart's cursor from `from` (a reading's time, or a moment ahead of `now`): by `delta` ms, but
 * in the past on to the next reading at least, since readings are kept only when the share changes and can lie hours apart
 * (a fixed step would snap back to the same one); past the last reading, on into what lies ahead of `now`.
 */
export function scrubStep(points: readonly BurnPoint[], from: number, delta: number, now: number): number {
  const target = from + delta;
  if (target > now || !points.length || !delta) return target;
  const here = from <= now ? nearestReading(points, from)!.index : points.length;
  if (nearestReading(points, target)!.index !== here) return target;
  const next = here + Math.sign(delta);
  return next < 0 ? points[0]!.at : next >= points.length ? Math.max(target, now + 1) : points[next]!.at;
}

/** A share used from which the quota shows orange whatever its readings say (the old ring's rule). */
export const HIGH_USE = 0.8;
export const highUse = (used: number | null) => used !== null && used >= HIGH_USE;

/**
 * The quota chart's time span: the window from its start to its reset; with no reset time, its readings (at least the last
 * hour) up to a little after now, so the history still shows.
 */
export function chartSpan(resetsAt: number | null, length: number | null, points: readonly BurnPoint[], now: number): { from: number; to: number; reset: boolean } {
  if (resetsAt !== null && resetsAt > now) return { from: Math.min(now - 60_000, length ? resetsAt - length : points[0]?.at ?? now - HOUR), to: resetsAt, reset: true };
  const from = Math.min(now - HOUR, points[0]?.at ?? now);
  return { from, to: now + Math.max(5 * 60_000, (now - from) * 0.06), reset: false };
}

/**
 * The history as steps: a reading holds until the next one (readings are kept only when the share changes), and the last
 * one up to `now`, so a long quiet gap stays flat instead of looking like slow, steady use.
 */
export function stepPoints(points: readonly BurnPoint[], now: number): BurnPoint[] {
  const out: BurnPoint[] = [];
  for (const [i, point] of points.entries()) {
    if (i && point.at > points[i - 1]!.at) out.push({ at: point.at, used: points[i - 1]!.used });
    out.push(point);
  }
  const last = points.at(-1);
  if (last && now > last.at) out.push({ at: now, used: last.used });
  return out;
}

/**
 * A dashed line ahead at `perMs` from the last reading (as the burn rate's own line): to 100% when that comes before `until`
 * (the reset), else to `until`.
 */
export function paceLine(last: BurnPoint, perMs: number, until: number): { from: BurnPoint; to: BurnPoint } {
  const out = perMs > 0 ? last.at + (1 - last.used) / perMs : Infinity;
  const at = Math.max(last.at, Math.min(out, until));
  return { from: last, to: { at, used: projectedUse(last, perMs, at) } };
}

/** The window's average pace since it started (share per ms) at its last reading; null when its start is not known. */
export const averagePace = (last: BurnPoint, start: number | null): number | null =>
  start === null ? null : Math.max(0, last.used / Math.max(last.at - start, 60_000));

/** How long a window lasts, from its name ("5-hour", "Weekly", "Daily"); null when the name does not say. */
export function windowLength(label: string): number | null {
  if (/week/i.test(label) || label === "本週") return 7 * 24 * HOUR;
  if (/day|daily/i.test(label)) return 24 * HOUR;
  const hours = /(\d+)\s*-?\s*(?:h\b|hour|小時)/i.exec(label);
  return hours ? Number(hours[1]) * HOUR : null;
}

/** Antigravity's quota group to show first: the one with a window that runs out soonest at its pace, else the most used. */
export function soonestGroup(windows: readonly { group: string; used: number | null; burn: Burn }[]): string | null {
  let best: { group: string; outAt: number; used: number } | null = null;
  for (const window of windows) {
    const outAt = window.burn.kind === "rate" && window.burn.beforeReset && window.burn.outAt !== null ? window.burn.outAt : Infinity;
    const used = window.used ?? -1;
    if (!best || outAt < best.outAt || (outAt === best.outAt && used > best.used)) best = { group: window.group, outAt, used };
  }
  return best?.group ?? null;
}

// ---- the timeline's zoom (chart 1 and 2) ----

export interface Range { from: number; to: number }
/** The narrowest range the timeline zooms to. */
export const MIN_SPAN = 10 * 60_000;

/** `range` moved and shrunk to fit inside `domain`, at least `MIN_SPAN` wide (or the whole domain when that is narrower). */
export function clampRange(range: Range, domain: Range): Range {
  const whole = domain.to - domain.from;
  const span = Math.min(whole, Math.max(MIN_SPAN, range.to - range.from));
  const from = Math.max(domain.from, Math.min(range.from, domain.to - span));
  return { from, to: from + span };
}

/** Zoom by `factor` (< 1 in, > 1 out) keeping `center` where it is on screen. */
export function zoomAround(range: Range, factor: number, center: number, domain: Range): Range {
  const span = (range.to - range.from) * factor;
  const share = range.to > range.from ? (center - range.from) / (range.to - range.from) : 0.5;
  return clampRange({ from: center - span * share, to: center - span * share + span }, domain);
}

/** Move the range by `delta` ms, keeping its width. */
export const panRange = (range: Range, delta: number, domain: Range): Range =>
  clampRange({ from: range.from + delta, to: range.to + delta }, domain);

/** Whether `range` shows less than the whole domain (a minute of slack either side). */
export const isZoomed = (range: Range, domain: Range) => range.from > domain.from + 60_000 || range.to < domain.to - 60_000;

export type Preset = "hour" | "threeHours" | "today";
export const PRESETS: readonly Preset[] = ["hour", "threeHours", "today"];
/** The range menu's choices: the last hour, the last three hours (each with a little room after now), and the whole day. */
export function presetRange(preset: Preset, now: number, domain: Range): Range {
  if (preset === "hour") return clampRange({ from: now - 50 * 60_000, to: now + 10 * 60_000 }, domain);
  if (preset === "threeHours") return clampRange({ from: now - 165 * 60_000, to: now + 15 * 60_000 }, domain);
  return { ...domain };
}
/** The preset `range` is (within a minute), if any; "today" first. */
export function presetOf(range: Range, now: number, domain: Range): Preset | null {
  for (const preset of ["today", "hour", "threeHours"] as const) {
    const candidate = presetRange(preset, now, domain);
    if (Math.abs(candidate.from - range.from) < 60_000 && Math.abs(candidate.to - range.to) < 60_000) return preset;
  }
  return null;
}

/** The tick step for `span` ms over `px` pixels: a tick every 64 px at most, on a round number of minutes. */
export function tickStep(span: number, px: number): number {
  const most = Math.max(3, Math.floor(px / 64));
  for (const minutes of [5, 10, 15, 30, 60, 120, 180]) if (span / (minutes * 60_000) <= most) return minutes * 60_000;
  return 240 * 60_000;
}

/** The time axis over `range`: ticks on whole steps of the day, `x` in percent (clamped), `inside` for what lies in the range. */
export function rangeAxis(range: Range, now: number, px: number) {
  const step = tickStep(range.to - range.from, px);
  const day = startOfDay(now);
  const ticks: number[] = [];
  for (let at = day + Math.ceil((range.from - day) / step) * step; at <= range.to; at += step) ticks.push(at);
  const span = Math.max(1, range.to - range.from);
  return { from: range.from, to: range.to, ticks, px, x: (at: number) => Math.min(100, Math.max(0, (at - range.from) / span * 100)),
    inside: (at: number) => at >= range.from && at <= range.to };
}

/** The step in effect at `at` (the first one before the steps start). */
export function stepAt(steps: readonly Step[], at: number): Step | null {
  let found: Step | null = steps[0] ?? null;
  for (const step of steps) { if (step.at <= at) found = step; else break; }
  return found;
}

/** The most workers at once within `range` (steps that start before its end and last past its start). */
export function peakIn(steps: readonly Step[], range: Range, now: number): number {
  let peak = 0;
  for (const [i, step] of steps.entries()) {
    const end = steps[i + 1]?.at ?? now;
    if (step.at < range.to && end > range.from && step.at <= now) peak = Math.max(peak, step.total);
  }
  return peak;
}

/** Which side of `range` a lane lies wholly outside of, if any (a running lane's `to` is now). */
export function laneSide(lane: Pick<Lane, "from" | "to">, range: Range): "before" | "after" | null {
  if (lane.to < range.from) return "before";
  if (lane.from > range.to) return "after";
  return null;
}
