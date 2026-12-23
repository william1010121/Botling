// The left column's worker list, as pure functions: a bot's app-managed workers indented under its row, each one
// item named by its worker name (status and time on a second line). Its sub bots' workers are in the same list,
// each labelled with its sub bot. Workers opened for the same job (the name the bot gave with app_handoff's `group`,
// else the turn that handed them off) are one job item, its workers listed only once it is clicked open; never across
// bots (a sub bot's job is its own item, beside the bot's). At most 3 items (a job counts 1), the rest "N more".
// A finished worker stays until it is seen: its bot's chat was open after it ended, or it was opened itself; then it is
// gone the next time the list draws (it shows, greyed, only while it is the one open). A job goes once every worker
// in it is done and seen. No blue dot on a worker or a job: the bot row's count is where news shows. "Settle down"
// moves a finished worker to the right column's Settled at once. The bot's count folds the whole list. What is seen,
// the first start (older workers count as seen), the fold and the opened jobs are kept in this window's storage.
import { LISTED_AFTER_ENDING_MS, type BotView, type SubagentRowView } from "../contract";
import { formatDuration } from "../contract/duration";
import { workerRowsOf } from "./worker-panel";

export const RAIL_WORKERS_AT_MOST = 3;
/** A job with this many workers (or more) shows one segmented bar instead of a dot per worker, and "done of" in its count. */
export const RAIL_JOB_MANY = 4;

export type Lang = "en" | "zh-Hant";
export type RailWorkerState = "running" | "parked" | "done" | "failed" | "stopped";

export interface RailMarks {
  viewed: ViewedWorkers;
  /** Workers that ended before this time count as viewed (the list's first start). */
  since: number;
  /** The worker open in the main area, and its owner. */
  watching: { botId: string; id: string } | null;
  /** Bots whose whole list is folded (from the count on the bot row). */
  folded: ReadonlySet<string>;
  /** Bots whose "N more" was clicked (every item shows). */
  all: ReadonlySet<string>;
  /** Jobs clicked open (`RailJob.key`). */
  jobsOpen?: ReadonlySet<string>;
}

export interface RailWorkerItem {
  kind: "worker";
  row: SubagentRowView;
  ownerId: string;
  /** The sub bot it belongs to (its label), null for the bot's own. */
  subBot: { id: string; name: string } | null;
  /** Its owner and job (`<owner>|<group id>`), or its row id when it was opened for no job. */
  groupKey: string;
  state: RailWorkerState;
  /** Ended and not seen yet. */
  unread: boolean;
  /** Ended and opened: greyed (it shows only while open). */
  viewed: boolean;
  /** Open in the main area now. */
  selected: boolean;
  /** Has a row in the rail, including inside an expanded job. */
  listed: boolean;
}

/** Several workers of one bot opened for one job: one item, its workers shown once it is clicked open. */
export interface RailJob {
  kind: "job";
  /** `<owner>|<group id>` (what keeps it open). */
  key: string;
  title: string;
  ownerId: string;
  subBot: RailWorkerItem["subBot"];
  /** Its workers, in the list's order. */
  members: RailWorkerItem[];
  open: boolean;
  /** The workers shown under it: none until opened, then at most 3 unless "all". */
  shown: RailWorkerItem[];
  more: number;
  /** Its "N more" was clicked and it has more than 3. */
  showingAll: boolean;
  /** One of its workers is open in the main area. */
  selected: boolean;
}

export type RailEntry = RailWorkerItem | RailJob;

export interface RailWorkerList {
  /** Every listed worker, its sub bots' included (the count on the bot row). */
  total: number;
  unread: number;
  folded: boolean;
  /** The items shown: none when folded, at most 3 unless "all". */
  items: RailEntry[];
  /** How many "N more" hides. */
  more: number;
  /** "N more" was clicked and there were more than 3. */
  showingAll: boolean;
}

const ended = (row: Pick<SubagentRowView, "startedAt" | "endedAt">) => row.endedAt ?? row.startedAt;
/** "parked": its run ended and the app waits on its job (app_wait), then resumes it. */
const stateOf = (row: Pick<SubagentRowView, "status" | "wait">): RailWorkerState =>
  row.status === "running" ? "running" : row.wait ? "parked" : row.status === "completed" ? "done" : row.status;
