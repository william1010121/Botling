// The chat's right pane's "what is at work now" rows: its workers that run or wait, and its own background commands.
// Answered to `waits.view`, a read: never part of a stored view or a log entry (older strict builds read those).

/** One row. `real`: it waits for something (a command, a Monitor, a check, a retry); a worker just at work is not. */
export interface WaitRow {
  /** The worker's id, or `task:<task.id>` for one of the bot's own background commands. */
  id: string;
  kind: "worker" | "command";
  name: string;
  real: boolean;
  /** `working`: a running worker that waits for nothing; `text` is its latest step ("" when none is known). */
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
}
