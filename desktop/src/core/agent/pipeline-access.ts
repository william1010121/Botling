import type { Engine } from "../heads";

/** A write step requires a runtime that can broker commands inside a fixed workspace sandbox. */
export function pipelineCapabilities(engine: Engine) {
  return { workspaceWrite: engine === "codex" };
}