/** Not finished: at work, or waiting to be resumed. */
const live = (state: RailWorkerState) => state === "running" || state === "parked";
/** A finished worker nobody has viewed for this long counts as viewed and leaves the list. */
export const UNREAD_FOR_MS = 24 * 3_600_000;
const RANK: Record<string, number> = { unreadFailed: 0, unread: 1, running: 2, rest: 3 };

const workerKey = (botId: string, row: SubagentRowView) => JSON.stringify([botId, row.head, row.id, ended(row)]);

/** A bot's items, unsorted. `all` keeps hidden workers for job summaries. */
function collect(bot: Pick<BotView, "id" | "name" | "subagentRows">, now: number, marks: RailMarks, subBot: RailWorkerItem["subBot"], all = false): RailWorkerItem[] {
  const items: RailWorkerItem[] = [];
  for (const row of workerRowsOf(bot)) {
    if (row.settled) continue;
    const state = stateOf(row);
    const selected = marks.watching?.botId === bot.id && marks.watching.id === row.id;
    const base = { kind: "worker" as const, row, ownerId: bot.id, subBot, groupKey: row.group ? `${bot.id}|${row.group.id}` : row.id, state, selected };
    if (live(state)) { items.push({ ...base, unread: false, viewed: false, listed: true }); continue; }
    const seen = marks.viewed.completions.get(workerKey(bot.id, row));
    const legacySeen = ended(row) <= marks.viewed.legacyBefore && marks.viewed.legacy.has(row.id);
    const unread = seen === undefined && !legacySeen && ended(row) >= marks.since && now - ended(row) <= UNREAD_FOR_MS;
    const back = row.unsettledAt !== null && row.unsettledAt >= ended(row)
      && now - row.unsettledAt < LISTED_AFTER_ENDING_MS && (seen === undefined || seen < row.unsettledAt);
    const listed = unread || selected || back;
    if (all || listed) items.push({ ...base, unread: unread && !selected, viewed: !unread || selected, listed });
  }
  return items;
}

/**
 * Sorted items with one job's workers merged into one item where it first comes (two or more of them; one alone stays
 * a worker). A job is listed while any of its workers is, and then holds all its workers that are not settled.
 */
function merged(everyone: RailWorkerItem[], marks: RailMarks): RailEntry[] {
  const byKey = new Map<string, RailWorkerItem[]>();
  for (const item of everyone) byKey.set(item.groupKey, [...(byKey.get(item.groupKey) ?? []), item]);
  const out: RailEntry[] = [];
  const done = new Set<string>();
  for (const item of everyone) {
    if (!item.listed || done.has(item.groupKey)) continue;
    const members = byKey.get(item.groupKey)!;
    if (!item.row.group || members.length < 2) { out.push(item); continue; }
    done.add(item.groupKey);
    const open = marks.jobsOpen?.has(item.groupKey) ?? false;
    const all = marks.all.has(item.groupKey);
    const listed = members.filter((member) => member.listed);
    const shown = !open ? [] : all ? listed : listed.slice(0, RAIL_WORKERS_AT_MOST);
    out.push({
      kind: "job", key: item.groupKey, title: item.row.group.title || item.row.title, ownerId: item.ownerId, subBot: item.subBot,
      members, open, shown, more: open ? listed.length - shown.length : 0, showingAll: open && all && listed.length > RAIL_WORKERS_AT_MOST, selected: members.some((member) => member.selected),
    });
  }
  return out;
}

/** Items in order: unread failures, other unread, running (newest first), then the open or brought-back ones. */
function sorted(items: RailWorkerItem[]): RailWorkerItem[] {
  const rank = (item: RailWorkerItem) => (item.unread ? (item.state === "failed" ? RANK.unreadFailed! : RANK.unread!) : live(item.state) ? RANK.running! : RANK.rest!);
  const time = (item: RailWorkerItem) => (live(item.state) ? item.row.startedAt : ended(item.row));
  return items.sort((a, b) => rank(a) - rank(b) || time(b) - time(a));
}

/** A bot's own workers listed on their own, in order (jobs not merged). */
export function railWorkerItems(bot: Pick<BotView, "id" | "name" | "subagentRows">, now: number, marks: RailMarks): RailWorkerItem[] {
  return sorted(collect(bot, now, marks, null));
}

/** Its sub bots, theirs under each (depth-first, as the bots list orders them). */
export function subBotsUnder(bot: BotView, bots: BotView[], depth = 0): BotView[] {
  if (depth >= 8) return [];
  return bots.filter((candidate) => candidate.parent === bot.id && candidate.id !== bot.id).flatMap((sub) => [sub, ...subBotsUnder(sub, bots, depth + 1)]);
}

