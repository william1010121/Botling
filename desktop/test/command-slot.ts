// A representative plugin prompt slot whose line names a command the plugin gives the bots (`agentCommands`), for host prompt
// tests and their render matrix. The plugin is made up: no shipped plugin contributes a command today.
import { fillSection, shellQuote, withPluginSlots, type CommandTool, type SlotEntry } from "../src/core/prompts";

export const COMMAND_PLUGIN = "acme.pages";
export const COMMAND_SLOT = {
  "id": "acme.pages.page",
  "slot": "reply.output",
  "roles": ["main", "manager", "bot"],
  "command": "acme.pages.build",
  "skill": "acme.pages:pages",
  "line": "An Acme page is drawn with the pages skill (acme.pages): it reads {{docs}} for the rules, runs {{command}} page.json {{artifacts:<english-name>.html}}, and fixes its warnings."
} as const;
/** The start of the line as a bot is told it. */
export const COMMAND_MARK = "An Acme page is drawn with the pages skill (acme.pages)";
const entry = (tool?: CommandTool): SlotEntry & { plugin: string } => ({ plugin: COMMAND_PLUGIN, id: COMMAND_SLOT.id, slot: COMMAND_SLOT.slot, line: COMMAND_SLOT.line, roles: COMMAND_SLOT.roles, ...(tool ? { tool } : {}) });
/** The slot lines of a core whose plugins include this one, the command resolved to `tool` (none: not resolved, so no line). */
export const commandSlots = (tool: CommandTool | null) => withPluginSlots(tool ? [entry(tool)] : []);
/** The list item a bot is told, from the plugin's line. */
export const commandSlotLine = (tool: CommandTool, artifacts: string) => `- ${fillSection(COMMAND_SLOT.line, tool, artifacts)}`;
export { shellQuote };
