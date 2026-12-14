// The words of a refused app_task_checkpoint (moved out of core.ts, which decides which inputs pass).
import type { CheckpointArgs } from "./core";

export const CHECKPOINT_OUTCOMES = ["complete", "waiting_user", "waiting_dependency", "blocked"] as const;
export const MAX_EVIDENCE = 16_000;

/** What a refused checkpoint field held, in a few words (the evidence text itself is never echoed). */
function receivedKind(value: unknown): string {
  if (value === undefined) return "nothing";
  if (value === null) return "null";
  if (Array.isArray(value)) return "a list";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

/** Quoted with JSON.stringify (no raw line break) and cut short. */
function quoteShort(value: unknown): string {
  if (value === undefined) return "nothing";
  let text: string;
  try { text = JSON.stringify(value) ?? String(value); } catch { text = String(value); }
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

/** The message for a refused app_task_checkpoint: names each wrong field. Only the text; which inputs pass is decided by the caller. */
export function checkpointRefusal(args: CheckpointArgs, outcome: string): string {
  const parts = ["Checkpoint outcome and concrete evidence required."];
  if (!(CHECKPOINT_OUTCOMES as readonly string[]).includes(outcome))
    parts.push(`outcome must be exactly one of ${CHECKPOINT_OUTCOMES.map((o) => JSON.stringify(o)).join(", ")} (received ${quoteShort(args.outcome)}).`);
  const evidence = args.evidence;
  if (typeof evidence !== "string") parts.push(`evidence must be ONE string, not a list or object, and not empty (received ${receivedKind(evidence)}).`);
  else if (!evidence.trim()) parts.push("evidence must not be empty: state the concrete check you made.");
  else if (evidence.length > MAX_EVIDENCE) parts.push(`evidence is ${evidence.length} characters; the limit is ${MAX_EVIDENCE}. Shorten it.`);
  const nested = (args as Record<string, unknown>).arguments;
  if (typeof nested === "object" && nested !== null) parts.push('Put task_id, run, outcome and evidence at the top level, not inside an "arguments" object.');
  return parts.join(" ");
}