/** The list under a bot row: its own workers and its sub bots' (labelled), sorted together, one job's merged, then capped. */
export function railWorkers(bot: BotView, bots: BotView[], now: number, marks: RailMarks): RailWorkerList {
  const items = merged(sorted([
    ...collect(bot, now, marks, null, true),
    ...subBotsUnder(bot, bots).flatMap((sub) => collect(sub, now, marks,
      { id: sub.id, name: sub.name }, true)),
  ]), marks);
  const workers = items.flatMap((entry) => (entry.kind === "job" ? entry.members.filter((item) => item.listed) : [entry]));
  const total = workers.length, unread = workers.filter((item) => item.unread).length;
  const folded = marks.folded.has(bot.id);
  if (folded) return { total, unread, folded, items: [], more: 0, showingAll: false };
  const all = marks.all.has(bot.id);
  const shown = all ? items : items.slice(0, RAIL_WORKERS_AT_MOST);
  return { total, unread, folded, items: shown, more: items.length - shown.length, showingAll: all && items.length > RAIL_WORKERS_AT_MOST };
}

// Words (the shell's language; English for anything else).
const WORDS = {
  en: {
    running: "Running", parked: "Waiting", done: "Done", failed: "Failed", stopped: "Stopped", viewed: "Viewed",
    waiting: {
      command: "Waiting for background command: ", monitor: "Waiting for Monitor: ", monitorRunning: "Monitor running: ",
      agent: "Waiting for background agent: ", process: "Waiting for its earlier process to end", apiRetry: "",
    },
    more: (n: number) => `${n} more`, fewer: "Show fewer", settle: "Settle down", settleHint: "Settle down: move to Settled in the right column",
    ran: (t: string) => `ran ${t}`,
    fold: (name: string) => `Fold ${name}’s workers`, unfold: (name: string, n: number) => `Show ${name}’s ${n} worker${n === 1 ? "" : "s"}`,
    unread: (n: number) => `${n} finished, not viewed yet`, failedCount: (n: number) => `${n} failed`, workers: (n: number) => `${n} worker${n === 1 ? "" : "s"}`, sep: " · ",
    doneOf: (done: number, n: number) => `${done}/${n} done`,
    openJob: (title: string, n: number) => `Show the ${n} workers of ${title}`, closeJob: (title: string) => `Fold ${title}`,
    checked: (t: string) => `checked ${t} ago`, unchecked: "not checked yet", checkBroken: "check failing", until: (when: string) => `until ${when}`,
    stopWait: "Stop waiting", stopWaitHint: "Stop waiting: it is not resumed; its report goes to the bot",
    ofSubBot: (name: string) => `of the chat ${name}`, moreLabel: (name: string, n: number) => `Show ${n} more of ${name}’s workers`,
  },
  "zh-Hant": {
    running: "進行中", parked: "等待中", done: "做完", failed: "失敗", stopped: "已停止", viewed: "已看過",
    waiting: { command: "等背景指令：", monitor: "等 Monitor：", monitorRunning: "Monitor 執行中：", agent: "等背景 agent：", process: "等它先前的行程結束", apiRetry: "" },
    more: (n: number) => `還有 ${n} 個`, fewer: "收合", settle: "收起", settleHint: "收起：移到右側欄的「已收起」",
    ran: (t: string) => `跑了 ${t}`,
    fold: (name: string) => `折起 ${name} 的 worker`, unfold: (name: string, n: number) => `展開 ${name} 的 ${n} 個 worker`,
    unread: (n: number) => `${n} 個做完還沒看`, failedCount: (n: number) => `${n} 失敗`, workers: (n: number) => `${n} 個`, sep: "・",
    doneOf: (done: number, n: number) => `${done}/${n} 做完`,
    openJob: (title: string, n: number) => `展開 ${title} 的 ${n} 個 worker`, closeJob: (title: string) => `收合 ${title}`,
    checked: (t: string) => `${t}前檢查`, unchecked: "尚未檢查", checkBroken: "檢查指令有問題", until: (when: string) => `期限 ${when}`,
    stopWait: "停止等待", stopWaitHint: "停止等待：不再喚醒它，它的回報直接交給 bot",
    ofSubBot: (name: string) => `子聊天室 ${name} 的`, moreLabel: (name: string, n: number) => `顯示 ${name} 其餘 ${n} 個 worker`,
  },
} as const;

