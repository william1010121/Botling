import { TabLayout, TabLayoutEdit } from "./tab-layout";
import { TicketsView } from "./tickets";
import { TabReference, TabViewSource } from "./tabs";
import { z } from "zod";
import { Effort, ModelId } from "./model-discovery";
export { Effort, ModelId } from "./model-discovery";
import { isClaudeModel } from "./claude-model";
import { WorkerCacheKey, WorkerCacheValue, WorkerCacheWindow } from "./worker-cache-window";
import { ContractId } from "./editor-card";
import { AnswerTarget, BotId, DelegationRowView, Engine, StepView, SubagentRowView } from "./views";

const id = ContractId;
/** Why a bot cannot render HTML replies now: its chat is read-only, or its engine or session has no html_render. */
export const GraphicModeBlocked = z.enum(["readOnly", "unsupported"]);
export type GraphicModeBlocked = z.infer<typeof GraphicModeBlocked>;
const botId = BotId;

export const BotView = z.strictObject({
  tab: TabReference.extend({ source: TabViewSource, icon: z.string().max(40).optional() }).optional(),
  /** The head turn's token speed (core/token-speed.ts), from the head that last finished a request; null: nothing timed yet. */
  tokenSpeed: z.strictObject({ tokPerSec: z.number().positive(), estimated: z.boolean(), engine: z.enum(["claude", "codex", "agy"]) }).nullable().optional(),
  delegationRows: z.array(DelegationRowView).max(500).optional(),
  id: BotId,
  name: z.string().max(200),
  /** main: the front desk; manager: works in a project folder; bot: a bot of its own. */
  role: z.enum(["main", "manager", "bot"]),
  /** True on the Maintainer bot only (absent on every other bot). */
  maintainer: z.literal(true).optional(),
  /** An avatar shape (`AvatarShape` in the Swift app: circle, square, …). */
  avatar: z.string().max(40),
  folder: z.string().max(4_000),
  /** asleep: no agent process; starting; awake: its process is running; tidying: writing its notes before it sleeps; switching: writing a handoff before it runs on the other engine. */
  phase: z.enum(["asleep", "starting", "awake", "tidying", "switching"]),
  working: z.boolean(),
  /** Engine API retries or an outage waiting for recovery (1.x retryingConnection / outage). */
  connection: z.enum(["retrying", "disconnected"]).nullable().optional(),
  /**
   * Its Codex head waits to try a refused request again (codex's `error` with willRetry): which
   * attempt of how many, why (rateLimited: HTTP 429), and when it goes (ms since 1970; null: not
   * known). Null or absent: not waiting. Codex's own counterpart of bot/sidebar-offline-label's
   * `connection: "retrying"` (claude's api_retry); the two can merge once both land.
   */
  codexRetry: z.strictObject({
    attempt: z.number().int().nonnegative(), max: z.number().int().nonnegative(),
    reason: z.enum(["rateLimited", "connection"]), retryAt: z.number().nullable(),
  }).nullable().optional(),
  /** Tool approvals waiting for the user. */
  approvals: z.number().int().nonnegative(),
  unread: z.number().int().nonnegative(),
  /** Its subagents still at work. */
  subagents: z.number().int().nonnegative(),
  /** Why its chat cannot be used (an unreadable chat file, a missing folder); null when fine. */
  problem: z.string().max(2_000).nullable(),
  /** Its heads, Claude first: one, or Claude and Codex in one chat. */
  heads: z.array(Engine).min(1).max(3),
  /** A bot of its own's job (null for the main bot and managers). */
  job: z.string().max(4_000).nullable(),
  /** A child chat (a /discuss room, a plugin's chat): the project bot it belongs to. The left column does not list it; its project bot's Tasks list does. */
  parent: BotId.nullable().optional(),
  /** Present (true) only on a /discuss room: a throw-away child chat. The @ menu leaves it out; closing it asks whether to delete its files (`subbot.close` `deleteFiles`). */
  ephemeral: z.literal(true).optional(),
  /** Absent when this chat can neither render HTML replies nor turn a saved graphic mode off. */
  graphicMode: z.boolean().optional(),
  /** Why no head of this bot can render HTML replies now; turning graphic mode off stays allowed (not read-only). */
  graphicModeBlocked: GraphicModeBlocked.optional(),
  /** Visual replies' refinements, present only while saved on: pictures worth keeping go to Opus; slide style. */
  polishedMode: z.boolean().optional(),
  slidesMode: z.boolean().optional(),
  /** Ticket mode (contract/tickets.ts): on, and the project's tickets once the bot has used it. */
  ticketMode: z.boolean().optional(),
  tickets: TicketsView.optional(),
  /** Its subagents sent off by the bot itself (not ones a subagent sent), newest kept. */
  subagentRows: z.array(SubagentRowView).max(100),
  /** Another bot answering in its chat right now (called in with @), for the typing bubble. */
  guest: BotId.nullable().optional(),
  /** The bots called into its chat and not answered yet, in turn order: answering now, or queued behind another call-in. */
  callIns: z.array(z.strictObject({ id: BotId, state: z.enum(["answering", "queued"]) })).max(100).optional(),
  /** The chat it is answering a call-in in right now (null: none). */
  answeringIn: BotId.nullable().optional(),
  /** When its chat's newest line was said (ISO-8601; null: no lines): the column lists chats newest first (`lastActivity`). Phase 5a. */
  lastActivity: z.string().max(40).nullable().optional(),
  /** The bot's own component list (bot.json `components`); null: no list (a group has every component). Phase 5a. */
  components: z.array(z.string().max(200)).max(500).nullable().optional(),
});
export type BotView = z.infer<typeof BotView>;

