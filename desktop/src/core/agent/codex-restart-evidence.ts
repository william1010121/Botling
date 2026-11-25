import { isPlainObject } from "./mcp-aggregator/canonical";

export type CodexRestartEvidence =
  | { state: "completed"; said: { text: string; phase: string | null }[] }
  | { state: "interrupted" }
  | { state: "unconfirmed" };

/** A restart can use only the outcome of the original, latest turn in the saved thread. */
export function codexRestartEvidence(thread: unknown, threadId: string | null, turnId: string): CodexRestartEvidence {
  if (!threadId || !isPlainObject(thread) || thread.id !== threadId || !Array.isArray(thread.turns)) return { state: "unconfirmed" };
  const turn: unknown = thread.turns.at(-1);
  if (!isPlainObject(turn) || turn.id !== turnId) return { state: "unconfirmed" };
  if (turn.status === "interrupted") {
    const resolved = Array.isArray(turn.items) && turn.items.every(item => isPlainObject(item) && (
      (typeof item.type === "string" && ["agentMessage", "reasoning", "plan", "contextCompaction"].includes(item.type)) ||
      (typeof item.status === "string" && ["completed", "failed", "declined"].includes(item.status))
    ));
    return { state: resolved ? "interrupted" : "unconfirmed" };
  }
  if (turn.status !== "completed") return { state: "unconfirmed" };
  const said = (Array.isArray(turn.items) ? turn.items : []).flatMap(item => {
    if (!isPlainObject(item) || item.type !== "agentMessage") return [];
    return [{ text: typeof item.text === "string" ? item.text : "", phase: typeof item.phase === "string" ? item.phase : null }];
  });
  return { state: "completed", said };
}
