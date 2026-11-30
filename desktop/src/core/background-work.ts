// Presentation and output for 1.x's background-work chips. File paths stay in the core.
import { BackgroundTaskView } from "../contract";
import type { BackgroundTask } from "./background-tasks";
import type { SubagentRecord } from "./subagents";
import { fromSwiftDate } from "./store/records";
import { runPromise } from "./effect/runtime";

/** A persisted task as the chat draws it. Records come from older/newer builds, so anything the
 * strict view rejects (an unknown kind or status, no start time) is null; unreadable optional
 * metadata is absent instead. */
export function backgroundTaskView(value: unknown): BackgroundTaskView | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const task = value as Record<string, unknown>;
  const ms = (date: unknown) => typeof date === "number" && Number.isFinite(date) ? Math.round(fromSwiftDate(date)) : null;
  const text = (field: unknown) => typeof field === "string" ? field : null;
  const started = ms(task.startedAt);
  if (started === null) return null;
  const monitorResult = BackgroundTaskView.shape.monitor.safeParse(task.monitor);
  let monitor = monitorResult.success ? monitorResult.data : undefined;
  // Startup/stop reconciliation may run before an authoritative monitor snapshot arrives.
  // Never display a cached running state as live after its owner process was interrupted.
  if (monitor && task.status !== "running" && ["awaitingApproval", "running", "cancelling"].includes(monitor.execution)) {
    monitor = { ...monitor, execution: "interrupted", callback: ["delivered", "suppressed", "unknown"].includes(monitor.callback) ? monitor.callback : "uncertain" };
  }
  const owner = task.owner && typeof task.owner === "object" ? task.owner as Record<string, unknown> : null;
  const parsed = BackgroundTaskView.safeParse({
    id: task.id, kind: task.kind, title: task.title, status: task.status,
    started, ended: ms(task.endedAt), detail: text(task.detail), fires: ms(task.fireAt),
    schedule: text(task.schedule), recurring: typeof task.recurring === "boolean" ? task.recurring : null,
    summary: text(task.summary),
    ...(monitor ? { monitor } : {}),
    ...(owner && typeof owner.id === "string" && owner.id && typeof owner.label === "string" ? { owner: { kind: "subagent", id: owner.id.slice(0, 200), label: owner.label } } : {}),
  });
  return parsed.success ? parsed.data : null;
}

/** Bot.backgroundTaskOutput: a command's tail, a report, recent subagent steps, or its state. */
export async function backgroundTaskOutput(task: BackgroundTask, subagent?: SubagentRecord): Promise<string> {
  const [BackgroundWork, Effect] = await Promise.all([
    import("./background-work-effect"),
    import("effect/Effect"),
  ]);
  return runPromise(BackgroundWork.BackgroundWork.use((service) => service.output(task, subagent)).pipe(
    Effect.provide(BackgroundWork.layer),
    // The legacy function let a file-close rejection reach its caller unchanged.
    Effect.mapError((error) => error.cause),
  ));
}

/** LaunchText.outputFile: older CLI results carry the output path in their text. */
export function backgroundOutputFile(output: string): string | undefined {
  for (const marker of ["Output is being written to: ", "output_file: "]) {
    const at = output.indexOf(marker);
    if (at < 0) continue;
    const line = output.slice(at + marker.length).split(/[\r\n\u2028\u2029]/)[0]!;
    const path = line.split(". You ")[0]!.trim().replace(/\.$/, "");
    if (path) return path;
  }
}
