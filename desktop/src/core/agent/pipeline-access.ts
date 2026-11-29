import type { Engine } from "../heads";

type WorkspaceWrite = "sandboxed" | "unsandboxed" | false;

/** Pipeline approval grants the selected engine's write mode for this step. */
export function pipelineCapabilities(engine: Engine): { workspaceWrite: WorkspaceWrite } {
  switch (engine) {
    case "codex": return { workspaceWrite: "sandboxed" };
    case "claude":
    case "agy": return { workspaceWrite: "unsandboxed" };
    default: return { workspaceWrite: false };
  }
}
