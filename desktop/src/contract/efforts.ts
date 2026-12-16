// The thinking-effort levels each engine's own control takes, shared by the core (what it launches with) and the
// Settings page (what it offers): Claude's `--effort`, Codex's `effort`, Antigravity's ACP `thinking_level`.
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
export const EFFORTS_BY_ENGINE: Record<"claude" | "codex" | "agy", readonly EffortLevel[]> = {
  claude: EFFORT_LEVELS,
  codex: ["low", "medium", "high", "xhigh"],
  agy: ["low", "medium", "high", "xhigh"],
};

/**
 * Antigravity names some models with their thinking level: in ACP 1.5 "gemini-4-neon-low" is the model "gemini-4-neon"
 * at `thought_level` low (core/agent/model-discovery.ts), so selecting it sets that level, and a different effort sent
 * after it switches the model back. The one rule for every place that picks or shows an Antigravity effort: a model id
 * that ends in a level (-low, -medium, -high, -xhigh) runs at that level, whatever effort is set beside it. A model
 * with no level in its id (Orchestrator, a bare base id) takes the effort as set. Other engines' ids are never read so.
 */
export function modelIdEffort(engine: "claude" | "codex" | "agy", model: string | null | undefined): EffortLevel | null {
  if (engine !== "agy" || typeof model !== "string") return null;
  const level = /-(low|medium|high|xhigh)$/.exec(model.trim())?.[1];
  return level ? level as EffortLevel : null;
}

/** The effort a run of `engine` on `model` actually uses: the model id's own level (`modelIdEffort`), else `effort`. */
export function effortForModel<E extends string | null | undefined>(engine: "claude" | "codex" | "agy", model: string | null | undefined, effort: E): E | EffortLevel {
  return modelIdEffort(engine, model) ?? effort;
}
