// Types of the prompt builder (design.md §4.1). The public input and output shapes of `botPrompts` / `desktopPrompts` live here so
// the fragments can name them without importing prompts.ts (which imports the builder).
import type { Engine } from "../heads";
import type { BotProfile } from "../store/workspace";
import type { OrchestrationRules } from "../orchestration/default-rules";
import type { PromptLayout } from "../prompt-layout";
import type { PluginSlotId, SlotCapability, SlotRole } from "./schema";

/** An engine a slot line may be limited to. */
export type SlotEngine = Engine;

/** `AppLanguage` raw values (Settings → General → Language). */
export type AppLanguage = "en" | "zh-Hant";
/** `ResultPublishing` raw values (Settings → General → Results). */
export type ResultPublishing = "artifactUnlessSensitive" | "localOnly" | "artifactAlways";

/** `HeadsSettings` as far as the prompt needs it (a bot with a Codex head too). */
export interface HeadsSettings {
  engines?: Engine[];
  /** The heads may hand work to each other (`<handoff>`). Default true. */
  handoffs: boolean;
  limits: { discussion: number; review: number; handoffs: number };
}

/** A command a plugin gives the bots and its guide (botling.report: `Botling --render-report`, its report-blocks.md). */
export interface ReportTool { command: string; docs: string }

/** Maintainer's dynamic per-install facts rendered inside v2 <bot> (keeping sections 1–7 static-prefix neutral, B14). */
export interface MaintainerFacts {
  checkCommand: string | null;
  shotCommand: string | null;
  siteToolsFolder: string;
}

/**
 * One line a plugin (or the core, for a feature on its way to a plugin) puts in a slot of the schema (design.md §3.2): a single line without a list marker, at most
 * the slot's cap (schema.ts), told to the bots of `roles` on the engines that can do what it names. The builder renders the marker and the place; a plugin never says where.
 */
export interface SlotEntry {
  id: string;
  /** The plugin that gave it (the order of a slot's lines is plugin, then id); none for the core's own. */
  plugin?: string;
  slot: PluginSlotId;
  /** The words, one line. `{{command}}`, `{{docs}}` and `{{artifacts:REST}}` are filled in per bot (`fillSection`). */
  line: string;
  roles: readonly SlotRole[];
  /** Told only to these engines (default: all). */
  engines?: readonly SlotEngine[];
  /** Told only when the text's engine has these abilities (L-023). */
  requires?: readonly SlotCapability[];
  /** The command and guide `{{command}}` and `{{docs}}` name (see `fillSection`). */
  tool?: ReportTool;
}

export interface PromptInput {
  profile: Pick<BotProfile, "name" | "role" | "folder" | "memoryPath" | "job"> & { instructions?: string | null; id?: string; parent?: string | null };
  /** A sub bot: its project bot's name, for what its prompt says about who it reports to. */
  parentName?: string | null;
  results?: ResultPublishing;
  language?: AppLanguage;
  /** Set for a bot with two heads (Claude and Codex). */
  heads?: HeadsSettings | null;
  /** Which head these instructions are for (default Claude). */
  engine?: Engine;
  /** The folder the session actually starts in when the app attached a git worktree (never the project folder itself). */
  workingFolder?: string | null;
  /** The orchestration rules the delegation text comes from (default: core's own, M7-O02). */
  rules?: OrchestrationRules;
  /** The inline block guidance is told (inline-blocks.ts `inlineBlocksFor`; Claude and Codex only, Antigravity draws no components). */
  inlineBlocks?: boolean;
}

export interface BotPrompts {
  system: string;
  /** What app-managed Codex workers are told. */
  codexWorkerSystem: string;
  headsRule: string;
  wake: string;
  tidy: string;
  handoff: string;
  resume: string;
}

/** What `desktopPrompts` is given about the bot (the app's own layer on top of `botPrompts`). */
export type DesktopProfile = Pick<BotProfile, "role"> & Partial<Pick<BotProfile, "folder" | "id" | "parent" | "instructionsFile" | "plugin">> & { delegation?: string | null };

/** The app's layer over the Swift-compatible text (`desktopPrompts`' arguments). */
export interface DesktopLayer {
  profile: DesktopProfile;
  /** The engine `desktopPrompts` was told (the app passes the one `botPrompts` had). */
  engine: Engine;
  /** Claude's subagents are app-managed workers (settings.json `claudeWorkers`, default on). */
  claudeWorkers: boolean;
  /** The slot lines the plugins gave (plugin-platform `promptSlots`), already told apart by nothing: the builder filters them by role, engine and ability. */
  slots: readonly SlotEntry[];
  rules: OrchestrationRules;
  inlineBlocks: boolean;
  /** The layout asked for (settings.json `promptLayout`, prompt-layout.ts); only a context `flags.v2` is true for composes in v2. Default legacy. */
  layout?: PromptLayout;
  /** Maintainer's dynamic per-install facts (check/shot commands, site-tools folder), placed in <bot> on v2. */
  maintainer?: MaintainerFacts | null;
}

