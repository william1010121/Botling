// The app tools, defined once (provider-layer plan 4.1). A coordinator steers its workers and the app through these
// tools: app_handoff, app_send_message, app_cancel_task, the report tools (app_task_checkpoint, app_reconcile_report),
// routines (app_routines, every engine), monitors and app_archive_search (a grep of the chat archive for the Codex and Antigravity heads; a Claude head Greps it itself).
// A worker gets one tool of its own, app_notify_owner (`workerAppTools`): a note to the bot that
// started it while it keeps working. Coordinators and workers alike get the browser tools and html_preview (a worker's form
// names no html_render); the Note tools (app_note_*) go to every coordinator, their three read tools to workers too.
// Each engine gets them over its own transport: Claude's in-process MCP server (head.ts
// `appMcp`) and the agy bridge (agy-mcp.ts `AgyMcpBridge.tools`) take MCP tools, Codex takes dynamic tools on
// `thread/start` (codex.ts `MANAGED_TOOLS`).
//
// Step 1 only moves the definitions here: every engine keeps its own tool set, wording and parameters, rendered byte
// for byte as before (test/unit/app-tools-registry.test.ts). Codex's tools are fixed when a coordinator thread starts,
// so any change to what `codexDynamicTools` renders changes MANAGED_TOOL_SIGNATURE and restarts every Codex coordinator
// thread: unify the wording in one planned Codex tool update, not piecemeal.

import {
  HTML_DATA_FILES_LIMIT, HTML_FILE_PATH_LIMIT, HTML_INPUT_LIMIT, HTML_RENDER_CHART, HTML_PREVIEW_TOOL, HTML_RENDER_TOOL, HTML_PREVIEW_WIDTH, HTML_COLUMN_WIDEST, HTML_REQUEST_ID,
  HTML_TITLE_LIMIT, HTML_VISUAL_TOOLS, type HtmlVisualTool,
} from "../../contract/html-render";

export type AppToolProvider = "claude" | "agy" | "codex";
export type AppToolName = "app_handoff" | "app_send_message" | "app_cancel_task" | "app_task_checkpoint" | "app_reconcile_report"
  | "app_routines" | "app_monitor_start" | "app_monitor_status" | "app_monitor_cancel"
  | HtmlVisualTool | "app_read" | typeof ARCHIVE_SEARCH_TOOL | "app_list_models" | "app_worker_default" | "app_notify_owner" | "app_wait" | "app_progress" | "app_component_usage"
  | "app_browser_tabs" | "app_browser_open" | "app_browser_requests" | "app_browser_extract"
  | "app_note_outline" | "app_note_read" | "app_note_search"
  | "app_note_edit" | "app_note_insert" | "app_note_delete" | "app_note_move" | "app_note_split" | "app_note_merge" | "app_note_branch"
  | "app_settings" | "app_restart_bot" | "app_tickets";
type JsonSchema = Record<string, unknown>;
/** A tool as an MCP server lists it (Claude's `appMcp`, the agy bridge). */
export interface McpTool { name: string; description: string; inputSchema: JsonSchema }
/** A tool as Codex takes it in `thread/start`'s `dynamicTools`. */
export type CodexDynamicTool = { type: "function"; name: string; description: string; inputSchema: JsonSchema };

export interface AppToolOptions {
  /** The providers this host exposes to app_handoff (all three by default). */
  engines?: readonly string[];
  /**
   * R13 (design P phase 1): this head may start workers on other machines now (worker-core/satellite.ts
   * `satelliteHandoffOn`: a Claude head, the experimental switch on). Adds app_handoff's `host` and app_list_models'
   * `places` sentence. Fixed text: which satellites or folders exist never changes a tool (no prompt or Codex
   * inventory change when one is added, removed or renamed).
   */
  satellites?: boolean;
}

import { EFFORT_LEVELS } from "../../contract/efforts";
import { SettingsChange } from "../../contract/views-settings";
import { APP_READ_PAGE_LIMIT, APP_READ_PATH_LIMIT } from "./read";
import { RESTART_BOTS_LIMIT } from "./restart-bot";
import { ARCHIVE_LINE_CHARS, ARCHIVE_MAX_LINES, ARCHIVE_PATTERN_LENGTH, ARCHIVE_SEARCH_TOOL } from "./archive-search";

const text = { type: "string" };
const run = { type: "integer", minimum: 1 };
/** `data` of html_preview / html_render; `copy` only where a card is attached. */
const dataSchema = (copy: boolean) => ({ type: "array", minItems: 1, maxItems: HTML_DATA_FILES_LIMIT, description: "Local files the page reads by name while it is shown.",
  items: { type: "object", properties: { file: { ...text, description: "Absolute local path." }, name: { ...text, description: "Name in the page; default the file name." },
    ...(copy ? { copy: { type: "boolean", description: "Keep the file as it is when the card is attached, instead of reading the original each time it opens." } } : {}) }, required: ["file"], additionalProperties: false } });