/** A hand-off between the heads, as the panel over the input box lists it. */
export const HandoffView = z.strictObject({
  id,
  from: Engine,
  to: Engine,
  kind: z.enum(["task", "review", "discuss"]),
  task: z.string().max(400),
  origin: z.string().max(400).nullable(),
  round: z.number().int().nonnegative(),
  limit: z.number().int().nonnegative(),
  state: z.enum(["running", "waiting", "done", "stopped"]),
  lines: z.array(z.strictObject({ who: Engine, text: z.string().max(2_000) })).max(20),
});
export type HandoffView = z.infer<typeof HandoffView>;

/** A bot with two heads: who new messages go to, where the hand-offs for your latest message stand. */
export const HeadsView = z.strictObject({
  engines: z.array(Engine).min(1).max(3),
  answerWith: AnswerTarget,
  handoffsOn: z.boolean(),
  rounds: z.strictObject({ kind: z.enum(["discussion", "review", "handoff"]), round: z.number().int().nonnegative(), limit: z.number().int().nonnegative(), text: z.string().max(200) }).nullable(),
  handoffs: z.array(HandoffView).max(12),
});
export type HeadsView = z.infer<typeof HeadsView>;

export const ImportView = z.strictObject({
  source: z.string().max(4_000),
  at: z.string(),
  bots: z.number().int().nonnegative(),
  messages: z.number().int().nonnegative(),
  skipped: z.array(z.string().max(2_000)).max(200),
});
export type ImportView = z.infer<typeof ImportView>;

export const RunningView = z.strictObject({ turnId: id, messageId: id });
export type RunningView = z.infer<typeof RunningView>;
/** A turn under way, with its head (two heads can work at once) and its steps so far. */
export interface RunView { turnId: string; messageId: string; head?: "claude" | "codex" | "agy"; live: StepView[]; drafts?: import("./html-render").HtmlDraftView[] }