export type SectionId = "role" | "invariants" | "reply" | "work" | "state" | "actions" | "engine" | "bot";
/** What kind of text a context is (design.md §2.1). */
export type ContextKind = "mainBot" | "projectHead" | "ownBot" | "subBot" | "maintainer" | "worker" | "cardWorker" | "editor" | "summarizer";

/**
 * The typed switches fragments read. All of them come from settings and the bot's identity, never from another text (the legacy
 * `replace` calls tested for a sentence being in the prompt; the presence they tested is the same fact, derived here from its cause).
 */
export interface PromptFlags {
  /** Which engine `botPrompts` wrote the text for. */
  codex: boolean;
  agy: boolean;
  claude: boolean;
  /** The bot is the main bot / a sub bot (`botPrompts`' own profile). */
  main: boolean;
  sub: boolean;
  /** The app worktree the session stands in (never the main bot's, never the project folder itself). */
  tree: string | null;
  /** Results the engine may publish (Codex has no Artifact tool). */
  publishing: ResultPublishing;
  /** `botPrompts`' inline block guidance. */
  blocks: boolean;
  /** `botPrompts`' profile is the Maintainer. */
  maintainer: boolean;
  /** Everything below is what `desktopPrompts` adds; all false without a desktop layer. */
  desktop: boolean;
  /** Claude's subagents are the app's workers (desktop engine Claude, `claudeWorkers`). */
  appWorkers: boolean;
  /** Claude keeps the Agent tool (desktop engine Claude, `claudeWorkers` off): a card would only fail there. */
  nativeSubagents: boolean;
  /** A bot made with delegation "onRequest" (never the main bot, Claude only). */
  onRequest: boolean;
  /** The head writes only `<card>` for blocks and charts (inline-blocks.ts `headWritesCards`), and the text has both the guidance and the card rule to swap. */
  cards: boolean;
  /** The text is composed in the v2 layout (design.md §2): the layout was asked for and the bot is a kind v2 writes (a Claude head with app workers and inline/card guidance: project head, own bot, sub bot, main bot, or Maintainer). */
  v2: boolean;
  /** A plugin's orchestration rules replace core's own: v2's work section then carries the rules' line instead of its own delegation words. */
  customRules: boolean;
  /** botling.report's page rule is told: the results rule leaves its page sentences to it. */
  reportCommand: boolean;
  /** The desktop layer's bot is the Maintainer. */
  desktopMaintainer: boolean;
  /** Which of the two sub-bot rules the bot's files line carries on the desktop (null: that line is not extended). */
  subBotRule: "native" | "worker" | null;
  /** Codex worker only: its model is not in `specWriters`, so SPEC_DENIED is included in `<engine>`. */
  workerSpecLocked?: boolean;
}

export interface PromptContext {
  kind: ContextKind;
  engine: Engine;
  input: PromptInput & Required<Pick<PromptInput, "profile" | "results" | "language" | "heads" | "workingFolder" | "parentName" | "rules" | "inlineBlocks">>;
  flags: PromptFlags;
  desktop: DesktopLayer | null;
}

/** One typed piece of session text (design.md §4.1). Its words are its own; a fragment never reads another fragment's text. */
export interface Fragment {
  id: string;
  /** The schema section this fragment belongs to in the v2 layout (the legacy layout does not render sections). */
  section: SectionId;
  when?: (ctx: PromptContext) => boolean;
  text: (ctx: PromptContext) => string;
  /** Provenance: dates, incidents, approvals. Never rendered. */
  why?: string;
}

export interface ManifestEntry { id: string; section: SectionId; start: number; end: number }
export interface Composed { text: string; manifest: ManifestEntry[] }

/** Input for composing an app-managed Claude worker's system text (M6). */
export interface ClaudeWorkerInput {
  layout?: PromptLayout;
  rules?: OrchestrationRules;
  /** Component-shot command given to a plugin-started worker that has Bash (null/absent: omitted). */
  shotCommand?: string | null;
  /** Coordinator bot's name (rendered in `<bot>` for v2). */
  coordinatorName?: string | null;
  /** Working folder or worktree (rendered in `<bot>` for v2). */
  workingFolder?: string | null;
  /** Optional `.claude/agents/<type>.md` body (rendered in `<bot>` for v2; joined after policy in legacy). */
  agentDefinition?: string | null;
}

/** Input for composing a card worker's system text (M6, B15). */
export interface CardWorkerInput {
  scriptsDir: string;
  /** Artifacts folder for explicit picture requests (default: `<project>/artifacts` derived from `scriptsDir`). */
  artifactsDir?: string;
  layout?: PromptLayout;
}

/** Input for composing the component-editor agent's file (M6). */
export interface ComponentEditorInput {
  model?: string;
  layout?: PromptLayout;
}

/** Input for composing the catch-up summary instruction text (M6, B16). */
export interface SummarizerInput {
  language: AppLanguage;
  layout?: PromptLayout;
}
