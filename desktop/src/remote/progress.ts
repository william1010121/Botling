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
/** A chat is not held for its progress longer than this; a later answer serves the reads after it. */
export const PROGRESS_WAIT_MS = 1_000;
/** Numbers older than this are not said. */
export const PROGRESS_RECENT_MS = 60_000;
/** Nothing is asked this long after a read failed: an older botlingd ends the session at a command it does not know. */
export const PROGRESS_REST_MS = 5 * 60_000;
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

interface Held {
  /** The newest rows read, and when they came. */
  last?: { at: number; rows: readonly WaitRow[] };
  /** The read out now; `late`: a chat has already gone without it, so none waits for it again. */
  out?: { done: Promise<void>; late: boolean };
}

export class WorkerProgress {
  private readonly bots = new Map<string, Held>();
  private restUntil = 0;
  private failed = false;

  constructor(private readonly daemon: DaemonPort, private readonly now: () => number = Date.now, private readonly log?: (message: string) => void) {}

  /**
   * The progress of a bot's workers that run or wait for a job. None running or waiting: nothing is read. Never an error,
   * and never longer than `PROGRESS_WAIT_MS`: a read that fails gives none, a late one gives the recent numbers or none.
   */
  async of(bot: BotView): Promise<RemoteProgress[]> {
    const workers = new Set(shownRows(bot.subagentRows).filter((row) => row.status === "running" || row.wait).map((row) => row.id));
    if (!workers.size || !this.daemon.waitRows || this.now() < this.restUntil) return [];
    let held = this.bots.get(bot.id);
    if (!held) this.bots.set(bot.id, held = {});
    if (!held.last || this.now() - held.last.at >= PROGRESS_TTL_MS) await this.wait(held.out ?? this.ask(bot.id, held));
    const last = held.last;
    return last && this.now() - last.at < PROGRESS_RECENT_MS ? progressOf(last.rows, workers) : [];
  }

  private ask(botId: string, held: Held): NonNullable<Held["out"]> {
    const done = this.daemon.waitRows!(botId).then(
      (rows) => { held.last = { at: this.now(), rows }; },
      (error: unknown) => {
        delete held.last;
        this.restUntil = this.now() + PROGRESS_REST_MS;
        // Said once: an older botlingd fails every time.
        if (!this.failed) this.log?.(`remote: reading workers' progress failed: ${error instanceof Error ? error.message : String(error)}`);
        this.failed = true;
      },
    ).finally(() => { delete held.out; });
    return held.out = { done, late: false };
  }

  private async wait(out: NonNullable<Held["out"]>): Promise<void> {
    if (out.late) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([out.done, new Promise<void>((resolve) => { timer = setTimeout(() => { out.late = true; resolve(); }, PROGRESS_WAIT_MS); })]);
    clearTimeout(timer);
  }
}