const PARAMS = {
  instructions: () => text,
  requestId: () => ({ ...text, pattern: HTML_REQUEST_ID.source }),
  file: () => ({ ...text, minLength: 1, maxLength: HTML_FILE_PATH_LIMIT, description: "Absolute local .html, .htm or .svg path in your working folder or artifacts." }),
  html: () => ({ ...text, minLength: 1, maxLength: HTML_INPUT_LIMIT }),
  title: () => ({ ...text, minLength: 1, maxLength: HTML_TITLE_LIMIT }),
  data: () => dataSchema(true),
  preview: () => ({ ...text, description: "The preview code html_preview returned in this turn." }),
  height: () => ({ type: "integer", description: "Reserve this many CSS pixels. Clamped to 80–2000. With preview the default is its contentHeight; otherwise use contentHeight from html_preview." }),
  name: () => text,
  path: () => ({ type: "string", minLength: 1, maxLength: APP_READ_PATH_LIMIT, description: "A path relative to this bot's working folder, or an absolute path inside that folder. Use . to list the folder itself." }),
  offset: () => ({ type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "File only. Zero-based Unicode character offset (default 0). Continue from next_offset until it is null." }),
  group: () => ({ type: "string", description: "The job this worker is for, a short name (e.g. \"Compare GPU clouds\"). Give every worker you start for the same job the same group, so the app lists them as one job." }),
  subagent_type: () => text,
  model: () => text,
  // The destination adapter validates the selected effort after the handoff route is known.
  effort: () => ({ type: "string", enum: [...EFFORT_LEVELS] }),
  engine: ({ engines = ["claude", "codex", "agy"] }) => ({ type: "string", enum: [...engines] }),
  artifact: () => ({ type: "boolean", description: "Optional, only with model haiku (refused otherwise): give this worker the Artifact tool. Where workers have no Artifact tool, none has it unless you set this; set it only for a haiku worker whose job is to publish a page the user asked for, and say so in its instructions." }),
  role: () => ({ type: "string", enum: ["component-editor"], description: "Only for the plugin-library Maintainer: launch its existing Claude ccb-core component editor on its configured model. No new folders, tools, authorization or settings. Omit for ordinary work." }),
  isolated_git: () => ({
    type: "object",
    description: "Optional explicit authorization for an implementation task only. Enables single-request automatic approval of creation of a NEW isolated bot/ worktree, staging these exact task-owned files and commits on that branch. repo must equal this bot workspace root; baseCommit is an existing full commit SHA. worktree must be a new direct child /private/tmp/botling-2x-* or /Volumes/My-SSD/botling-work/<name>. Unknown/invalid ownership falls back to manual approval. Never use for research-only tasks. Any app_send_message revokes this grant; push/merge/deletion/shared checkout and shell chains always retain normal approval.",
    properties: { implementationAuthorized: { type: "boolean", enum: [true] }, repo: text, worktree: text, branch: text, baseCommit: text, files: { type: "array", items: text, minItems: 1 } },
    required: ["implementationAuthorized", "repo", "worktree", "branch", "baseCommit", "files"],
    additionalProperties: false,
  }),
  // R13: every sentence is a guard (CS-20): where it runs, what it cannot see, where the chat and report stay, no
  // further handoff, only listed places. Only rendered with `satellites` (CS-18).
  host: (options) => ({ type: "string", maxLength: 200, description: hostDescription(options.provider ?? "claude") }),
  task_id: () => text,
  message: () => text,
  run: () => run,
  outcome: () => ({ type: "string", enum: ["complete", "waiting_user", "waiting_dependency", "blocked"] }),
  evidence: () => text,
  dependency_task_id: () => text,
  action: () => ({ type: "string", enum: ["acknowledge", "retry"] }),
  operation: () => ({ type: "string", enum: ["list", "create", "pause", "resume", "cancel"] }),
  kind: () => ({ type: "string", enum: ["once", "recurring", "watch", "wait"] }),
  task: () => text,
  request_id: () => text,
  at: () => text,
  cron: () => text,
  timezone: () => text,
  id: () => text,
  command: () => text,
  until: () => text,
  worker: () => text,
  handover: () => text,
  monitor_id: () => text,
  label: () => ({ type: "string", description: "A short name the user sees, e.g. \"job 1234 training\"." }),
  every_minutes: () => ({ type: "integer", minimum: 1, maximum: 60, description: "Check at each multiple of this many minutes within the hour (default 5)." }),
  max_minutes: () => ({ type: "integer", minimum: 1, maximum: 20160, description: "The deadline, from now (default 1440)." }),
  files: () => ({ type: "array", items: text, maxItems: 20, description: "Full paths of files the note is about (a plan, a progress file, a result)." }),
  // The in-app browser tools (browser-bot.ts, core/browser-tools.ts).
  tab_id: () => ({ type: "string", description: "A tab of your browser pane, from app_browser_tabs (e.g. t3). Default: the tab the user has selected." }),
  url: () => ({ type: "string", description: "An http(s) address." }),
  url_contains: () => ({ type: "string", description: "Only requests whose URL contains this text (case does not matter)." }),
  resource_type: () => ({ type: "string", description: "Only this DevTools resource type: document, xhr (Fetch/XHR), script, stylesheet, image, font, media, websocket, other." }),
  method: () => ({ type: "string", description: "Only this HTTP method (GET, POST, …)." }),
  limit: () => ({ type: "integer", minimum: 1, maximum: 200, description: "The newest this many matching requests (default 50)." }),
  include_bodies: () => ({ type: "boolean", description: "Include response bodies (text; base64 for binary). Default false." }),
  unmasked_headers: () => ({ type: "boolean", description: "Show Cookie, Set-Cookie and Authorization values instead of <masked>. Only when the user asked for them." }),
  what: () => ({ type: "string", enum: ["tables", "text", "links", "selector", "script"], description: "tables: every <table> as headers + rows (default); text: the page's visible text; links: every link; selector: the elements matching selector; script: your own read-only script." }),
  selector: () => ({ type: "string", description: "A CSS selector (what: selector)." }),
  script: () => ({ type: "string", description: "what: script. The body of an async function run in the page (an isolated world, sees the DOM): return JSON-able data, e.g. return [...document.querySelectorAll('.price')].map(e => e.textContent). Read-only: clicking, submitting, typing, navigation and network calls are refused." }),
  save_as: () => ({ type: "string", enum: ["json", "csv", "txt"], description: "Save the full result to a file (csv: rows or the first table) and get its path; give the user that path as a link in your reply. Large results are saved anyway." }),
  // The Note tools (note-tools.ts): a bot's Note by cell id.
  bot: () => ({ type: "string", description: "Whose Note: a bot of this project, by name or id. Default: your own." }),
  ids: () => ({ type: "array", items: text, maxItems: 200, description: "Cell or branch ids (from app_note_outline)." }),
  route: () => ({ type: "string", description: "A route id (from app_note_outline)." }),
  query: () => ({ type: "string", description: "The text to find (case does not matter)." }),
  rev: () => ({ type: "integer", minimum: 1, description: "The rev you read; a different one means someone changed it since." }),
  text: () => ({ type: "string", description: "Markdown. <!-- cell --> lines or a <show> card in it cut it into several cells." }),
  old_text: () => ({ type: "string", description: "Text that is in the cell exactly once." }),
  new_text: () => ({ type: "string", description: "What replaces old_text." }),
  after: () => ({ type: "string", description: "A cell or branch id: right after it." }),
  before: () => ({ type: "string", description: "A cell or branch id: right before it." }),
  line: () => ({ type: "integer", minimum: 2, description: "The cell's line (1-based) where the new cell starts." }),
  next_rev: () => ({ type: "integer", minimum: 1, description: "Optional: the next cell's rev you read." }),
  names: () => ({ type: "array", items: text, maxItems: 20, description: "op create: the routes' names, in order (default \"路線 1\", \"路線 2\")." }),
  branch: () => ({ type: "string", description: "A branch id (from app_note_outline)." }),
  keep: () => ({ type: "string", description: "op dissolve: the route id whose cells stay where the branch was." }),
  op: () => text,
  clear: () => ({ type: "boolean" }),
  // app_settings' own (appSettingsForm).
  change: () => ({ type: "object" }),
  // app_tickets' own (ticketsForm, whose `schemas` give each one's words).
  ops: () => ({ type: "array" }),
  full: () => ({ type: "boolean" }),
  matter: () => text,
  source: () => text,
  card: () => text,
  state: () => text,
  // app_restart_bot's own (restartBotForm).
  bots: () => ({ type: "array", items: text, minItems: 1, maxItems: RESTART_BOTS_LIMIT, description: "Bot names or ids." }),
  // app_archive_search's own (its form's `schemas` give each one's words).
  pattern: () => text,
  regex: () => ({ type: "boolean" }),
} satisfies Record<string, (options: AppToolOptions & { provider?: AppToolProvider }) => JsonSchema>;
type ParamName = keyof typeof PARAMS;

/** One provider's form of a tool: its description, its parameters in order, and the required ones (absent: no `required` key). */
interface ToolForm {
  description: string; params: readonly ParamName[]; required?: readonly ParamName[];
  /** R13: appended to the description only with `AppToolOptions.satellites`. */
  satellites?: string;
  /** Parameters whose schema differs for this tool from the shared one (app_notify_owner's `kind`). */
  schemas?: Partial<Record<ParamName, JsonSchema>>;
}
interface AppToolDef { name: AppToolName; forms: Partial<Record<AppToolProvider, ToolForm>> }

/** The routines detail only Claude's description of app_routines has (the other engines' prompts keep it: prompt-arch/words.ts `routinesRule`). */
const ROUTINES_DETAIL = "Older jobs live in .bot/routines.cron (a child chat's: .bot/sub-bots/<id>/routines.cron), lines \"m h dom mon dow Name: prompt or @file\"; this tool manages them too. A script you start wakes you by appending \"@once Alert: what happened\" there; a watch line is \"*/10 * * * * Name: !command\". More: app-actions skill (botling.note).";

