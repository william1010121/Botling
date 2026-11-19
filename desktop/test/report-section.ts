// botling.report's slot line as the plugin's manifest gives it (prompt architecture M2: one line of the slot reply.output, the rest in the plugin's skill),
// and the line a bot is told, for the tests that put the plugin in a prompt.
import { readFileSync } from "node:fs";
import { fillSection, shellQuote, withPluginSlots, type ReportTool, type SlotEntry } from "../src/core/prompts";

const manifest = JSON.parse(readFileSync(new URL("../builtin-plugins/botling.report/package.json", import.meta.url), "utf8"));
/** The manifest's promptSlots entry of botling.report. */
export const REPORT_SLOT = manifest.ccb.contributes.promptSlots[0] as { id: string; slot: "reply.output"; line: string; roles: ("main" | "manager" | "bot")[]; command: string; skill: string };
const entry = (tool?: ReportTool): SlotEntry & { plugin: string } => ({ plugin: "botling.report", id: REPORT_SLOT.id, slot: REPORT_SLOT.slot, line: REPORT_SLOT.line, roles: REPORT_SLOT.roles, ...(tool ? { tool } : {}) });
/** The slot lines of a core whose plugins include botling.report, the command resolved to `tool` (none: not resolved, so no line). */
export const reportSlots = (tool: ReportTool | null) => withPluginSlots(tool ? [entry(tool)] : []);
/** The list item a bot is told, from the plugin's line. */
export const reportPageLine = (tool: ReportTool, artifacts: string) => `- ${fillSection(REPORT_SLOT.line, tool, artifacts)}`;
export { shellQuote };