/** A routine: a routines.cron line ("legacy", system time) or an app-owned schedule (once / recurring in a zone). */
export const RoutineView = z.strictObject({
  /** "cron:<line>" for a routines.cron job; the saved id otherwise. */
  id: z.string().min(1).max(2_200),
  kind: z.enum(["once", "recurring", "legacy"]),
  task: z.string().max(2_000),
  title: z.string().max(400),
  /** "Every day 08:15", the cron fields, or (once) its time as ISO-8601. */
  schedule: z.string().max(400),
  /** A recurring job's five cron fields ("0,30 * * * *"); null for a one-time job. */
  cron: z.string().max(400).nullable().optional(),
  timezone: z.string().max(100),
  /** pending, due, paused, fired, cancelled, delivery_uncertain; enabled/paused for routines.cron. */
  status: z.string().max(40),
  /** When it next runs (ISO-8601), if it will. */
  next: z.string().nullable(),
  /**
   * When it last ran (ISO-8601) and how that went; null: not yet. "sent": the task was handed to the bot (what a prompt routine
   * can know: not how the bot's work went); "ok" / "failed": a watch's command. Older cores leave both out.
   */
  lastRun: z.string().nullable().optional(),
  lastResult: z.enum(["sent", "ok", "failed"]).nullable().optional(),
  /** A watch ("Name: !command"): the app runs the command and wakes the bot only when it fails; its last run, if any. */
  watch: z.strictObject({
    command: z.string().max(2_000),
    /** never (not run yet), ok, failing. */
    state: z.enum(["never", "ok", "failing"]),
    lastRun: z.string().nullable(),
    exit: z.number().int().nullable(),
    timedOut: z.boolean(),
  }).optional(),
  /** A wait: the app checks a long job until it is done, failed or overdue (then it wakes the bot once and ends). */
  wait: z.strictObject({
    command: z.string().max(2_000),
    /** broken: the check itself has failed to run several times in a row. */
    state: z.enum(["waiting", "done", "failed", "overdue", "broken"]),
    until: z.string(),
    lastCheck: z.string().nullable(),
    worker: z.string().max(1_000).optional(),
    handover: z.string().max(1_000).optional(),
  }).optional(),
});
export type RoutineView = z.infer<typeof RoutineView>;


export const PluginName = z.string().min(1).max(214).regex(/^[a-z0-9][a-z0-9._-]*$/);

/**
 * What a plugin's web part draws among a chat's messages (chat extension v2, `chat.decorate`): a card
 * that folds the lines in `fold` behind it (drawn before the first), or one after the line `after`, or one under the words of the message `under`.
 * `tasks` is accepted and ignored (task cards were removed in 2.5); `data` is the plugin's own, for its web part.
 */
export const ChatDecoration = z.strictObject({
  plugin: PluginName,
  key: z.string().max(300),
  fold: z.array(id).max(2_000).optional(),
  after: id.optional(),
  /** Or inside the message's own column, under its words (a component made from a reply: its chip). */
  under: id.optional(),
  tasks: z.array(id).max(100).optional(),
  data: z.unknown().optional(),
});
export type ChatDecoration = z.infer<typeof ChatDecoration>;
// ---------------------------------------------------------------------------------------------
// Settings (settings.json, 1.x's AppSettings keys; per-bot choices in bot.json)