/** How a card lays out, wherever it is drawn (Chat or a ticket report): every sentence after the one about the frame's width. */
const htmlCardLayout = [
  "Leave html/body and the outer element transparent with no outer card, border, banner title, or side padding.",
  "Do not cap the width or center the outer element.",
  "Use fluid widths and fixed pixel plot heights. Let content set the page height. Avoid vh and height:100%. Avoid scaling a fixed viewBox to width. Keep labels readable at 13–16px.",
  "Use theme vars " +
    "--fg, --fg-2, --fg-3, --surface, --border, --grid, --axis, --popover, --c1…--c8, --pos, --neg, --warn, --r, --font, --mono.",
].join(" ");
const htmlLayout = `The chat frame is as wide as the reply's text column (about 360px on phones, up to about ${HTML_COLUMN_WIDEST}px on the board); ` +
  `html_preview previews at ${HTML_PREVIEW_WIDTH}px. ${htmlCardLayout}`;
/** The same layout for a worker, which draws no chat card: its cards sit in a text column such as a ticket report's. */
const htmlWorkerLayout = `A card is as wide as the text column it is placed in; html_preview previews at ${HTML_PREVIEW_WIDTH}px. ${htmlCardLayout}`;
const htmlFiles = "Supply exactly one of html (inline) or file (absolute local path). Relative CSS, JS and images under the file’s folder are embedded offline. " +
  "Do not print file contents into the page: data names local files of any size, and its script reads them with await botling.text(name), botling.json(name) or botling.blob(name). ";
const htmlPageLimit = "The page itself may be 2 MiB, data files aside; inline html 48 KiB. ";
const htmlSource = htmlFiles +
  "The card reads the original file each time it opens and so shows it as it is then; a data entry with copy: true keeps it as it is instead, the copy taken when the card is attached. " +
  "A page saved in artifacts is a template: pass the same file with other data, keeping each name. " + htmlPageLimit;
/**
 * html_preview per engine: one shared text plus how that engine gets the PNG (CS-18: each sentence only where it holds).
 * agy: ACP offloads the MCP image to a file (capabilities.ts `toolResultImages: false`). Codex: in exec code mode the
 * call returns one string, the content items joined by a newline (codex-head.ts `browser` reply: inputText, inputImage).
 */
const htmlPreviewImage: Record<AppToolProvider, string> = {
  claude: "",
  codex: "Inside exec code mode, await tools.html_preview(...) returns one string: the result JSON, a newline, then the PNG as a data URL; " +
    "split it at the first newline, text() the first part and image() the second, and never print the whole string. ",
  agy: "If the result names an offloaded PNG file URI, open its absolute path with native read_file. ",
};
const htmlPreviewForm = (engine: AppToolProvider): ToolForm => ({
  description: "Preview offline HTML or SVG before html_render. Inspect the PNG and fix warnings. Captures every tab once at 728px (up to 12 states) and checks each at 360px. " +
    `The preview width is fixed at ${HTML_PREVIEW_WIDTH}px; there is no width argument. ` +
    "Returns the tallest 728px contentHeight, each state's height, console diagnostics and, when the page has no errors, " +
    "a short `preview` code: give it to html_render to attach exactly this document without sending it again. " +
    htmlPreviewImage[engine] + htmlSource + htmlLayout,
  params: ["html", "file", "data"],
});
/**
 * html_preview as an app-managed worker has it (user decision 2026-12-15: ticket workers draw and check report cards as the
 * chat does). Workers have no html_render, so nothing here names it (CS-18); the measurements and image are the coordinator's.
 */
const htmlPreviewWorkerForm = (engine: AppToolProvider): ToolForm => ({
  description: "Preview offline HTML or SVG as the app draws it, such as a card file you are writing. Inspect the PNG and fix warnings. " +
    "Captures every tab once at 728px (up to 12 states) and checks each at 360px. " +
    `The preview width is fixed at ${HTML_PREVIEW_WIDTH}px; there is no width argument. ` +
    "Returns the tallest 728px contentHeight, each state's height and console diagnostics. " +
    htmlPreviewImage[engine] + htmlFiles + "Data files work only in this preview. " + htmlPageLimit + htmlWorkerLayout,
  params: ["html", "file", "data"], schemas: { data: dataSchema(false) },
});
const htmlRenderForm: ToolForm = {
  description: 'Attach an offline snapshot of HTML or SVG to the current reply. Call html_preview first and inspect the result, then pass ' +
    'the `preview` code it returned: that attaches exactly the previewed document, so you do not write it again. ' +
    'Supply exactly one of preview, html (inline) or file (absolute local path). Use html or file when you have no code from this turn; ' +
    'relative CSS, JS and images under the file’s folder are embedded offline, and data (as in html_preview; a code already holds its data) ' +
    'gives it files to read by name; copy: true takes the copy now. The same saved page takes other data without being rewritten. ' +
    'Place it with a standalone <render id="ID"/> line. Unreferenced charts appear above the reply. ' +
    'Reuse requestId only to retry the same attachment.' + HTML_RENDER_CHART,
  params: ["requestId", "preview", "html", "file", "data", "title", "height"], required: ["requestId", "title"],
};

/** R13: app_handoff's `host` (shown only with `AppToolOptions.satellites`), the part every form shares. */
export const HOST_DESCRIPTION = "Optional: start this worker on another machine instead of here. " +
  "Give exactly one place app_list_models lists under places now, as \"<machine>/<folder>\"; any other value is refused and nothing starts. " +
  "The worker runs in that folder on that machine and cannot see this machine's files. " +
  "This chat stays here: its report comes back to you here, like a local worker's. " +
  "It cannot start workers of its own.";
/** Review R13 (CS-18): each form names only its own parameters a host refuses (R12 NOT_WITH_HOST). */
const HOST_NOT_WITH: Record<AppToolProvider, string> = {
  claude: " Not with subagent_type or artifact.", codex: " Not with isolated_git or role.", agy: "",
};
/** R13: app_handoff's `host` description in one provider's form. */
export const hostDescription = (provider: AppToolProvider): string =>
  `${HOST_DESCRIPTION}${HOST_NOT_WITH[provider]} Omit host to run the worker here.`;
/** R13: the sentence app_list_models' description gains with `AppToolOptions.satellites`. */
export const PLACES_DESCRIPTION = "Its result also lists places: the folders on other machines app_handoff's host may name now " +
  "(place, the folder's path there, and the engines it runs); only those are accepted.";

