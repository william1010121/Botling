// The files a worker changed, from its steps. The renderer's worker panel (`renderer/worker-panel.ts`, which re-exports it) lists
// them and the main process's worker-file reader (`main/worker-file.ts`) refuses any file not in the list, so main never imports
// renderer code.
import type { StepView } from "./index";

const FILE_EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** The files a worker edited or wrote (its Edit/Write steps' paths; a Codex file change lists one per line), once each. */
export function filesChanged(steps: StepView[]): string[] {
  const seen = new Set<string>();
  for (const step of steps) {
    if (step.kind !== "tool" || step.failed || !step.tool || !FILE_EDIT_TOOLS.has(step.tool) || !step.detail) continue;
    for (const line of step.detail.split("\n")) if (line.trim()) seen.add(line.trim());
  }
  return [...seen];
}
