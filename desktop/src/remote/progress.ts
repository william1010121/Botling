// Remote v1 (docs/remote-v1.md): how far a bot's running and waiting workers are, for the phone's list of them. The same read as the
// desktop's pane (`waits.view`, core/bot/waiting-rows.ts, which parses the numbers); only a worker's id, its
// app_progress label and the numbers leave the computer: never a command, a path or a line of output.
import type { BotView } from "../contract";
import type { WaitRow } from "../contract/waits";
import type { DaemonPort } from "./daemon-types";
import { shownRows } from "./list-views";
import type { RemoteProgress } from "./wire";

/** One bot's rows are read at most this often: a chat being written is read many times a second. */
export const PROGRESS_TTL_MS = 5_000;
const LABEL_CHARS = 80;

const count = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** The progress of these workers among `rows`; a row without numbers says nothing. */
export function progressOf(rows: readonly WaitRow[], workers: ReadonlySet<string>): RemoteProgress[] {
  const out: RemoteProgress[] = [];
  for (const row of rows) {
    const at = row.progress;
    if (row.kind !== "worker" || !workers.has(row.id) || !at || !count(at.percent)) continue;
    const label = row.label ?? (row.on.type === "check" ? row.on.text : "");
    out.push({ id: row.id.slice(0, 200), percent: Math.min(100, at.percent),
      ...(count(at.current) && count(at.total) && at.total > 0 ? { current: at.current, total: at.total } : {}),
      // An `app_wait` check's numbers count what its wait is named for.
      ...(label ? { label: label.slice(0, LABEL_CHARS) } : {}) });
  }
  return out;
}

export class WorkerProgress {
  private readonly kept = new Map<string, { at: number; rows: Promise<readonly WaitRow[]> }>();
  private failed = false;

  constructor(private readonly daemon: DaemonPort, private readonly now: () => number = Date.now, private readonly log?: (message: string) => void) {}

  /** The progress of a bot's workers that run or wait for a job. None: nothing is read. A read that fails is none, never an error. */
  async of(bot: BotView): Promise<RemoteProgress[]> {
    const workers = new Set(shownRows(bot.subagentRows).filter((row) => row.status === "running" || row.wait).map((row) => row.id));
    if (!workers.size || !this.daemon.waitRows) return [];
    const now = this.now();
    for (const [id, seen] of this.kept) if (now - seen.at >= PROGRESS_TTL_MS) this.kept.delete(id);
    let seen = this.kept.get(bot.id);
    if (!seen) {
      seen = { at: now, rows: this.daemon.waitRows(bot.id) };
      this.kept.set(bot.id, seen);
    }
    try {
      return progressOf(await seen.rows, workers);
    } catch (error) {
      if (this.kept.get(bot.id) === seen) this.kept.delete(bot.id);
      // Said once: an older botlingd fails every time.
      if (!this.failed) this.log?.(`remote: reading workers' progress failed: ${error instanceof Error ? error.message : String(error)}`);
      this.failed = true;
      return [];
    }
  }
}
