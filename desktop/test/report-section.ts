// A representative contribution for host prompt tests and their render matrix.
import { fillSection, shellQuote, withPluginSlots, type ReportTool, type SlotEntry } from "../src/core/prompts";

export const REPORT_SLOT = {
  "id": "botling.report.page",
  "slot": "reply.output",
  "roles": ["main", "manager", "bot"],
  "command": "botling.report.render",
  "skill": "botling.report:report",
  "line": "A report page is built from a ReportSpec v2 JSON, not written as HTML by hand: before writing one, load the report skill (botling.report); it reads {{docs}} for the format and runs {{command}} spec.json {{artifacts:<english-name>.html}} (--slides for a 16:9 deck), then fixes what the command reports."
} as const;
const entry = (tool?: ReportTool): SlotEntry & { plugin: string } => ({ plugin: "botling.report", id: REPORT_SLOT.id, slot: REPORT_SLOT.slot, line: REPORT_SLOT.line, roles: REPORT_SLOT.roles, ...(tool ? { tool } : {}) });
/** The slot lines of a core whose plugins include botling.report, the command resolved to `tool` (none: not resolved, so no line). */
export const reportSlots = (tool: ReportTool | null) => withPluginSlots(tool ? [entry(tool)] : []);
/** The list item a bot is told, from the plugin's line. */
export const reportPageLine = (tool: ReportTool, artifacts: string) => `- ${fillSection(REPORT_SLOT.line, tool, artifacts)}`;
export { shellQuote };
