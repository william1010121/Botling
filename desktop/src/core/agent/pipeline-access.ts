import type { Engine } from "../heads";
import { ENGINE_CAPABILITIES, type WorkspaceWrite } from "./capabilities";

/** Pipeline approval grants the selected engine's write mode for this step (read from `ENGINE_CAPABILITIES`). */
export function pipelineCapabilities(engine: Engine): { workspaceWrite: WorkspaceWrite } {
  return { workspaceWrite: ENGINE_CAPABILITIES[engine].workspaceWrite };
}
