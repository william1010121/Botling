// Background waits of the Claude sessions Botling runs, by who runs them.
//
// Bot heads: no background wait may outlast 50 minutes. Claude's prompt cache lives 1 hour; a wait that ends later
// wakes the model on a cold cache (a full rewrite instead of a cheap read). Session dd51206a (2026-11-17) ran Bash with
// run_in_background and timeout 3 700 000 ms; the next model call came 1.01 h after the last. The hook rewrites the
// timeout (`updatedInput`) and tells the model (`additionalContext`), which re-arms the wait if it still needs it. The
// permission decision is left out on purpose: the normal permission flow still decides, on the capped input. Not
// capped: a background Bash with no `timeout` (the CLI stops it after 30 minutes by itself) and a persistent Monitor.
//
// App-managed workers (2026-12-16, the user): no long background wait at all. A cv-compress worker sat 34 min on
// "Waiting for background command: Poll job 3649 until it finishes" (Monitor was already off for workers, 2026-11-18;
// a background Bash poll did the same). A background command or Monitor whose deadline is over 10 minutes, unset (the
// CLI's 30 minutes) or unreadable is denied, and the deny reason tells the worker to hand the wait back instead: its
// coordinator watches the job with an app_routines watch and wakes the same worker when it ends. Shorter background
// work (a build, a short test) still runs. A worker has no Agent/Task (head.ts `agentGuard`), so no background agent.
//
// Botling registers the PreToolUse hook (head.ts `BACKGROUND_CAP_HOOK`, matcher Bash|Monitor) on every non-harmless
// claude session; `HeadConfig.workerBackground` picks the worker rule. The CLI (2.1.323) honours `updatedInput`,
// `additionalContext` and a `deny` from a PreToolUse hook, in every permission mode.

export const BACKGROUND_WAIT_CAP_MS = 50 * 60 * 1000;
/** The longest background command (or Monitor) an app-managed worker may start (`workerBackgroundDecision`). */
export const WORKER_BACKGROUND_LIMIT_MS = 10 * 60 * 1000;
export const BACKGROUND_CAP_HOOK = "botling-background-cap";

/** What a worker reads when its long background wait is denied. */
export const WORKER_WAIT_DENIED = "Botling: an app-managed worker may not wait in the background longer than 10 minutes (an unset timeout counts as 30). For a short command, set timeout ≤ 600000. For a long job (cluster job, remote run, CI), start it, then end your run with a wait hand-back: what you wait on, a check command runnable from the bot's folder (network allowed), how done and failed show in its output, and your next step. Your coordinator watches it and resumes you in this session with the result. Do not poll in a loop.";

const own = (object: unknown, key: string): unknown =>
  object && typeof object === "object" && Object.hasOwn(object, key) ? (object as Record<string, unknown>)[key] : undefined;
// The CLI's schemas accept "true" and "3700000" for a boolean and a number; a string never slips past the cap.
const isTrue = (value: unknown): boolean => value === true || value === "true";
const asMs = (value: unknown): number | null => {
  const ms = typeof value === "string" && /^\s*\d+(\.\d+)?\s*$/.test(value) ? Number(value) : value;
  return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
};

/** The wait a PreToolUse call asks for: a background Bash (`timeout`) or a Monitor (`timeout_ms`; persistent: no deadline). Null: it is no background wait. */
function backgroundWait(input: unknown): { field: "timeout" | "timeout_ms"; asked: number | null; persistent: boolean } | null {
  if (own(input, "hook_event_name") !== "PreToolUse") return null;
  const call = own(input, "tool_input");
  const tool = own(input, "tool_name");
  if (tool === "Bash" && isTrue(own(call, "run_in_background"))) return { field: "timeout", asked: asMs(own(call, "timeout")), persistent: false };
  if (tool === "Monitor") return { field: "timeout_ms", asked: asMs(own(call, "timeout_ms")), persistent: isTrue(own(call, "persistent")) };
  return null;
}

/** The hook's answer for a bot head: the same call with its wait capped (and a note for the model), or `{}` when nothing needs capping. */
export function backgroundCapDecision(input: unknown): Record<string, unknown> {
  const wait = backgroundWait(input);
  if (!wait || wait.persistent || wait.asked === null || wait.asked <= BACKGROUND_WAIT_CAP_MS) return {};
  const { field, asked } = wait;
  return { hookSpecificOutput: { hookEventName: "PreToolUse",
    updatedInput: { ...(own(input, "tool_input") as Record<string, unknown>), [field]: BACKGROUND_WAIT_CAP_MS },
    additionalContext: `Botling capped this background wait at 50 minutes (${field} ${BACKGROUND_WAIT_CAP_MS} ms; you asked for ${asked} ms) so the prompt cache stays warm. If it ends at the cap and you still need the result, start the wait again.` } };
}

/** The hook's answer for an app-managed worker: a background wait over 10 minutes, unset or unreadable is denied; `{}` lets the call go on. */
export function workerBackgroundDecision(input: unknown): Record<string, unknown> {
  const wait = backgroundWait(input);
  if (!wait || (!wait.persistent && wait.asked !== null && wait.asked <= WORKER_BACKGROUND_LIMIT_MS)) return {};
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: WORKER_WAIT_DENIED } };
}
