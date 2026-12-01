// The plugin host API's names and plain shapes that BOTH sides read: the core (`core/plugins`) and the plugin host
// (`Web/host/src`, bundled to host.mjs). One copy here; `Web/host/src/api-events.ts` re-exports it and the core imports it
// from here (the core must not import `Web/`). Types and a constant only: no imports, nothing that runs at load but one array.

/** Every event Botling tells a plugin (`ccb.events.on`), in the order the API documents them. The payload of each is `PluginEvents` in Web/host/src/api-types.ts. */
export const PLUGIN_EVENTS = [
  "messagePosted", "turnStarted", "turnFinished", "workerDone", "workerStarted", "workerNote", "chatRead", "developerChanged", "botRemoved",
  "cardChanged", "componentsChanged", "libraryChanged", "maintainerReplied", "noteChanged", "noteCardChanged", "noteConflict", "workerReport",
] as const;
export type PluginEvent = (typeof PLUGIN_EVENTS)[number];

/** "bot" is a bot of its own (made with `bots.create`), not a project's manager. `created`: only `bots.create` answers it. */
export interface BotInfo { id: string; name: string; role: "main" | "manager" | "bot"; awake: boolean; created?: boolean }

/** How Botling starts an engine's CLI on this computer (`engines.cli`), for a one-shot model call: run `file` with `args` first, `env` added. */
export interface EngineCli { file: string; args: string[]; env: Record<string, string> }

/** A bot as a plugin that places sessions sees it: where its project is, where its chat files are, and where development work for it goes. */
export interface SessionBot {
  id: string; name: string; role: "manager" | "bot"; parent: string | null;
  /** Its working folder (absolute) and its memory.md, relative to it. */
  folder: string; memoryPath: string;
  /** Where its chat files are (a plugin keeps its per-bot files beside them). */
  storeDir: string;
  /** Why it cannot run (its folder is gone), or null. */
  problem: string | null;
  /** Botling's own source's project: where development work goes (the work drive), else null. */
  workRoot: string | null;
}

/** A component as a note's insert menu lists it (`notes.components`). */
export interface NoteComponent {
  name: string;
  /** A short name from about.md's first line; null: none. */
  title: string | null;
  /** about.md's first line. */
  summary: string;
  /** In the bot's own list (else elsewhere in the library). */
  offered: boolean;
  /** Its about.md Command: an empty `<show name="…"></show>` runs it. */
  command: string | null;
  /** Its about.md Refresh in seconds. */
  every: number | null;
  sizes: string[];
  icon: string | null;
  /** The newest JSON the bot's chat drew it with, for a preview; null: none. */
  chatData: string | null;
}

/** A note card as it draws now (`notes.cards`). */
export interface NoteCardState {
  key: string;
  name: string;
  /** Whether the library has that component. */
  exists: boolean;
  /** The command it runs: its own command="…", or its component's Command when it has no JSON; null: it shows its JSON. */
  command: string | null;
  /** The folder the command runs in (what the ApprovalSheet shows). */
  folder: string;
  /** Seconds between reruns (its refresh="…", else about.md's Refresh); null: by hand. */
  every: number | null;
  /** "static": no command, `data` is its JSON; "approve": the user has not allowed the command in that folder yet. */
  status: "static" | "approve" | "idle" | "running" | "done" | "failed";
  /** JSON to draw: the last run's output, else the card's own JSON ("null"). */
  data: string;
  error: string | null;
  ranAt: number | null;
  /** Card-page URLs of the local pictures `data` names (what `ccb.card` puts into its page). */
  images: Record<string, string>;
  /** The newest JSON the chat drew this component with (to show before the first run); null: none. */
  chatData: string | null;
}

export type { AgyCall, AgyUsage, AgyWorker } from "./agy-usage";
export type { BotSummary, CurrentChat, WorkspaceChange, WorkspaceKind } from "./plugin-workspace";
export type { DepBoard, DepEdge, DepFeature, DepFeatureArea, DepMissing, DepNode, DepSlot } from "./plugin-dependencies";
export type { LineContentRef, MessageDecoration } from "./plugin-chat-shapes";
export type { NoteCard, NoteFork, NotePathStep, NoteRoute } from "./note-shapes";
export type { SessionFolder } from "./plugin-session-folder";
export type { TaskView, WaitingView } from "./views";
export type { UsageView } from "./views-settings";