/** A Claude model: an alias (haiku, sonnet, opus) or any full `claude-*` id (src/contract/claude-model.ts). */
const BotModel = z.string().refine(isClaudeModel, { message: "not a Claude model (haiku, sonnet, opus or claude-…)" });
/** A bot's settled face colour: #RRGGBB and the avatar shape it was settled on. */
export const HeldBotColor = z.strictObject({ avatar: z.string().max(40), color: z.string().regex(/^#[0-9A-Fa-f]{6}$/) });
export const WorkerRoute = z.strictObject({ engine: Engine, model: ModelId.nullable(), effort: Effort.nullable().optional() })
  .refine(route => route.engine === "claude" || route.effort !== "max", "Unsupported worker effort.");
export type WorkerRoute = z.infer<typeof WorkerRoute>;
export const WorkerRoutes = z.strictObject({ claude: WorkerRoute.optional(), codex: WorkerRoute.optional(), agy: WorkerRoute.optional() });
export type WorkerRoutes = z.infer<typeof WorkerRoutes>;

/** The most Claude workers of one bot Settings can let be at work at once (the one bound: schemas, settings.json, the pool, the Settings list). */
export const CLAUDE_WORKER_LIMIT_MAX = 32;

export const SettingsView = z.strictObject({
  agyAcpPath: z.string().nullable().optional(),
  language: z.enum(["en", "zh-Hant"]).nullable(),
  /** The language in effect: the chosen one, else the system's (`AppLanguage.preferred`). */
  effectiveLanguage: z.enum(["en", "zh-Hant"]),
  botLook: z.enum(["original", "cute"]),
  chatAvatarSize: z.number().int().min(32).max(96).nullable(),
  /** The whole app's look (Settings → Appearance → App): dark (1.x's look, the default), light, or the system's appearance. */
  appTheme: z.enum(["dark", "light", "system"]).default("dark"),
  /** How report pages (result previews) are drawn: dark, light, or "system": the app's look (appTheme). */
  reportTheme: z.enum(["dark", "light", "system"]).default("system"),
  /** The chat's look (quick settings, compact chrome): bubbles (the default) or the notes board. Stored here; the chat page draws it. */
  chatStyle: z.enum(["bubble", "board"]).default("bubble"),
  /** The title bar over the chat: "auto" folds it to a thin strip and shows the full bar on hover (default), "always" keeps the full bar. */
  titleBar: z.enum(["auto", "always"]).default("auto"),
  /** The right panel is pinned as a column (the bot card's "pin as right panel"); false (default): no column, the bot card shows its contents. */
  rightPanelPinned: z.boolean().default(false),
  subagentModel: BotModel.nullable(),
  /** The Claude subagents' (app-managed workers') thinking effort new bots start with; null: each bot's own effort. */
  subagentEffort: Effort.nullable().default(null),
  subagentHourCache: z.boolean(),
  claudeBypassPermissions: z.boolean().default(false),
  codexBypassPermissions: z.boolean().default(false),
  agyBypassPermissions: z.boolean().default(false),
  agyPermissionSessions: z.array(z.object({sessionId:z.string(), mode:z.enum(["default","yolo"]), state:z.enum(["negotiating","ready","active","stopped","error"]), message:z.string()})).default([]),
  /** How many Claude workers of one bot may be at work at once (settings.json `claudeWorkerLimit`); more wait for a slot. */
  claudeWorkerLimit: z.number().int().min(1).max(CLAUDE_WORKER_LIMIT_MAX).default(4),
  /** Per model ("<engine>/<model id>"), how long an idle worker may wait for a follow-up (seconds, or "none"); left out: its default, measured or 50 minutes (contract/worker-cache-window.ts). */
  workerCacheWindow: WorkerCacheWindow.optional(),
  codexWorkersFollow: z.boolean(),
  codexWorkers: z.strictObject({ model: z.string().max(200).nullable(), effort: Effort.nullable(), fast: z.boolean().nullable() }),
  /** Antigravity workers' model new bots start with (settings.json `agyWorkerModelDefault`); null: the same as the head. */
  workerRoutes: WorkerRoutes.optional(),
  agyWorkerModel: z.string().max(200).nullable().default(null),
  /** Antigravity workers' effort new bots start with (`agyWorkerEffortDefault`; low, medium or high); null: the head's. */
  agyWorkerEffort: Effort.nullable().default(null),
  /** Read-only, from ~/.claude/settings.json `autoCompactWindow` (tokens); null: not set there (Claude Code's own default). */
  claudeAutoCompactWindow: z.number().int().positive().nullable().optional(),
  /** Read-only, the top-level model, effort and service tier of ~/.codex/config.toml (what workers use while following it). */
  codexConfigFile: z.strictObject({ model: z.string().max(200).nullable(), effort: z.string().max(40).nullable(), fast: z.boolean().nullable() }).nullable().optional(),
  componentEditorModel: BotModel,
  /** The research tickets' report writer (an app_handoff in the REPORT_WRITER_GROUP): its engine, model and effort; null model or effort: that engine's worker default. */
  reportWriter: WorkerRoute,
  /** Engines and models: what a new bot starts with, the primary a bot without its own follows, and what "Apply to all bots" writes. */
  engineDefaults: z.strictObject({
    engines: z.array(Engine).min(1).max(3),
    primary: Engine.nullable(),
    models: z.strictObject({ claude: z.string().max(200).nullable(), codex: z.string().max(200).nullable(), agy: z.string().max(200).nullable() }),
    efforts: z.strictObject({ claude: Effort.nullable(), codex: Effort.nullable(), agy: Effort.nullable() }),
  }),
  stallReminderMinutes: z.number().int().min(0).max(10_000),
  /** The right panel folded into a strip of icons (1.x's `rightPanelCollapsed`). */
  rightPanelCollapsed: z.boolean(),
  /** The left column folded into a strip of faces (1.x's `railCollapsed`). */
  railCollapsed: z.boolean(),
  /** Bots pinned to the top of the left column, in the order they were pinned (1.x's `pinnedBots`). */
  pinnedBots: z.array(BotId).max(200),
  /** Bots the user put away in the left column's Idle group, in the order they were sent (never automatic); absent: none. */
  idleBots: z.array(BotId).max(200).optional(),
  /** Developer mode (1.x's `developerMode`): the project that is Botling's own source gets what you flag as "not right". Phase 5a. */
  developerMode: z.boolean(),
  developerProject: BotId.nullable(),
  /** The experimental SSH satellites (docs/remote-server-ssh.md, design P): present and true only when turned on; off by default. */
  experimentalSatellites: z.boolean().optional(),
  /**
   * The Gemini app connection (core/outside-mcp): a loopback MCP endpoint for html_preview / html_render, always started.
   * Filled by the core's settings answer (absent where only settings.json is read).
   */
  htmlMcp: z.strictObject({
    listening: z.boolean(),
    /** The absolute command pasted into the Gemini app's Local MCP "Command" field. */
    command: z.string().max(4096),
    outputDir: z.string().max(4096),
    savedOutputDir: z.string().max(4096).nullable(),
    problem: z.string().max(2_000).nullable(),
  }).optional(),
  /** Phase 5b (2.0 only): main looks at GitHub Releases for a newer Botling 2 (once a day; off by default). */
  updateCheck: z.boolean(),
  /** Keyboard shortcuts the user rebound (id to binding, see shortcuts.ts); an id left out has its default. */
  shortcuts: z.record(z.string().max(200), z.string().max(40)).default({}),
  /** The plugin tab each bot's main area last showed ("<plugin>/<view id>", PluginsView `mainTabs`); a bot left out shows Chat. */
  mainTabs: z.record(BotId, z.string().max(320)).optional(),
  /** Per-bot arrangement of the main tab bar, keyed by bot id. */
  tabLayouts: z.record(BotId, TabLayout).optional(),
  /** Each bot's settled face colour and the shape it was settled on (avatars.ts heldBotColors); absent: none yet. */
  botColors: z.record(BotId, HeldBotColor).optional(),
});
export type SettingsView = z.infer<typeof SettingsView>;
/** One change on the Settings page (null: back to the default). */
export const SettingsChange = z.discriminatedUnion("key", [
  z.strictObject({ key: z.literal("agyAcpPath"), value: z.string().max(4096).nullable() }),
  z.strictObject({ key: z.literal("language"), value: z.enum(["en", "zh-Hant"]).nullable() }),
  z.strictObject({ key: z.literal("botLook"), value: z.enum(["original", "cute"]) }),
  z.strictObject({ key: z.literal("chatAvatarSize"), value: z.number().int().min(32).max(96).nullable() }),
  z.strictObject({ key: z.literal("appTheme"), value: z.enum(["dark", "light", "system"]) }),
  z.strictObject({ key: z.literal("reportTheme"), value: z.enum(["dark", "light", "system"]) }),
  z.strictObject({ key: z.literal("chatStyle"), value: z.enum(["bubble", "board"]) }),
  z.strictObject({ key: z.literal("titleBar"), value: z.enum(["auto", "always"]) }),
  z.strictObject({ key: z.literal("rightPanelPinned"), value: z.boolean() }),
  z.strictObject({ key: z.literal("subagentModel"), value: BotModel.nullable() }),
  z.strictObject({ key: z.literal("subagentEffort"), value: Effort.nullable() }),
  z.strictObject({ key: z.literal("subagentHourCache"), value: z.boolean() }),
  z.strictObject({ key: z.literal("claudeWorkerLimit"), value: z.number().int().min(1).max(CLAUDE_WORKER_LIMIT_MAX).nullable() }),
  /** One model's worker cache window: whole seconds or "none" (no limit); null: back to its default. */
  z.strictObject({ key: z.literal("workerCacheWindow"), value: z.strictObject({ model: WorkerCacheKey, window: WorkerCacheValue.nullable() }) }),
  z.strictObject({ key: z.literal("claudeBypassPermissions"), value: z.boolean() }),
  z.strictObject({ key: z.literal("codexBypassPermissions"), value: z.boolean() }),
  z.strictObject({ key: z.literal("agyBypassPermissions"), value: z.boolean() }),
  z.strictObject({ key: z.literal("codexWorkersFollow"), value: z.boolean() }),
  z.strictObject({ key: z.literal("codexWorkers"), value: z.strictObject({ model: ModelId.nullable(), effort: Effort.nullable(), fast: z.boolean().nullable() }) }),
  z.strictObject({ key: z.literal("workerRoute"), value: z.strictObject({ coordinator: Engine, route: WorkerRoute }) }),
  z.strictObject({ key: z.literal("agyWorkerModel"), value: ModelId.nullable() }),
  z.strictObject({ key: z.literal("agyWorkerEffort"), value: Effort.nullable() }),
  z.strictObject({ key: z.literal("componentEditorModel"), value: BotModel }),
  z.strictObject({ key: z.literal("reportWriter"), value: WorkerRoute }),
  z.strictObject({ key: z.literal("defaultEngines"), value: z.array(Engine).min(1).max(3) }),
  z.strictObject({ key: z.literal("defaultPrimaryEngine"), value: Engine.nullable() }),
  z.strictObject({ key: z.literal("defaultEngineModel"), value: z.strictObject({ engine: Engine, model: ModelId.nullable() }) }),
  z.strictObject({ key: z.literal("defaultEffort"), value: z.strictObject({ engine: Engine, effort: Effort.nullable() }) }),
  z.strictObject({ key: z.literal("stallReminderMinutes"), value: z.number().int().min(0).max(1_440) }),
  z.strictObject({ key: z.literal("rightPanelCollapsed"), value: z.boolean() }),
  z.strictObject({ key: z.literal("developerMode"), value: z.boolean() }),
  z.strictObject({ key: z.literal("developerProject"), value: BotId.nullable() }),
  z.strictObject({ key: z.literal("experimentalSatellites"), value: z.boolean() }),
  /** An absolute folder (null: the default, ~/.local/share/botling/html-out). */
  z.strictObject({ key: z.literal("htmlMcpOutputDir"), value: z.string().max(4096).nullable() }),
  z.strictObject({ key: z.literal("railCollapsed"), value: z.boolean() }),
  z.strictObject({ key: z.literal("pinnedBots"), value: z.array(BotId).max(200) }),
  z.strictObject({ key: z.literal("idleBots"), value: z.array(BotId).max(200) }),
  z.strictObject({ key: z.literal("updateCheck"), value: z.boolean() }),
  /** The plugin tab a bot's main area shows (null: none, Chat). */
  z.strictObject({ key: z.literal("mainTab"), value: z.strictObject({ botId: BotId, tab: z.string().min(1).max(320).nullable() }) }),
  z.strictObject({ key: z.literal("tabLayout"), value: TabLayoutEdit }),
  /** All rebound shortcuts at once (an empty object: every default). */
  z.strictObject({ key: z.literal("shortcuts"), value: z.record(z.string().max(200), z.string().max(40)) }),
  /** All settled bot colours at once (the renderer holds them, see avatars.ts heldBotColors). */
  z.strictObject({ key: z.literal("botColors"), value: z.record(BotId, HeldBotColor).refine((value) => Object.keys(value).length <= 2_000) }),
]);
export type SettingsChange = z.infer<typeof SettingsChange>;
/** A newer Botling 2 on GitHub Releases (found by electron-updater); installation needs an explicit download and restart. */
export const ReleaseView = z.strictObject({
  version: z.string().max(100), name: z.string().max(400), url: z.string().max(2_000), publishedAt: z.string().max(100).nullable(),
  /** This platform's download on the release page, when it has one. */
  asset: z.string().max(400).nullable(),
});
export type ReleaseView = z.infer<typeof ReleaseView>;
/** A botlingd of an older release the window is attached to (main/old-server.ts). */
export const OldServiceView = z.strictObject({
  version: z.string().max(100),
  /** What a restart would interrupt now; null: it cannot be read. */
  work: z.strictObject({
    bots: z.number().int().nonnegative(), workers: z.number().int().nonnegative(), commands: z.number().int().nonnegative(),
    /** Engine programs being updated; absent when none is. */
    updates: z.number().int().positive().optional(),
  }).nullable(),
  /** The window restarts it by itself once nothing is at work. */
  auto: z.boolean(),
  error: z.string().max(500).nullable(),
});
export type OldServiceView = z.infer<typeof OldServiceView>;
export const UpdateView = z.strictObject({
  current: z.string().max(100),
  /** False: the check is off in Settings (and nothing was fetched). */
  enabled: z.boolean(),
  /** The newest release for this build, when it is newer than this one. */
  newer: ReleaseView.nullable(),
  checkedAt: z.number().nullable(),
  error: z.string().max(2_000).nullable(),
  installError: z.string().max(2_000).nullable().optional(),
  readyVersion: z.string().max(100).nullable().optional(),
  /** 0 to 100 while a download is under way (the sidebar's update entry), else null. */
  downloadPercent: z.number().min(0).max(100).nullable().optional(),
  /** How this copy gets a newer release: it downloads and restarts (`app`), opens the release page (`page`, a Linux
   * .deb) or is updated from source (`source`, a development run). Absent from an older main. */
  updateBy: z.enum(["app", "page", "source"]).optional(),
  /** Why the last check failed (`error` also holds a failed download), or null. */
  checkError: z.string().max(2_000).nullable().optional(),
  /** The last check found no published release for this build's channel. */
  noRelease: z.boolean().optional(),
  /** Set while an older background service is still running. */
  oldService: OldServiceView.nullable().optional(),
});
export type UpdateView = z.infer<typeof UpdateView>;

/** Tokens (1.x's `TokenUsage`). */
const TokensView = z.strictObject({ input: z.number().int().nonnegative(), output: z.number().int().nonnegative(), cacheWrite: z.number().int().nonnegative(), cacheRead: z.number().int().nonnegative() });
/** One limit: 0…1 used, when it starts over and when the reading came (ms since 1970). */
const LimitWindowView = z.strictObject({ used: z.number().min(0).max(1), resetsAt: z.number().nullable(), seen: z.number() });
const LimitsView = z.strictObject({ fiveHour: LimitWindowView.nullable(), week: LimitWindowView.nullable() });
/** What the bots used (Phase 5c; 1.x's usage page): today, by bot, the days before, and each CLI's subscription limits. */
const QuotaStatus = z.enum(["available", "missing", "auth_required", "token_expired", "auth_rejected", "forbidden", "timeout", "network_error", "invalid_response", "cli_unavailable"]);
/** Official ACP /usage quota buckets; groups and windows are provider-defined. */
export const AntigravityQuotaBucket = z.strictObject({
  group: z.string(), label: z.string(),
  remainingFraction: z.number().min(0).max(1).optional(),
  remainingAmount: z.string().regex(/^\d+$/).optional(),
  resetsAt: z.number().finite().optional(), disabled: z.boolean().optional(),
});
export const AntigravityQuotaView = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("available"), source: z.literal("antigravity_acp"),
    seen: z.number().finite(), buckets: z.array(AntigravityQuotaBucket).min(1) }),
  z.strictObject({ status: z.enum(["unavailable", "error"]), source: z.literal("antigravity_acp"),
    reason: z.enum(["unsupported_connection", "no_connection", "busy", "missing_data", "request_failed", "invalid_response"]),
    lastKnown: z.strictObject({ seen: z.number().finite(), buckets: z.array(AntigravityQuotaBucket).min(1) }).optional() }),
]);
export type AntigravityQuotaView = z.infer<typeof AntigravityQuotaView>;
export const UsageView = z.strictObject({
  antigravity: AntigravityQuotaView.optional(),
  quotaStatus: z.strictObject({ claude: QuotaStatus, codex: QuotaStatus }).optional(),
  /** Whether local spending was read or recorded; missing/corrupt files are not measured zero. */
  spendingStatus: z.enum(["available", "missing", "unreadable"]),
  day: z.string().max(20),
  spent: z.number().nonnegative(),
  tokens: TokensView,
  byBot: z.array(z.strictObject({ name: z.string().max(200), spent: z.number().nonnegative(), tokens: z.number().int().nonnegative(), breakdown: TokensView.nullable().optional() })).max(500),
  history: z.array(z.strictObject({ day: z.string().max(20), spent: z.number().nonnegative(), tokens: z.number().int().nonnegative() })).max(31),
  claude: LimitsView,
  codex: LimitsView,
  /**
   * The current window's readings of each limit (quota-history.json), oldest first: at most one point a minute, only
   * changes. Keys: "claude.fiveHour", "claude.week", "codex.fiveHour", "codex.week", "agy.<group>.<label>". Absent from an older core.
   */
  quotaHistory: z.array(z.strictObject({
    key: z.string().min(1).max(120), resetsAt: z.number().nullable(),
    points: z.array(z.strictObject({ at: z.number(), used: z.number().min(0).max(1) })).max(400),
  })).max(12).optional(),
});
export type UsageView = z.infer<typeof UsageView>;
/** A bot's own choices (bot.json): its heads, its model and effort, its subagents' model, Codex's model. */