export type RailWords = (typeof WORDS)["en"];
export const railWords = (lang: string | null | undefined): RailWords => (lang === "zh-Hant" ? WORDS["zh-Hant"] : WORDS.en) as RailWords;

/** A waiting worker's last check and deadline: "checked 2 min ago · until 14:30". */
export function railWaitDetail(wait: NonNullable<SubagentRowView["wait"]>, now: number, lang: string | null | undefined): string {
  const w = railWords(lang);
  const end = new Date(wait.until), today = new Date(now);
  const two = (n: number) => String(n).padStart(2, "0");
  const clock = `${two(end.getHours())}:${two(end.getMinutes())}`;
  const when = end.toDateString() === today.toDateString() ? clock : `${end.getMonth() + 1}/${end.getDate()} ${clock}`;
  const check = wait.broken ? w.checkBroken : wait.lastCheck === null ? w.unchecked : w.checked(formatDuration(Math.max(0, now - wait.lastCheck), { style: "rounded", lang }));
  return [check, w.until(when)].join(w.sep);
}

/** An item's second line after its state: how long so far (running), how long it ran (unread), nothing once viewed. */
export function railWorkerTime(item: RailWorkerItem, now: number, lang: string | null | undefined): string {
  // Its words waiting (its process finishing background work): how long they have waited.
  if (item.state === "running" && item.row.waitingOn) return formatDuration(now - item.row.waitingOn.since, { style: "rounded", lang });
  if (item.state === "running") return formatDuration(now - item.row.startedAt, { style: "rounded", lang });
  // A waiting one says its job on this line, and its checks on the next (`railWaitDetail`).
  if (item.state === "parked") return "";
  if (item.viewed) return "";
  return railWords(lang).ran(formatDuration(ended(item.row) - item.row.startedAt, { style: "rounded", lang }));
}

/** A job's second line: how many failed (if any), how many workers, how long since the first started (to its last end). */
export function railJobMeta(job: RailJob, now: number, lang: string | null | undefined): string {
  const parts = railJobParts(job, now, lang);
  return [parts.failed, parts.rest].filter(Boolean).join(railWords(lang).sep);
}

/** A job with many workers: one segmented bar in the column, and "done of" in its count. */
export const railJobMany = (job: Pick<RailJob, "members">): boolean => job.members.length >= RAIL_JOB_MANY;

/** How many of a job's workers are in each state (the column's progress bar). */
export function railJobCounts(members: readonly Pick<RailWorkerItem, "state">[]): Record<RailWorkerState, number> {
  const counts: Record<RailWorkerState, number> = { running: 0, parked: 0, done: 0, failed: 0, stopped: 0 };
  for (const item of members) counts[item.state] += 1;
  return counts;
}

/** A job's mark: running while one runs (its failures show on the second line), then failed if one failed, else done. */
export function railJobState(job: RailJob): RailWorkerState {
  if (job.members.some((item) => item.state === "running")) return "running";
  if (job.members.some((item) => item.state === "parked")) return "parked";
  return job.members.some((item) => item.state === "failed") ? "failed" : "done";
}

/** A job's second line in parts: the failures (red, absent when none), then how many and how long. */
export function railJobParts(job: RailJob, now: number, lang: string | null | undefined): { failed: string | null; rest: string } {
  const w = railWords(lang);
  const failed = job.members.filter((item) => item.state === "failed").length;
  const start = Math.min(...job.members.map((item) => item.row.startedAt));
  const end = job.members.some((item) => live(item.state)) ? now : Math.max(...job.members.map((item) => ended(item.row)));
  const count = railJobMany(job) ? w.doneOf(job.members.filter((item) => item.state === "done").length, job.members.length) : w.workers(job.members.length);
  return { failed: failed ? w.failedCount(failed) : null, rest: [count, formatDuration(end - start, { style: "rounded", lang })].join(w.sep) };
}

/** An item's state word ("Done", or "Viewed" once opened). */
export function railStateWord(item: RailWorkerItem, lang: string | null | undefined): string {
  const w = railWords(lang);
  const on = item.state === "running" ? item.row.waitingOn : undefined;
  // "apiRetry": the core's whole line ("API 暫時擋住，30 秒後重試（1/3）").
  if (item.state === "parked") return `${w.parked}${w.sep}${item.row.wait!.label}`;
  if (on) return on.kind === "process" ? w.waiting.process : `${w.waiting[on.kind]}${on.title}`;
  if (item.viewed && item.state !== "running") return `${w[item.state]} · ${w.viewed}`;
  return w[item.state];
}