const listModelsForm: ToolForm = {
  description: "Query the selected engine's current runtime model catalog for this account, and workerDefault: the model and effort a worker on that engine runs with when app_handoff names that engine but no model or effort (the user's setting). The user's default worker is what app_handoff runs when it omits engine, model and effort; name a model only when the user asked for one in this chat or in instructions the user saved, then choose by display name and pass its exact id as model with that engine to app_handoff. Prefer an advertised variant ID when the name includes an effort. A null efforts field means the runtime did not report separate effort levels. No generation or settings change.",
  params: ["engine"], required: ["engine"], satellites: PLACES_DESCRIPTION,
};
const workerDefaultForm: ToolForm = {
  description: "Set or clear this project's default worker route (engine, optional model and effort) in this bot's own settings. " +
    "Takes effect immediately for subsequent app_handoff calls that omit engine, model or effort, overriding the app's global default for this project only. " +
    "Pass clear: true (alone) to remove the project override and fall back to the app's global default. " +
    "Coordinator only; never modifies global settings, other bots, or permission modes.",
  params: ["engine", "model", "effort", "clear"],
  schemas: {
    model: { type: "string", maxLength: 200, description: "Optional worker model id on that engine; omit to inherit that engine's worker/head default." },
    effort: { type: "string", enum: [...EFFORT_LEVELS], description: "Optional reasoning effort (codex and agy do not accept max); omit to inherit." },
    clear: { type: "boolean", description: "Set true (alone) to clear this project's override and fall back to the app's global default." },
  },
};

/**
 * app_handoff's defaults rule, the same in every form (user decision 2026-12-15: the user's default worker is used unless
 * the user asked for another). It replaces each form's own wording ("engine selects …" / "engine overrides it" / "Omit
 * engine to use the configured worker provider"; the engine enum lists the engines, CS-18) and drops "unless the task clearly
 * needs something else" (CS-20).
 */
export const HANDOFF_DEFAULTS = "Omit engine, model and effort to use the user's worker defaults for this bot; " +
  "set any of them only when the user asked for it in this chat or in instructions the user saved. ";
/** What the handoff receipt says (core/worker-core `choiceReceipt`), the same in every form. */
export const HANDOFF_RECEIPT = "The receipt names the model and effort used; usesDefault false means the worker left the user's defaults " +
  "(engine, model or effort), and default and defaultNote name the default it left. ";
/**
 * app_archive_search (archive-search.ts): a plain grep of the calling head's own chat archive, for the heads with no Grep of
 * their own (Codex, Antigravity; user decision 2026-12-18). A Claude head Greps its archive folder itself. No path parameter.
 */
const archiveSearchForm: ToolForm = {
  description: "Grep your chat archive: every message of this chat, one Markdown file a month, each message starting \"[date time] Who:\". " +
    "pattern is literal text by default, case-insensitive; regex: true reads it as a JavaScript regular expression. " +
    `Returns the matching lines as "YYYY-MM.md:LINE: text", newest month first and top-down within a month, at most ${ARCHIVE_MAX_LINES} lines ` +
    `of up to ${ARCHIVE_LINE_CHARS} characters; a last line says when more matched. The message you are answering now is left out.`,
  params: ["pattern", "regex"], required: ["pattern"],
  schemas: {
    pattern: { type: "string", minLength: 1, maxLength: ARCHIVE_PATTERN_LENGTH, description: "The text to find, or a regular expression with regex: true." },
    regex: { type: "boolean", description: "Read pattern as a regular expression (default false)." },
  },
};

/**
 * app_settings (app-settings.ts, user decision 2026-12-20): the developer project's head reads and changes the user's app
 * settings while developer mode is on. Not in PROVIDER_TOOLS: the bot lists it with its tab tools only while that holds
 * (bot-options.ts), so no standard inventory (Codex's MANAGED_TOOL_SIGNATURE) changes. One form for every engine.
 */
export const SETTINGS_KEYS: readonly SettingsChange["key"][] = SettingsChange.options.map((option) => option.shape.key.value);
const appSettingsForm: ToolForm = {
  description: "Read or change the user's real Botling app settings, the ones on the Settings page (permission switches included). " +
    "action read returns the current settings view. action change applies one change in the Settings page's own shape, " +
    "{key, value} (value null puts a setting that allows it back to its default), saves it and shows it live, as the Settings page does; " +
    "it returns the new view. An invalid change is refused with the reason and nothing changes. " +
    "Only for the developer project's bot while Developer mode is on.",
  params: ["action", "change"], required: ["action"],
  schemas: {
    action: { type: "string", enum: ["read", "change"] },
    change: {
      type: "object", description: "action change: one Settings page change, {key, value}.",
      properties: {
        key: { type: "string", enum: [...SETTINGS_KEYS] },
        // A typed string (review aca697d1, CS-24): an untyped schema is coerced or refused by some engines' schema paths.
        value: { type: "string", description: "The value as JSON text, shaped as that key takes it, e.g. \"light\", true, 600, null, " +
          "{\"model\":\"claude/opus\",\"window\":600}. A plain string may also be given bare (light)." },
      },
      required: ["key", "value"], additionalProperties: false,
    },
  },
};

/** app_restart_bot (restart-bot.ts, user decision 2026-12-22): listed with app_settings, under its gate. One form for every engine. */
const restartBotForm: ToolForm = {
  description: "Restart bots, only when the user asks. It schedules the left column's \"Restart bot\": same chat, work in progress " +
    "(your own reply too) is never cut off, and nothing has restarted yet when it returns. Status per bot: waiting-for-work " +
    "(after its current work, before its next message), next-message (before its next message), not-running (starts fresh next time), " +
    "refused (see reason).",
  params: ["bots"], required: ["bots"],
};

/**
 * app_tickets (core/bot/tickets.ts and running.ts, user decisions 2026-12-24): what is running, and the project's
 * tickets, which the bot reorganises freely. The safety of the latter is the tool's (one record per call, undone as a
 * whole; nothing lost), not limits on what it may do.
 */
