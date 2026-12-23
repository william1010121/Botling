// The tools every engine's bot answers itself, in the core, for its coordinator and its workers alike: the in-app
// browser tools (browser-tools.ts), the Note tools (note-tools.ts), app_component_usage, app_archive_search,
// app_settings and app_restart_bot (heads only). Each engine hands a call here with who made it (`caller`): a worker gets only the read tools of the Note, and is refused a write even if it named one.
import { isHtmlVisualTool, type HtmlVisualTool } from "../contract/html-render";
import { isBrowserTool, type BrowserToolName } from "../browser-bot";
import { isTabTool, type TabToolName } from "./app-tools/tab-tools";
import { isNoteTool, type NoteToolName, type ToolCaller } from "./note-tools";
import { ARCHIVE_SEARCH_TOOL } from "./app-tools/archive-search";
import { APP_SETTINGS_TOOL } from "./app-tools/app-settings";
import { APP_RESTART_BOT_TOOL } from "./app-tools/restart-bot";
import { TICKET_TOOL } from "../contract/tickets";


export type { ToolCaller } from "./note-tools";
/** A coordinator reads one component's whole usage when it needs it (bot.ts `componentUsage`); workers never get it. */
export const COMPONENT_USAGE_TOOL = "app_component_usage";
export const LIST_MODELS_TOOL = "app_list_models";
export const WORKER_DEFAULT_TOOL = "app_worker_default";
export type BotToolName = TabToolName
  | HtmlVisualTool | typeof LIST_MODELS_TOOL | typeof WORKER_DEFAULT_TOOL | BrowserToolName | NoteToolName | typeof COMPONENT_USAGE_TOOL | typeof ARCHIVE_SEARCH_TOOL
  | typeof APP_SETTINGS_TOOL | typeof APP_RESTART_BOT_TOOL | typeof TICKET_TOOL;
export const isBotTool = (name: string): name is BotToolName =>
  isTabTool(name) || isBrowserTool(name) || isNoteTool(name) ||
  name === COMPONENT_USAGE_TOOL || name === ARCHIVE_SEARCH_TOOL || name === APP_SETTINGS_TOOL || name === APP_RESTART_BOT_TOOL ||
  name === TICKET_TOOL || name === LIST_MODELS_TOOL || name === WORKER_DEFAULT_TOOL || isHtmlVisualTool(name);
/** Runs one bot tool call (bot.ts `botTool`); `caller` defaults to the coordinator. */
export type BotToolRunner = (name: BotToolName, args: Record<string, unknown>, caller?: ToolCaller) => Promise<unknown>;
