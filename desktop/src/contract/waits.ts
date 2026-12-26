// The chat's right pane's "what is at work now" rows: its workers that run or wait, and its own background commands.
// Answered to `waits.view`, a read: never part of a stored view or a log entry (older strict builds read those).

/** How far a job is: `current`/`total` when it printed both, else only its percent. */
export interface WaitProgress {
  current?: number;
  total?: number;
  percent: number;
}

/** One row. `real`: it waits for something (a command, a Monitor, a check, a retry); a worker just at work is not. */
export interface WaitRow {
  /** The worker's id, or `task:<task.id>` for one of the bot's own background commands. */
  id: string;
  kind: "worker" | "command";
  name: string;
  real: boolean;
  /**
   * `working`: a running worker that waits for nothing; `text` is its latest step ("" when none is known), in its call's
   * description where it gave one. A bot's own command has "" here when its `name` already says what it is.
   */
  on: { type: "command" | "monitor" | "agent" | "process" | "apiRetry" | "check" | "working"; text: string };
  /** ms since 1970. */
  startedAt: number;
  /** The newest non-empty line of the command's output. Absent: none yet, or the engine reports no output. */
  line?: string;
  /** The engine reported an output file and it could be read. */
  output?: true;
  /** From a `peek`: the output was not looked at, so nothing is known of it. */
  unread?: true;
  /** Since when the output has not changed (ms); absent when that is not known. */
  changedAt?: number;
  stalled?: true;
  /** app_wait: when its check last ran; `broken`: that check itself could not run. */
  lastCheck?: number;
  broken?: true;
  /** From the worker's app_progress, else its app_wait check or the command's output file. Absent: no numbers known. */
  progress?: WaitProgress;
  /** app_progress: what its numbers count, and `unreadable` when its command could not be run. */
  label?: string;
  unreadable?: true;
  /** The command behind the row, for its tooltip. */
  command?: string;
  /** The worker's latest words. */
  said?: string;
}
