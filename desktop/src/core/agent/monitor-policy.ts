// App-managed Claude workers have no Monitor (2026-11-18, the user): claude-workers.ts passes it in `--disallowedTools`. The hold for a live
// Monitor there stays as machinery. Codex workers have none either: `app_monitor_*` are the coordinator's own app tools, so a worker's call
// of one is handed back as data (intent stays data; this policy never launches or replays it).
export const MONITOR_HANDBACK = "Monitors are coordinator-only: report the original monitor input, working directory, purpose and completion condition; the coordinator may run it only within the existing user-authorized scope and approval contract. Its monitor runs in the workspace sandbox with network disabled: report a command needing network as a blocker (stage, current state), not a monitor request. Do not substitute a shell background job, retry with another tool, or treat this rejection as approval.";
export function monitorHandback(tool: string, input: unknown, correlation: Record<string, unknown>) {
  return { code: "coordinator_only_monitor", error: MONITOR_HANDBACK, handback: { tool, input, ...correlation }, executed: false };
}
