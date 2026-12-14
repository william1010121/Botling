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
  row.status === "running" && (row.waitingOn || row.waitingForNetwork) ? "waiting" : row.status;

/** Today's workers of these bots: every running one, and those that ended since midnight. */
export function todayLanes(bots: readonly BotView[], now: number): Lane[] {
  const midnight = startOfDay(now);
  const lanes: Lane[] = [];
  for (const owner of bots) {
    for (const row of workerRowsOf(owner)) {
      const running = row.status === "running";
      const end = running ? now : row.endedAt ?? row.startedAt;
      if (!running && end < midnight) continue;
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
  const running = lanes.filter(lane => lane.row.status === "running").sort((a, b) => a.from - b.from || a.key.localeCompare(b.key));
  const ended = lanes.filter(lane => lane.row.status !== "running").sort((a, b) => b.to - a.to || a.key.localeCompare(b.key));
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
