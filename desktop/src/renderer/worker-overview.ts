// The worker overview page (WorkerOverview.tsx), as pure functions: every worker of a bot (its sub bots' too, labelled), not settled, in its
// jobs (the name the bot gave with app_handoff's `group`, else the turn that handed them off), each job with its counts. Nothing is stored:
// the rows are the ones the bots already carry (`subagentRows`).
import type { BotView, SubagentRowView } from "../contract";
import { workerRowsOf } from "./worker-panel";
import { railJobCounts, subBotsUnder, type RailWorkerState } from "./rail-workers";


export interface OverviewWorker {
  row: SubagentRowView;
  ownerId: string;
  /** The sub bot it belongs to (its label), null for the bot's own. */
  subBot: string | null;
  state: RailWorkerState;
}

interface OverviewJob {
  /** `<owner>|<group id>` (the rail's job key), or "" for the workers opened for no job. */
  key: string;
  title: string;
  workers: OverviewWorker[];
  counts: Record<RailWorkerState, number>;
  /** First start, and last end (now while one runs). */
  end: number;
}

const stateOf = (status: SubagentRowView["status"]): RailWorkerState => (status === "completed" ? "done" : status);
const ended = (row: Pick<SubagentRowView, "startedAt" | "endedAt">) => row.endedAt ?? row.startedAt;
const RANK: Record<RailWorkerState, number> = { failed: 0, running: 1, done: 2, stopped: 3 };

/** A bot's jobs for the overview: running first, then the most recently active; inside a job, failed, running, done, stopped. */
export function overviewJobs(bot: BotView, bots: BotView[], now: number, untitled: string): OverviewJob[] {
  const owners: { owner: BotView; subBot: string | null }[] = [{ owner: bot, subBot: null }, ...subBotsUnder(bot, bots).map((sub) => ({ owner: sub, subBot: sub.name }))];
  const byKey = new Map<string, { title: string; workers: OverviewWorker[] }>();
  for (const { owner, subBot } of owners) {
    for (const row of workerRowsOf(owner)) {
      if (row.settled) continue;
      const key = row.group ? `${owner.id}|${row.group.id}` : "";
      const entry = byKey.get(key) ?? { title: row.group ? row.group.title || row.title : untitled, workers: [] };
      entry.workers.push({ row, ownerId: owner.id, subBot, state: stateOf(row.status) });
      byKey.set(key, entry);
    }
  }
  const jobs = [...byKey].map(([key, { title, workers }]): OverviewJob => {
    workers.sort((a, b) => RANK[a.state] - RANK[b.state] || b.row.startedAt - a.row.startedAt);
    const counts = railJobCounts(workers);
    return { key, title, workers, counts, end: counts.running ? now : Math.max(...workers.map((w) => ended(w.row))) };
  });
  // The workers of no job come last.
  return jobs.sort((a, b) => Number(a.key === "") - Number(b.key === "") || Number(b.counts.running > 0) - Number(a.counts.running > 0) || b.end - a.end);
}

/**
 * What the page lists first and what it tucks away: the workers at work come first (their jobs together), then the failed, which need a look;
 * everything finished (done, stopped) goes behind one folded line. The one shown at the start: the first of those, else the first finished.
 */
export function overviewSections(workers: readonly OverviewWorker[]): { active: OverviewWorker[]; failed: OverviewWorker[]; finished: OverviewWorker[] } {
  const active = workers.filter((w) => w.state === "running");
  const failed = workers.filter((w) => w.state === "failed");
  const finished = workers.filter((w) => w.state === "done" || w.state === "stopped");
  return { active, failed, finished };
}

const WORDS = {
  en: {
    title: "Worker overview", all: "All workers", noJob: "Other workers", scope: "Show",
    states: { running: "Running", done: "Done", failed: "Failed", stopped: "Stopped" } as Record<RailWorkerState, string>,
    task: "Task", dismiss: "Move to Finished", jump: "Jump to the newest step", earlier: (n: number) => `${n} earlier steps`,
    columns: "Panes per row", perRow: (n: number) => `${n} per row`, steps: "Steps", result: "Handed back", unavailable: "Could not load worker",
    noSteps: "No steps yet", loading: "Loading…", openChat: "Open in the chat view", finished: "Finished",
    emptyHint: (name: string) => `When ${name} hands work to a worker, it shows up here.`,
    back: "Back to chat",
  },
  "zh-Hant": {
    title: "Worker 統整", all: "全部 worker", noJob: "其他 worker", scope: "範圍", states: { running: "進行中", done: "做完", failed: "失敗", stopped: "已停止" } as Record<RailWorkerState, string>,
    task: "任務", dismiss: "收進已完成", jump: "跳到最新一步", earlier: (n: number) => `前面還有 ${n} 步，點此展開`,
    columns: "每列幾個", perRow: (n: number) => `每列 ${n} 個`, steps: "步驟", result: "回報", unavailable: "無法載入 worker", noSteps: "還沒有步驟", loading: "載入中…", openChat: "在聊天視窗打開", finished: "已完成",
    emptyHint: (name: string) => `${name} 把工作交給 worker 後，會出現在這裡。`,
    back: "回到聊天",
  },
} as const;
export type OverviewWords = (typeof WORDS)[keyof typeof WORDS];
export const overviewWords = (lang: string | null | undefined): OverviewWords => (lang === "zh-Hant" ? WORDS["zh-Hant"] : WORDS.en);