export const BotSettingsView = z.strictObject({
  graphicMode: z.boolean().optional(),
  polishedMode: z.boolean().optional(),
  slidesMode: z.boolean().optional(),
  botId: id,
  engines: z.array(z.enum(["claude", "codex", "agy"])).min(1).max(3),
  /** The bot's own primary engine; null: it follows the app's default. */
  primary: Engine.nullable().optional(),
  /** The engine a message goes to when the composer has not been used: its own, else the app's, else its first. */
  primaryEffective: Engine.optional(),
  model: z.string().max(200).nullable(),
  /** The old single effort; an engine with none of its own uses it. */
  effort: Effort.nullable(),
  /** Each engine's effective effort (its own, else `effort`); the levels an engine does not support are never shown. */
  efforts: z.strictObject({ claude: Effort.nullable(), codex: Effort.nullable(), agy: Effort.nullable() }).optional(),
  subagentModel: z.string().max(200).nullable(),
  /** Its Claude subagents' (app-managed workers') thinking effort; null: the bot's own Claude effort. */
  subagentEffort: Effort.nullable().optional(),
  codexModel: z.string().max(200).nullable(),
  agyModel: z.string().max(200).nullable().optional(),
  /** Its Codex workers' own model, effort and Fast mode (bot.json `codexWorkers`); null: ~/.codex/config.toml's. */
  codexWorkers: z.strictObject({ model: z.string().max(200).nullable(), effort: Effort.nullable(), fast: z.boolean().nullable() }).nullable().optional(),
  /** Its Antigravity workers' model and effort (bot.json `agyWorkerModel`, `agyWorkerEffort`); null: the same as its Antigravity head. */
  agyWorkerModel: z.string().max(200).nullable().optional(),
  agyWorkerEffort: Effort.nullable().optional(),
  /** App dispatch defaults by coordinating engine, independent of the bot's per-engine worker preferences. */
  workerRoutes: WorkerRoutes.optional(),
  /** Project-level default worker route override in bot.json; null or absent falls back to global workerRoutes. */
  workerRoute: WorkerRoute.nullable().optional(),
});
export type BotSettingsView = z.infer<typeof BotSettingsView>;

