import { z } from "zod";

export const monitorStateSchema = z.object({
  startedAt: z.number().finite(),
  deadline: z.number().finite(),
  endedAt: z.number().finite().nullable(),
  reason: z.enum(["task-terminal", "timeout"]).nullable(),
  toolResults: z.number().int().nonnegative(),
  failedTools: z.number().int().nonnegative(),
}).strict();

export type MonitorState = z.output<typeof monitorStateSchema>;
export type MonitorEvent = { failed: boolean };

export function monitorState(startedAt: number, maxMinutes: number): MonitorState {
  return { startedAt, deadline: startedAt + maxMinutes * 60_000, endedAt: null, reason: null, toolResults: 0, failedTools: 0 };
}

/** The monitor observes only tool completion counts for its worker. Its deadline survives an app restart. */
export class TaskBoundMonitor {
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly state: MonitorState, private readonly changed: () => void) {}

  arm(): void {
    if (this.state.reason || this.timer) return;
    const remaining = this.state.deadline - Date.now();
    if (remaining <= 0) this.finish("timeout");
    else this.timer = setTimeout(() => this.finish("timeout"), remaining);
  }

  observe(event: MonitorEvent): void {
    if (this.state.reason) return;
    if (Date.now() >= this.state.deadline) return this.finish("timeout");
    this.state.toolResults += 1;
    if (event.failed) this.state.failedTools += 1;
  }

  pause(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  finish(reason: NonNullable<MonitorState["reason"]>, at = Date.now()): void {
    if (this.state.reason) return;
    this.pause();
    const timedOut = at >= this.state.deadline;
    this.state.reason = timedOut ? "timeout" : reason;
    this.state.endedAt = timedOut ? this.state.deadline : at;
    this.changed();
  }
}

export function monitorSummary(state: MonitorState): string {
  const reason = state.reason === "timeout" ? "time limit reached" : state.reason === "task-terminal" ? "task ended" : "active";
  return `${reason}; ${state.toolResults} tool results, ${state.failedTools} failed.`;
}