function ticketsForm(): ToolForm {
  const string = { type: "string" }, strings = { type: "array", items: string };
  return {
    description: "Ticket mode: what is running, and the project's tickets (also the research tickets tab). The app shows both " +
      "in a narrow pane beside the chat and keeps what is running up to date with no turn of yours. " +
      "run {name, matter}: register a long run as you start it (matter: a few words for the user's request, the same as its workers' " +
      "app_handoff group). Returns id; with id, change it or end it (state). Progress is read from source (where the job writes: " +
      "a file path or ssh:<host>:<path>, a fresh log) or script (`python3|node|bash .bot/card-scripts/<file>` with plain arguments; " +
      "the user allows it once, then the app runs it about every 30 s while the pane shows, else every 10 min); either prints a line " +
      "starting DONE or FAILED when the job is over, and a script that exits non-zero shows as unreadable unless it printed that line. A stall is judged by what is printed " +
      "and what the card's data files hold, so data holding only a new clock time counts as progress. With neither you end the run. " +
      "Its card is a live html_render id under it: draw it for about 260 px from data files (data, without copy) that the job or " +
      "script rewrites, and call botling.onchange(draw) in the page. A script may print the data instead: each output is saved (JSON " +
      "as is, text as a JSON string) to the `output` file returned with the id, so register first, attach the card with that file as " +
      "data, then run {id, card}. " +
      "pin {id: \"T-01\", card}: keeps a card on a ticket (\"\" takes it off). A ticket with two or more steps (merged parts) gets " +
      "an evolution chart: draw it with html_render and pin it, showing which step each one branched from, which paths were " +
      "dropped and which is current; redraw and pin it again when the conclusion changes or tickets are merged. Layout and " +
      "style are yours. It shows under the conclusion, about 260 px wide or wider. Each node is a <button> calling " +
      "botling.openStep(\"T-04\") (a merged part's id, or the ticket's own), which opens that step's report. Chart only numbers " +
      "you have. In a list or change result, needChart names the tickets still without theirs. " +
      "next {matter, text}: what the user wants done after that matter's workers and runs; the app wakes you once they have ended, or " +
      "one failed or stalled (\"\" takes it back). " +
      "list: every ticket with the replies on it, and recent replies on none. " +
      "change: apply ops in one call, all or nothing, as many as you like: create {ref?, title, parent?, state?, conclusion?}; " +
      "set {id, title?, state?, conclusion?, parent? (\"\" for none), open? (questions still unanswered, one line each)}; " +
      "renumber {map: {\"T-05\": \"T-01\", …}}; merge {from: [ids], into: an id, a ref or \"new\", title?, conclusion?, state?} " +
      "(the merged tickets leave the list and are kept inside, their old numbers still lead there); " +
      "move {messages: [reply ids], to: id or ref} (split: create, then move); remove {id}. state is open, waiting (on the user) or done. " +
      "undo: takes back the last change as a whole. " +
      "export: write the tickets' chat to their data/chat.md; with full, only when the user asked for a full report, " +
      "also keep the first ticket's current report and show the full one under way in the research tickets tab.",
    params: ["action", "ops", "ids", "full", "id", "name", "matter", "source", "script", "card", "state", "text"], required: ["action"],
    schemas: {
      action: { type: "string", enum: ["list", "change", "undo", "export", "run", "pin", "next"] },
      ops: { type: "array", items: { type: "object", required: ["op"], properties: {
        op: { type: "string", enum: ["create", "set", "renumber", "merge", "move", "remove"] },
        id: string, ref: string, title: string, parent: string, state: { type: "string", enum: ["open", "waiting", "done"] }, conclusion: string,
        open: strings, map: { type: "object", additionalProperties: string }, from: strings, into: string, messages: strings, to: string,
      } } },
      ids: { type: "array", items: string, description: "export: the ticket ids." },
      full: { type: "boolean", description: "export: a full report the user asked for is about to be written." },
      id: { type: "string", description: "run: the run to change or end. pin: the ticket." },
      name: { type: "string", description: "run: what is running, a few words." },
      matter: { type: "string", description: "run, next: the matter's short name." },
      source: { type: "string", description: "run: a file path or ssh:<host>:<path>." },
      script: { type: "string", description: "run: a command for a script under .bot/card-scripts/, instead of source." },
      card: { type: "string", description: "run, pin: an html_render id to show (\"\" takes it off)." },
      state: { type: "string", enum: ["done", "failed"], description: "run with id: how it ended." },
      text: { type: "string", description: "next: what to do after, one line." },
    },
  };
}

/**
 * app_send_message's words on a worker's progress bar, for every coordinator (app_progress is the worker's own tool).
 * A Codex thread stamped before them still resumes (codex-head.ts).
 */
export const SEND_PROGRESS_NOTE = " To let the user see a worker's progress, ask that worker to register it with its app_progress tool: the app then draws the bar on its row in the waiting pane, with no card, component or script.";

const APP_TOOLS: readonly AppToolDef[] = [
  { name: ARCHIVE_SEARCH_TOOL, forms: { codex: archiveSearchForm, agy: archiveSearchForm } },
  { name: "app_read", forms: { codex: {
    description: "Read a UTF-8 text file or list one level of a directory in this bot's working folder. Use this to inspect the workspace directly. Files up to 1 MiB return at most 4096 Unicode characters per call. Directory entries are capped at 100 and may be truncated. Paths must stay in this folder after resolving symlinks. Secret-like names are blocked.",
    params: ["path", "offset", "limit"], required: ["path"],
    schemas: { limit: { type: "integer", minimum: 1, maximum: APP_READ_PAGE_LIMIT, description: "File only. Maximum Unicode characters to return (default 4096)." } },
  } } },
  { name: "app_handoff", forms: {
    claude: { description: "Start an app-managed worker in its own session in this bot's folder and reports back to you. Use it wherever you would use the Agent tool (which is off here): give a short name and complete, self-contained instructions. " + HANDOFF_DEFAULTS + "Use a model and effort offered by the selected engine. " + HANDOFF_RECEIPT + "For Claude, subagent_type picks a .claude/agents definition. Returns task_id and run at once; the worker's report arrives later as an app message (<app_task_result>). Finish your turn instead of waiting or polling.",
      params: ["name", "instructions", "group", "engine", "subagent_type", "model", "effort", "artifact", "host"], required: ["instructions"] },
    agy: { description: "Assign an authorized task to an app-managed worker; engine identity cannot change on resume. " + HANDOFF_DEFAULTS + "Use a model and effort of the selected engine. " + HANDOFF_RECEIPT + "Returns task_id immediately. A correlated app_task_result arrives later. Does not grant tool permissions.",
      params: ["instructions", "name", "group", "engine", "model", "effort", "host"], required: ["instructions"] },
    codex: { description: "Assign one independently accepted deliverable to an app-managed worker. Returns acceptance and task_id immediately, not a completed result. Continue other independent, authorized handoffs and required report decisions in the current dispatch phase, then finish the turn without waiting. The app delivers correlated app_task_result reports in later turns. A new handoff does not resolve the active report. " + HANDOFF_DEFAULTS + HANDOFF_RECEIPT + "Model and effort belong to the selected provider. Codex accepts model slugs and short names.",
      params: ["instructions", "name", "group", "engine", "role", "isolated_git", "effort", "model", "host"], required: ["instructions"] },
  } },
  { name: "app_send_message", forms: {
    claude: { description: "Send words to one of your workers by task_id: joined into its run while it works, or the start of its next run (same session, same task) once it has reported. Its next report comes as an app message." + SEND_PROGRESS_NOTE,
      params: ["task_id", "message", "run"], required: ["task_id", "message"] },
    agy: { description: "Send words to an existing worker task by task_id and run: a busy worker reads them at its next tool call (if its run ends first, at the start of its next run); an idle worker starts its next run. Does not authorize a new deliverable." + SEND_PROGRESS_NOTE,
      params: ["task_id", "run", "message"], required: ["task_id", "run", "message"] },
    codex: { description: "Send a follow-up within the same worker task/session; never append a new independent deliverable. Busy workers receive steering; idle workers start a new turn. Returns acceptance, not the completed result. Continue other eligible dispatches and required report decisions before ending the dispatch phase. Only continuation of the active report task_id resolves that report." + SEND_PROGRESS_NOTE,
      params: ["task_id", "message"], required: ["task_id", "message"] },
  } },
  { name: "app_cancel_task", forms: {
    claude: { description: "Stop one of your workers by task_id. Its work so far stays; no report is made.",
      params: ["task_id", "run"], required: ["task_id"] },
    agy: { description: "Stop one app-managed worker and its active tools.",
      params: ["task_id", "run"], required: ["task_id", "run"] },
  } },
  { name: "app_task_checkpoint", forms: {
    agy: { description: "Resolve this task/run report with concrete acceptance evidence or a specific blocker. Does not grant authorization.",
      params: ["task_id", "run", "outcome", "evidence", "dependency_task_id"], required: ["task_id", "run", "outcome", "evidence"] },
    codex: { description: "Resolve the active app_task_result against the authorized user objective. Worker completed means only its execution turn ended. Record concrete acceptance evidence, an exact user input/permission needed, a real blocker, or an actively running dependency. Continue the same authorized task with app_send_message when needed. A new handoff or a message to another task does not resolve this report; after dispatching a separate downstream worker, explicitly record waiting_dependency with its task_id. A bare waiting status is not completion. This checkpoint grants no new authorization.",
      params: ["task_id", "outcome", "evidence", "dependency_task_id"], required: ["task_id", "outcome", "evidence"] },
  } },
  { name: "app_reconcile_report", forms: {
    agy: { description: "Needs no user approval card. Acknowledge an uncertain report as received, or retry only its delivery. Never replays the worker task.",
      params: ["task_id", "run", "action"], required: ["task_id", "run", "action"] },
  } },
  { name: HTML_PREVIEW_TOOL, forms: { claude: htmlPreviewForm("claude"), codex: htmlPreviewForm("codex"), agy: htmlPreviewForm("agy") } },
  { name: HTML_RENDER_TOOL, forms: { claude: htmlRenderForm, codex: htmlRenderForm, agy: htmlRenderForm } },
  { name: "app_list_models", forms: { claude: listModelsForm, codex: listModelsForm, agy: listModelsForm } },
  { name: "app_worker_default", forms: { claude: workerDefaultForm, codex: workerDefaultForm, agy: workerDefaultForm } },
  { name: "app_routines", forms: routinesForms() },
  { name: "app_monitor_start", forms: {
    codex: { description: "Coordinator only; workers must return command intent in their task report. Start one already authorized command in this bot workspace after an explicit Allow once card, including in auto mode. Supply command as shell text. This is a completion monitor, not a polling/line-event monitor. Returns monitor_id and awaitingApproval immediately; finish the turn without polling. The app queues app_monitor_result on success or nonzero failure with monitor_id, owner_session_id, exit_code and bounded output. No network or permission escalation. Never use to expand scope, bypass a denial or rerun interrupted work. Stop/cancel suppresses callbacks. Commands are not replayed on restart; unconfirmed executions become interrupted. Callback dispatch interrupted before acknowledgement is uncertain and never automatically duplicated; inspect status/owner thread.",
      params: ["command"], required: ["command"] },
  } },
  { name: "app_monitor_status", forms: {
    codex: { description: "Get one monitor by monitor_id, or list this owner session’s monitors when omitted. Includes execution result and wake delivery state; no external PID adoption.",
      params: ["monitor_id"] },
  } },
  { name: "app_monitor_cancel", forms: {
    codex: { description: "Cancel one owned monitor and suppress any queued completion wake. Cancellation is best effort; side effects cannot be undone. A finished command keeps its actual exit status.",
      params: ["monitor_id"], required: ["monitor_id"] },
  } },
  { name: "app_notify_owner", forms: notifyForms() },
  { name: "app_wait", forms: waitForms() },
  { name: "app_progress", forms: progressForms() },
  { name: "app_component_usage", forms: componentUsageForms() },
  { name: "app_tickets", forms: { claude: ticketsForm(), agy: ticketsForm(), codex: ticketsForm() } },
  ...browserTools(),
  ...noteTools(),
  { name: "app_settings", forms: { claude: appSettingsForm, agy: appSettingsForm, codex: appSettingsForm } },
  { name: "app_restart_bot", forms: { claude: restartBotForm, agy: restartBotForm, codex: restartBotForm } },
];