// Kept in this window's storage (it survives a restart; storage refused: only until reload).
const VIEWED_KEY = "botling.railWorkers.viewed";
const COMPLETIONS_KEY = "botling.railWorkers.viewedCompletions";
const SINCE_KEY = "botling.railWorkers.since";
const FOLD_KEY = "botling.railWorkers.fold";
const JOBS_KEY = "botling.railWorkers.jobsOpen";

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
function readJSON(key: string): unknown {
  try { return JSON.parse(localStorage.getItem(key) ?? "null"); } catch { return null; }
}
function writeJSON(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage refused */ }
}

export interface ViewedWorkers {
  /** The old id-only marks apply to completions already present at upgrade. */
  legacy: ReadonlySet<string>;
  legacyBefore: number;
  /** Completion key → last completion or explicit restore acknowledged by the user. */
  completions: ReadonlyMap<string, number>;
}

function completionEntries(value: unknown, now: number): Map<string, number> {
  const entries = new Map<string, number>();
  if (Array.isArray(value)) for (const entry of value) {
    if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number"
      && Number.isFinite(entry[1]) && now - entry[1] <= UNREAD_FOR_MS) entries.set(entry[0], entry[1]);
  }
  return entries;
}

export function readViewedWorkers(now = Date.now()): ViewedWorkers {
  const kept = readJSON(COMPLETIONS_KEY) as { legacyBefore?: unknown; entries?: unknown } | null;
  const legacyBefore = typeof kept?.legacyBefore === "number" && Number.isFinite(kept.legacyBefore) ? kept.legacyBefore : now;
  if (kept === null) writeJSON(COMPLETIONS_KEY, { legacyBefore, entries: [] });
  const legacy = new Set(now - legacyBefore <= UNREAD_FOR_MS ? strings(readJSON(VIEWED_KEY)) : []);
  return { legacy, legacyBefore, completions: completionEntries(kept?.entries, now) };
}

/** Keep marks for as long as their rows can be listed, regardless of how many workers finished. */
export function markViewed(viewed: ViewedWorkers, botId: string, rows: SubagentRowView[], now = Date.now()): ViewedWorkers {
  let next: Map<string, number> | undefined;
  for (const row of rows) {
    if (row.subBot || row.settled || row.status === "running") continue;
    const at = Math.max(ended(row), row.unsettledAt ?? 0);
    if (now - at > UNREAD_FOR_MS) continue;
    const key = workerKey(botId, row);
    const seen = (next ?? viewed.completions).get(key);
    if (seen !== undefined && seen >= at) continue;
    (next ??= completionEntries([...viewed.completions], now)).set(key, at);
  }
  if (!next) return viewed;
  // Keep other windows' marks when writing this window's changes.
  const saved = readViewedWorkers(now);
  for (const [key, at] of saved.completions) next.set(key, Math.max(next.get(key) ?? at, at));
  const legacyBefore = Math.min(viewed.legacyBefore, saved.legacyBefore);
  writeJSON(COMPLETIONS_KEY, { legacyBefore, entries: [...next] });
  return { ...viewed, legacyBefore, completions: next };
}

/** The jobs clicked open (kept). */
export function readOpenJobs(): Set<string> {
  return new Set(strings(readJSON(JOBS_KEY)));
}

/** Opens or folds a job; the kept set (at most 200). */
export function toggleOpenJob(key: string): Set<string> {
  const list = [...readOpenJobs()];
  const next = list.includes(key) ? list.filter((id) => id !== key) : [...list, key].slice(-200);
  writeJSON(JOBS_KEY, next);
  return new Set(next);
}

/** The list's first start (kept): workers that ended before it count as viewed. */
export function readRailSince(now: number): number {
  const kept = readJSON(SINCE_KEY);
  if (typeof kept === "number" && Number.isFinite(kept)) return kept;
  writeJSON(SINCE_KEY, now);
  return now;
}

export interface RailFold { folded: string[] }

export function readRailFold(): RailFold {
  const kept = readJSON(FOLD_KEY) as Partial<RailFold> | null;
  return { folded: strings(kept?.folded) };
}

/** Folds or unfolds a bot's list; the kept fold. */
export function toggleRailFold(botId: string): RailFold {
  const list = readRailFold().folded;
  const next = { folded: list.includes(botId) ? list.filter((id) => id !== botId) : [...list, botId].slice(-200) };
  writeJSON(FOLD_KEY, next);
  return next;
}
