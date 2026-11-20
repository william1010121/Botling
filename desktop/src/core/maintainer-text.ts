// Maintainer's non-head files: the component editor agent file (composed in v2 by prompt-arch) and the plugin
// library's PLUGINS.md index. Maintainer's own head prompt is composed directly in v2 by src/core/prompt-arch/.
import { pluginGuideIndex } from "./plugin-guide-text";
import { composeComponentEditorV2 } from "./prompt-arch";

/**
 * The component editor agent file written to `ccb-core/claude/agents/component-editor.md` (`componentEditorAgent`),
 * composed in v2 (YAML frontmatter + v2 body <= 6,000 chars).
 */
export function componentEditorAgent(model: string = "sonnet"): string {
  return composeComponentEditorV2({ model }).text;
}

/** `PLUGINS.md` in the plugin library: a short index with on-demand reference files in `plugins-guide/`. */
export function pluginGuide(builtIns = "(no built-in plugins this time)"): string {
  return pluginGuideIndex(builtIns);
}