/**
 * The Note tools (note-sqlite design, phase 1; note-tools.ts, note-db.ts): a bot's Note (the Note tab, note.md, kept in
 * note.db) read and changed by cell id, each change one transaction checked by rev. Every engine the same words, all at
 * once (a Codex tool list change restarts its coordinator threads). A bot reads its own and its project's bots' Notes
 * and changes only its own; a worker gets the three read tools.
 */
function noteTools(): AppToolDef[] {
  const same = (form: ToolForm): Partial<Record<AppToolProvider, ToolForm>> => ({ claude: form, agy: form, codex: form });
  const id = (what: string) => ({ type: "string", description: what });
  const at = { type: "string", enum: ["start", "end"], description: "With route (or with none of after / before / route: the Note itself): its start or its end (default end)." };
  return [
    { name: "app_note_outline", forms: same({
      description: "The outline of a bot's Note (the user's Note tab, note.md) by id: each cell's id, kind (text, card, image), rev and first line, and each branch with its routes (ids, names) and the cells in them, nested. Start here, then read cells with app_note_read. Ids never change; note.md shows them as <!-- cell: <id> --> lines.",
      params: ["bot"] }) },
    { name: "app_note_read", forms: same({
      description: "Read cells of a bot's Note with their ids, revs, paths (the branch › route they are in) and text: ids (cells or branches), or route (a route id, or \"Branch › Route\" by name) for all in it, or neither for the whole Note in order. A deleted id reads as deleted, with its last text and the note rev it went at. Give the rev back when you change a cell.",
      params: ["bot", "ids", "route"], schemas: { route: { type: "string", description: "A route id, or \"Branch › Route\" by name (nested: \"Outer › Route › Inner › Route\")." } } }) },
    { name: "app_note_search", forms: same({
      description: "Find text in a bot's Note: the cells (id, rev, path, line number, the line), branch and route names that contain query. bot \"all\": every Note of this project.",
      params: ["query", "bot", "limit"], required: ["query"],
      schemas: { bot: { type: "string", description: "Whose Note: a bot of this project by name or id, or \"all\" for every Note of this project. Default: your own." }, limit: { type: "integer", minimum: 1, maximum: 200, description: "At most this many matches (default 20)." } } }) },
    { name: "app_note_edit", forms: same({
      description: "Change one cell of your own Note: text (the whole new cell) with rev, or old_text and new_text (old_text in the cell exactly once; no rev needed, so changes elsewhere never get in the way). A stale rev, or old_text not found once, is refused with the cell's current text and rev: read it and retry. Text that holds <!-- cell --> lines or a <show> card becomes several cells (the first keeps the id; added lists the others). Change the Note with these tools, not by editing note.md. Other bots' Notes are read-only.",
      params: ["id", "rev", "text", "old_text", "new_text"], required: ["id"], schemas: { id: id("The cell's id.") } }) },
    { name: "app_note_insert", forms: same({
      description: "Add cells to your own Note: text goes after or before a cell or branch, or into a route, or with none of these to the Note itself (at: start or end, default end). Returns the new ids.",
      params: ["text", "after", "before", "route", "at"], required: ["text"], schemas: { at } }) },
    { name: "app_note_delete", forms: same({
      description: "Delete a cell of your own Note (rev optional: refused if it changed since). It stays as a tombstone: reading its id says it was deleted, with its last text. A branch: app_note_branch.",
      params: ["id", "rev"], required: ["id"], schemas: { id: id("The cell's id.") } }) },
    { name: "app_note_move", forms: same({
      description: "Move a cell or a whole branch of your own Note: after or before a cell or branch, into a route (into or out of a branch), or with none of these to the Note's top level (at: start or end). Ids and revs stay.",
      params: ["id", "after", "before", "route", "at"], required: ["id"], schemas: { id: id("The cell's or branch's id."), at } }) },
    { name: "app_note_split", forms: same({
      description: "Split a cell of your own Note in two at line: the lines before it keep the id, the rest become a new cell right after (new_id). rev is required. Not inside a code, math or card block.",
      params: ["id", "rev", "line"], required: ["id", "rev", "line"], schemas: { id: id("The cell's id.") } }) },
    { name: "app_note_merge", forms: same({
      description: "Merge a cell of your own Note with the next cell in its route: the next one's text joins it (on a new line) and the next one is deleted. rev (this cell's) is required. A card does not merge.",
      params: ["id", "rev", "next_rev"], required: ["id", "rev"], schemas: { id: id("The cell's id.") } }) },
    { name: "app_note_branch", forms: same({
      description: "Branches in your own Note (alternative routes for one part; the Note tab shows one route at a time). op create: ids (cells next to each other, in order) become the first route, or give a place (after / before / route / at) for an empty branch; name the branch, names its routes. add_route: branch, name. rename: branch or route, name. delete_route: route (not a branch's last one). dissolve: branch, keep (the route whose cells stay in its place; the rest go). delete: branch, all in it. rev: optional, the branch's or route's. Returns the ids made.",
      params: ["op", "ids", "name", "names", "branch", "route", "keep", "after", "before", "at", "rev"], required: ["op"],
      schemas: {
        op: { type: "string", enum: ["create", "add_route", "rename", "delete_route", "dissolve", "delete"] },
        name: { type: "string", description: "op create: the branch's name; add_route: the new route's; rename: the new name." },
        route: { type: "string", description: "A route id: op rename / delete_route, the route; op create, the route the new branch goes into." },
        ids: { type: "array", items: text, maxItems: 200, description: "op create: cells (or branches) next to each other that become the first route." },
        at,
      } }) },
  ];
}
const NOTE_READ_TOOL_NAMES: readonly AppToolName[] = ["app_note_outline", "app_note_read", "app_note_search"];
const NOTE_TOOL_NAMES: readonly AppToolName[] = [
  ...NOTE_READ_TOOL_NAMES, "app_note_edit", "app_note_insert", "app_note_delete", "app_note_move", "app_note_split", "app_note_merge", "app_note_branch"];

