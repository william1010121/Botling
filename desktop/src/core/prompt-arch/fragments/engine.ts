// What is true because of the engine (the schema's <engine>).
import type { Fragment } from "../types";
import { L } from "./locals";
import { CODEX_MAIN_NO_FILES_LINE, codexLocalReportRule } from "../words";
import { agyWorkerRuntimeEnabled } from "../../agent/agy-capabilities";
import { CODEX_NOTE } from "../../prompts-codex-text";

export const ENGINE_FRAGMENTS: Fragment[] = [
  {
    id: "engine.codex-note",
    section: "engine",
    when: (ctx) => ctx.flags.codex,
    text: () => CODEX_NOTE,
  },
  {
    id: "engine.codex-local-report",
    section: "engine",
    when: (ctx) => ctx.flags.codex,
    text: (ctx) => {
      const { paths } = L(ctx);
      return codexLocalReportRule(paths.artifacts, ctx.flags.reportCommand);
    },
  },
  {
    id: "engine.codex-main-no-files",
    section: "engine",
    when: (ctx) => ctx.flags.main && ctx.flags.codex,
    text: () => CODEX_MAIN_NO_FILES_LINE,
  },
  {
    id: "engine.agy-runtime",
    section: "engine",
    text: (ctx) => {
      const { heads } = L(ctx);
      return agyWorkerRuntimeEnabled() ? (heads ? "Use only the exposed app-managed worker tools for execution. Native subagents are unavailable in coordinator mode; hand work to a peer engine only with the <handoff> protocol above." : "Use only the exposed app-managed worker tools for execution. Native subagents and peer handoff tags are unavailable in coordinator mode.") : "Use the botling MCP tools for files and commands. Native app_handoff workers are unavailable; use the explicit peer handoff protocol below for enabled engines. Native subagents, workflows, global plugins and team/component/plugin commands are unavailable. Do not substitute another engine silently.";
    },
  },
  {
    id: "engine.worker-local-report",
    section: "engine",
    text: (ctx) => {
      const { paths } = L(ctx);
      return codexLocalReportRule(paths.artifacts, ctx.flags.reportCommand);
    },
  },
];
