// What an app-managed Antigravity WORKER may do. The head (main chat) is not governed here: it keeps `ACP_TOOLS` (agy-acp.ts) and
// its own `agyBypassPermissions` choice. Everything that decides a worker's permission mode and native tool inventory is in
// this file, so going back is one constant each.

/**
 * A worker runs in Antigravity's Full permission ("yolo", the same negotiated mode as the Settings switch) unless the user
 * chose otherwise: settings.json `agyBypassPermissions` is the user's one choice for Antigravity, and an explicit boolean there
 * (`false` = ask for approval) wins for workers too. Unset: this default. Set to false to go back to "workers follow the head".
 * The runtime must still confirm the mode (AgyAcpProtocol.verifyMode); when it refuses, no task is submitted.
 */
export const AGY_WORKERS_FULL_BY_DEFAULT = true;

/**
 * A worker in Full permission also gets Antigravity's own read, search, web and image tools (`AGY_WORKER_NATIVE_TOOLS`).
 * Set to false and a worker's inventory is `finish` only again, as the head's. Approval-mode workers never get them.
 */
export const AGY_WORKER_NATIVE_TOOLS_ENABLED = true;

/**
 * Built-in names the pinned ACP 1.4.3 server knows (`BuiltinTools` values, exact match; an unknown name is logged and skipped):
 * run_command, view_file, create_file, edit_file, list_directory, search_directory, find_file, ask_question, invoke_subagent
 * (`start_subagent` is its deprecated alias), run_workflow, generate_image, search_web, read_url_content, schedule, finish.
 * Kept off for workers, whatever the mode:
 * - run_command: its subprocess stays alive when the ACP server's group is killed (evidence/agy-acp/native-exit-failure.json);
 *   the bridge's own run_command has the process-group cancel on Stop and the process ledger;
 * - invoke_subagent / start_subagent: a native subagent's own tool allowlist and cleanup are unproven (docs/agy-engine.md), and
 *   a worker never delegates (the app's workers are the delegation path, with a Stop button);
 * - ask_question: a worker has no one to ask (app_notify_owner is its channel); the protocol answers it as cancelled and the
 *   turn then counts a denied permission;
 * - run_workflow, schedule: not asked for, and a workflow or timer outlives the run.
 */
export const AGY_WORKER_NATIVE_TOOLS: readonly string[] = ["view_file", "list_directory", "search_directory", "find_file", "search_web", "read_url_content", "generate_image"];

/**
 * Native writes. They run in Antigravity's harness, not through the bridge, so the spec/ guard (spec-guard.ts: workers not on a
 * spec writer's model may not write spec/) cannot see them: only a worker that may write spec/ anyway gets them. Everyone else
 * writes files with the bridge's write_file.
 */
export const AGY_WORKER_NATIVE_WRITE_TOOLS: readonly string[] = ["create_file", "edit_file"];

/** The builtin inventory a worker session starts with (`_meta.antigravity.enabledTools`). `finish` is always on. */
export function agyWorkerEnabledTools(options: { full: boolean; specLocked: boolean }): string[] {
  const base = ["finish"];
  if (!AGY_WORKER_NATIVE_TOOLS_ENABLED || !options.full) return base;
  return [...base, ...AGY_WORKER_NATIVE_TOOLS, ...(options.specLocked ? [] : AGY_WORKER_NATIVE_WRITE_TOOLS)];
}

/**
 * The permission mode a worker starts in, asked as each one starts (so a change in Settings reaches the next worker without
 * restarting the coordinator). `workerBypassPermissions` is the app's answer (bot/head.ts, from the launch settings); without
 * it (a test, another host) the worker follows its head as before. An answer that cannot be read is approval mode.
 */
export function agyWorkerBypass(config: { bypassPermissions?: boolean; workerBypassPermissions?: () => boolean }): boolean {
  if (!config.workerBypassPermissions) return config.bypassPermissions === true;
  try { return config.workerBypassPermissions() === true; } catch { return false; }
}
