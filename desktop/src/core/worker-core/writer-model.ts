// The report writer's model check (WorkerCore.reportWriterFor), moved out of core.ts unchanged.
import type { Engine } from "../heads";
import type { WorkerAdapter } from "./adapter";
import { Effort, ModelId } from "../../contract/model-discovery";
import { isClaudeModel } from "../../contract/claude-model";

/**
 * A model the writer's engine is known to take: one the coordinator's model list advertised, a sibling of the
 * setting's model that differs only in its effort suffix (gemini-4-neon-low → gemini-4-neon-high), a Claude model
 * name, or one Codex's own resolver knows.
 */
export function knownWriterModel(adapters: readonly WorkerAdapter[], isAdvertised: (engine: Engine, id: string) => boolean, engine: Engine, id: string, setting: string | null): boolean {
  if (!ModelId.safeParse(id).success) return false;
  if (id === setting || isAdvertised(engine, id)) return true;
  const suffix = /-([a-z]+)$/;
  const [mine, theirs] = [suffix.exec(id), setting ? suffix.exec(setting) : null];
  if (mine && theirs && Effort.safeParse(mine[1]).success && Effort.safeParse(theirs[1]).success
    && id.slice(0, mine.index) === setting!.slice(0, theirs.index)) return true;
  if (engine === "claude") return isClaudeModel(id);
  if (engine !== "codex") return false;
  const adapter = adapters.find(candidate => candidate.engine === engine && candidate.kind !== "component-editor");
  try { return !!adapter?.resolveModel && "model" in adapter.resolveModel({}, id, known => isAdvertised(engine, known)); }
  catch { return false; }
}