/**
 * The in-app browser tools (phase 2, browser-bot.ts): every engine's coordinators and workers, the same words. They
 * read only the user's own browser pane beside this bot's chat (its tabs, their captured traffic, the page) and may
 * open a page there; they never click, type or submit.
 */
function browserTools(): AppToolDef[] {
  const same = (form: ToolForm): Partial<Record<AppToolProvider, ToolForm>> => ({ claude: form, agy: form, codex: form });
  return [
    { name: "app_browser_tabs", forms: same({
      description: "List the tabs open in the user's in-app browser pane beside your chat: tab_id, url, title, which one is selected, and how many network requests were captured. The pane is the user's own browser (their sign-ins); you read it, you do not drive it.",
      params: [] }) },
    { name: "app_browser_open", forms: same({
      description: "Open an http(s) address in a tab of the user's browser pane beside your chat (it shows the pane; an open tab on that address is selected instead). Its network traffic is captured from then on, for app_browser_requests. Returns tab_id; the page loads in the background.",
      params: ["url"], required: ["url"] }) },
    { name: "app_browser_requests", forms: same({
      description: "Read the network requests a tab of the user's browser pane made (captured in the background since the tab opened, the latest 500): method, URL, type, status, request and response headers, post data, and response bodies with include_bodies. Filter with url_contains, resource_type, method, limit. Cookie, Set-Cookie and Authorization are masked unless unmasked_headers. Use it to find a site's API and build a tool on it. save_as json saves everything to a file.",
      params: ["tab_id", "url_contains", "resource_type", "method", "limit", "include_bodies", "unmasked_headers", "save_as"] }) },
    { name: "app_browser_extract", forms: same({
      description: "Read data from the page in a tab of the user's browser pane: its tables, visible text, links, the elements matching a CSS selector, or your own read-only script's result (JSON). Nothing on the page is clicked, typed or submitted. Data the user should get (a table, a CSV) goes to a file with save_as; link that file in your reply.",
      params: ["tab_id", "what", "selector", "script", "save_as"] }) },
  ];
}
const BROWSER_TOOL_NAMES: readonly AppToolName[] = ["app_browser_tabs", "app_browser_open", "app_browser_requests", "app_browser_extract"];

/**
 * app_routines: this bot's schedules (routines.ts `appRoutinesCall`). Every engine's coordinator gets it with the same
 * words (2026-11-11: Claude and Antigravity too, not only Codex); Codex's form is unchanged, so its threads keep their tools.
 */
function routinesForms(): Partial<Record<AppToolProvider, ToolForm>> {
  const form: ToolForm = {
    description: "Manage this bot's persistent routines: list; create; pause/resume/cancel by id. create: task, unique request_id (reuse on retries), optional IANA timezone. kind=once: at (ISO-8601 seconds + offset/Z). kind=recurring: cron (5 fields). kind=watch: cron, command; the app runs it in this bot's folder, waking you only on non-zero exit, timeout or ALERT line; task is its name. kind=wait, for a long remote job instead of a worker sleeping on it (that worker starts the job, writes a hand-over file, reports): cron, command, until (deadline, like at), optional worker (task_id), handover (path). The check prints a line starting DONE or FAILED when over (indent echoed log lines); else exit 0 = running, non-zero = check broke (you hear after 3 in a row). DONE, FAILED or the deadline wakes you once and ends it. Reschedule: cancel, then create with a new request_id. Overdue once jobs run at the next check; recurring catches up only today. fired = handed to the app, not success. delivery_uncertain: never auto retry. Cancel stops future runs, not active work. App must be running. Don't edit schedule JSON or use shell/cron for this.",
    params: ["operation", "kind", "task", "request_id", "at", "cron", "timezone", "id", "command", "until", "worker", "handover"], required: ["operation"],
  };
  // Claude's description carries the routines detail the v2 prompt layout leaves out of the prompt (design.md §6, B11): the older cron file, a script waking the bot, a watch line.
  const claude: ToolForm = { ...form, description: `${form.description} ${ROUTINES_DETAIL}` };
  return { claude, agy: form, codex: form };
}

/**
 * app_notify_owner, the one tool an app-managed worker has (every engine the same words): interim news or a question
 * for the bot that started it, while it keeps working.
 */
function notifyForms(): Partial<Record<AppToolProvider, ToolForm>> {
  const form: ToolForm = {
    description: "Send a short note to your owner, the bot that started you, while you keep working; it returns at once. kind \"report\": news your owner can act on now (a milestone others can build on, a plan or progress file ready: give its full paths in files). kind \"question\": a question whose answer changes your work; your owner answers with a message that joins this run (you read it at your next step), so carry on with what does not depend on it, or wait for it. It reaches only your owner, never the user or another bot. Not for chatter or routine progress, and never instead of your final report: the last message of your run is still your report.",
    params: ["kind", "message", "files"], required: ["kind", "message"],
    schemas: { kind: { type: "string", enum: ["report", "question"] } },
  };
  return { claude: form, agy: form, codex: form };
}

/** app_wait, a worker's own: the app watches a long job so no model call is spent meanwhile (worker-core/wait.ts). */
function waitForms(): Partial<Record<AppToolProvider, ToolForm>> {
  const form: ToolForm = {
    description: "Hand the wait for a long job to the app, then end your turn: nothing runs on your side meanwhile. Use it instead of sleeping or polling when a job will take more than a few minutes and runs elsewhere (a cluster queue, a remote host) or detached in the background. Start the job first. command is a one-line check the app runs in your working folder, with a 2-minute limit: print a line starting DONE or FAILED when the job is over (indent echoed log lines); otherwise exit 0 while it runs and non-zero if the check itself could not run. On DONE, FAILED, the deadline, or 3 broken checks in a row, the app resumes you here with the output; if your prompt cache is cold by then, it gives the output to your owner for a fresh worker instead. handover: a file path or one line telling that worker what to collect; required when max_minutes goes past your cache window.",
    params: ["label", "command", "every_minutes", "max_minutes", "handover"], required: ["label", "command"],
  };
  return { claude: form, agy: form, codex: form };
}

