// Types of the prompt builder (design.md §4.1). The public input and output shapes of `botPrompts` / `desktopPrompts` live here so
// the fragments can name them without importing prompts.ts (which imports the builder).
import type { Engine } from "../heads";
import type { BotProfile } from "../store/workspace";
import type { OrchestrationRules } from "../orchestration/default-rules";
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
}

/** A command a plugin gives the bots (`agentCommands`) and its guide. */
export interface CommandTool { command: string; docs: string }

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
  tool?: CommandTool;
}

export interface PromptInput {
  profile: Pick<BotProfile, "name" | "role" | "folder" | "memoryPath" | "job"> & { instructions?: string | null; id?: string; parent?: string | null };
  /** A child chat (a /discuss room, a plugin tab's bot, a plugin's `bots.create` bot): its project bot's name, for its <bot> facts. */
  parentName?: string | null;
  results?: ResultPublishing;
  /** The head's session has the Artifact tool (absent: it does not, as with the engine layer, the default). */
  artifactTool?: boolean;
  language?: AppLanguage;
  /** Set for a bot with two heads (Claude and Codex). */
  heads?: HeadsSettings | null;
  /** Which head these instructions are for (default Claude). */
  engine?: Engine;
  /** The folder the session actually starts in when the app attached a git worktree (never the project folder itself). */
  workingFolder?: string | null;
  /** The orchestration rules the delegation text comes from (default: core's own, M7-O02). */
  rules?: OrchestrationRules;
  /** The user's instructions for the machine the process runs on ("" or absent: nothing is added). */
  machine?: string;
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
export type DesktopProfile = Pick<BotProfile, "role"> & Partial<Pick<BotProfile, "folder" | "id" | "parent" | "instructionsFile" | "plugin" | "ephemeral">> & {
  delegation?: string | null;
  /** M8b: the skills (folder names the app found) only this bot is given besides the common set; told last in a v2 text (special-skills.ts). */
  specialSkills?: readonly string[];
};

/** The app's layer over `botPrompts` (`desktopPrompts`' arguments). */
export interface DesktopLayer {
  profile: DesktopProfile;
  /** The engine `desktopPrompts` was told (the app passes the one `botPrompts` had). */
  engine: Engine;
  /** Claude's subagents are app-managed workers (settings.json `claudeWorkers`, default on). */
  claudeWorkers: boolean;
  /** The slot lines the plugins gave (plugin-platform `promptSlots`); the builder filters them by role, engine and ability. */
  slots: readonly SlotEntry[];
  rules: OrchestrationRules;
  /** Maintainer's dynamic per-install facts (check/shot commands, site-tools folder), placed in <bot>. */
  maintainer?: MaintainerFacts | null;
}

export type SectionId = "role" | "invariants" | "reply" | "work" | "state" | "actions" | "engine" | "bot";
/** What kind of text a context is (design.md §2.1). */
export type ContextKind = "mainBot" | "projectHead" | "ownBot" | "subBot" | "maintainer" | "worker" | "editor" | "summarizer";

/**
 * The typed switches fragments read. All of them come from settings and the bot's identity, never from another text.
 */
export interface PromptFlags {
  /** Which engine the text is written for. */
  codex: boolean;
  agy: boolean;
  claude: boolean;
  /** The bot is the main bot / a child chat (`profile.parent`). */
  main: boolean;
  sub: boolean;
  /** The app worktree the session stands in (never the main bot's, never the project folder itself). */
  tree: string | null;
  /** Results the engine may publish (Codex and Antigravity have no Artifact tool). */
  publishing: ResultPublishing;
  /** The head has the Artifact tool, so it may be told to publish with it. */
  artifactTool: boolean;
  /** The profile is Maintainer. */
  maintainer: boolean;
  /** A desktop layer is present (`desktopPrompts`). */
  desktop: boolean;
  /** Claude's subagents are app-managed workers (`claudeWorkers` on, or default when no desktop layer is passed). */
  appWorkers: boolean;
  /** Claude keeps the native Agent tool (`claudeWorkers` off): no app_handoff, no app_note_*. */
  nativeSubagents: boolean;
  /** A bot made with delegation "onRequest" (never the main bot, Claude only). */
  onRequest: boolean;
  /** A plugin's orchestration rules replace core's own: `<work>` carries the rules' line instead of its own delegation words. */
  customRules: boolean;
  /** The desktop layer's bot is Maintainer. */
  desktopMaintainer: boolean;
}

export interface PromptContext {
  kind: ContextKind;
  engine: Engine;
  input: PromptInput & Required<Pick<PromptInput, "profile" | "results" | "language" | "heads" | "workingFolder" | "parentName" | "rules">>;
  flags: PromptFlags;
  desktop: DesktopLayer | null;
}

/** One typed piece of session text (design.md §4.1). Its words are its own; a fragment never reads another fragment's text. */
export interface Fragment {
  id: string;
  /** The schema section this fragment belongs to. */
  section: SectionId;
  when?: (ctx: PromptContext) => boolean;
  text: (ctx: PromptContext) => string;
  /** Provenance: dates, incidents, approvals. Never rendered. */
  why?: string;
}

export interface ManifestEntry { id: string; section: SectionId; start: number; end: number }
export interface Composed { text: string; manifest: ManifestEntry[] }

/** Input for composing an app-managed Claude worker's system text (M6/M8). */
export interface ClaudeWorkerInput {
  rules?: OrchestrationRules;
  /** Component-shot command given to a plugin-started worker that has Bash (null/absent: omitted). */
  shotCommand?: string | null;
  /** It has `app_wait` (not a satellite's worker, not one a plugin started). */
  waits?: boolean;
  /** Coordinator bot's name (rendered in `<bot>`). */
  coordinatorName?: string | null;
  /** Working folder or worktree (rendered in `<bot>`). */
  workingFolder?: string | null;
  /** Optional `.claude/agents/<type>.md` body (rendered in `<bot>`). */
  agentDefinition?: string | null;
  /** The user's instructions for this machine (rendered last in `<bot>`). */
  machine?: string;
}

/** Input for composing the component-editor agent's file (M6/M8). */
export interface ComponentEditorInput {
  model?: string;
}

/** Input for composing the catch-up summary instruction text (M6/M8, B16). */
export interface SummarizerInput {
  language: AppLanguage;
}