/** app_progress, a worker's own: the app runs a progress command for the waiting pane (worker-core/progress-check.ts). */
function progressForms(): Partial<Record<AppToolProvider, ToolForm>> {
  const form: ToolForm = {
    description: "Show the user how far a long job you stay on is (for one you leave, use app_wait). Call it before starting "
      + "a command that will run over 2 minutes, and with no command once that job is over. command is a one-line "
      + "read-only check the app runs in your working folder while this run lasts, with no model call: print done/total "
      + "(for example 55/144) or a percent. label says what is counted. A new call replaces the earlier one.",
    params: ["label", "command"], required: [],
  };
  return { claude: form, agy: form, codex: form };
}

/**
 * app_component_usage (2026-11-11, components on demand; 2026-11-21, list mode): omit `name` or pass "*" / "" to get a
 * 1-line-per-component summary of the bot's own and shared library components; pass a specific component name to read
 * its whole usage (its about.md).
 */
function componentUsageForms(): Partial<Record<AppToolProvider, ToolForm>> {
  const usage = (command: string) => `Read the full usage of one in-chat component (its about.md: data format, options, examples), by the name the app's component list gives. Call it before you fill a component's JSON or use one of its options; a component listed as (command) needs ${command}.`;
  const form: ToolForm = {
    description: usage('only <show name="name"></show>'),
    params: ["name"], required: ["name"],
    schemas: { name: { type: "string", description: "The component's name, as the component list gives it." } },
  };
  // Claude's coordinators have optional `name` (list mode when omitted or "*") and no <show> in the tool schema; agy's and Codex's forms stay unchanged
  // so their threads keep their tools (Codex's managed-tool signature is pinned: a change restarts every Codex thread; Codex lists via name: "*").
  const claude: ToolForm = {
    description: "List available in-chat components (omit name or pass \"*\" for a 1-line summary of your own and shared library components), or read the full usage (about.md: data format, options, examples) of one component by name. Call it before you fill a component's JSON or use one of its options; a component listed as (command) needs no JSON.",
    params: ["name"],
    schemas: { name: { type: "string", description: "Optional component name to inspect; omit or pass \"*\" to list available components." } },
  };
  return { claude, agy: form, codex: form };
}

/** Which tools each provider's coordinator gets, in the order it lists them. */
const PROVIDER_TOOLS: Record<AppToolProvider, readonly AppToolName[]> = {
  claude: [
    "app_handoff", "app_send_message", "app_cancel_task", "app_routines", "app_list_models", "app_worker_default",
    "app_component_usage", "app_tickets", ...BROWSER_TOOL_NAMES, ...NOTE_TOOL_NAMES, ...HTML_VISUAL_TOOLS,
  ],
  agy: ["app_task_checkpoint", "app_reconcile_report", "app_handoff", "app_send_message", "app_cancel_task", "app_routines", "app_list_models", "app_worker_default", "app_component_usage", "app_tickets", ARCHIVE_SEARCH_TOOL, ...BROWSER_TOOL_NAMES, ...NOTE_TOOL_NAMES, ...HTML_VISUAL_TOOLS],
  codex: ["app_read", ARCHIVE_SEARCH_TOOL, "app_routines", "app_monitor_start", "app_monitor_status", "app_monitor_cancel", "app_handoff", "app_send_message", "app_task_checkpoint", "app_list_models", "app_worker_default", "app_component_usage", "app_tickets", ...BROWSER_TOOL_NAMES, ...NOTE_TOOL_NAMES, ...HTML_VISUAL_TOOLS],
};

/** Whether a provider's head Greps its chat archive itself: app_archive_search is only for the heads with no Grep of their own. */
export function grepsArchive(provider: AppToolProvider): boolean {
  return !PROVIDER_TOOLS[provider].includes(ARCHIVE_SEARCH_TOOL);
}

/** Check the coordinator inventory without building the tool schemas on every chat update. */
export function supportsHtmlReplies(provider: AppToolProvider): boolean {
  return HTML_VISUAL_TOOLS.every(name => PROVIDER_TOOLS[provider].includes(name));
}

/**
 * The tools an app-managed worker gets (never a coordinator): app_notify_owner, the browser tools, the Note read tools and
 * html_preview in its worker form (2026-12-15: a ticket worker checks its report cards as it draws them; html_render stays the coordinator's).
 */
export const WORKER_APP_TOOLS: readonly AppToolName[] = ["app_notify_owner", "app_wait", "app_progress", ...BROWSER_TOOL_NAMES, ...NOTE_READ_TOOL_NAMES, HTML_PREVIEW_TOOL];
/** A worker's own form of a tool, where it differs from the coordinator's. */
const WORKER_FORMS: Partial<Record<AppToolName, Record<AppToolProvider, ToolForm>>> = {
  [HTML_PREVIEW_TOOL]: { claude: htmlPreviewWorkerForm("claude"), codex: htmlPreviewWorkerForm("codex"), agy: htmlPreviewWorkerForm("agy") },
};

const render = (provider: AppToolProvider, names: readonly AppToolName[], options: AppToolOptions, worker = false): McpTool[] => names.map((name) => {
  const form = (worker ? WORKER_FORMS[name]?.[provider] : undefined) ?? APP_TOOLS.find((tool) => tool.name === name)!.forms[provider];
  if (!form) throw new Error(`${provider} has no form of ${name}`);
  // R13: `host` (and the places sentence) only for a head that may name one now (CS-18); off, the tool is as before.
  const params = options.satellites ? form.params : form.params.filter((param) => param !== "host");
  const properties = Object.fromEntries(params.map((param) => [param, form.schemas?.[param] ?? PARAMS[param]({ ...options, provider })]));
  const description = options.satellites && form.satellites ? `${form.description} ${form.satellites}` : form.description;
  return { name, description, inputSchema: { type: "object", properties, ...(form.required ? { required: [...form.required] } : {}), additionalProperties: false } };
});

/** A provider's app tools, as MCP lists them. */
export function appTools(provider: AppToolProvider, options: AppToolOptions = {}): McpTool[] {
  return render(provider, PROVIDER_TOOLS[provider], options);
}

/** The tools a provider's app-managed worker gets, as MCP lists them (Claude's worker `appMcp`, the agy worker bridge). */
export function workerAppTools(provider: AppToolProvider): McpTool[] {
  return render(provider, WORKER_APP_TOOLS, {}, true);
}

/** app_settings as every engine lists it (one form; the bot adds it to its extra tools only when allowed, app-settings.ts). */
export function appSettingsMcpTool(): McpTool {
  return render("claude", ["app_settings"], {})[0]!;
}

/** app_restart_bot as every engine lists it (added with app_settings, app-settings.ts). */
export function appRestartBotMcpTool(): McpTool {
  return render("claude", ["app_restart_bot"], {})[0]!;
}

/** The same tools in Codex's dynamic-tool form. */
export function codexDynamicTools(tools: readonly McpTool[]): CodexDynamicTool[] {
  return tools.map(({ name, description, inputSchema }) => ({ type: "function", name, description, inputSchema }));
}
