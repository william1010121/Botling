import type { z } from "zod";
import type { Engine as EngineSchema } from "./views";

type Engine = z.infer<typeof EngineSchema>;

export type WorkspaceKinds = readonly ["bots", "tasks", "memory", "waiting", "results", "current"];
export type WorkspaceKind = WorkspaceKinds[number];

/** A bot as plugins see it. The main bot's id is "main", as in `bots.list`. */
export interface BotSummary {
  id: string;
  name: string;
  role: "main" | "manager" | "bot";
  /** A child chat's project bot (null: not a child chat). */
  parent: string | null;
  /** The name of its folder (not the path). */
  folder: string;
  /** Its primary head. */
  engine: Engine;
  busy: boolean;
  asleep: boolean;
  /** The face's shape, which its avatar is drawn from (`face`). */
  avatar: string;
  pinned: boolean;
  /** When it last did something (ISO time), if ever. */
  lastActivity: string | null;
  /** What it is for (a bot of its own), if it has a job. */
  job: string | null;
  /** Its subagents at work, and whether a guest bot answers in its chat now. */
  subagents: number;
  guest: boolean;
  /** Its tool approvals waiting for the user. */
  approvals: number;
  /** The app's own words for its state: `key` says which dot to draw. */
  status: { key: string; text: string };
  /** The main bot's latest reply as written (cut at 400 characters); null for any other bot. */
  lastReply: string | null;
}

/**
 * The chat the user has open in the main window (`workspace.current`; kind "current" in `onChange`, naming the bot
 * shown before and the one shown now). The renderer says so (`chat.shown`); null until it has, or with no chat shown.
 */
export interface CurrentChat {
  /** As in `bots` ("main": the main bot). */
  botId: string;
  /** Its primary head, as in `bots`. */
  engine: Engine;
  /** That head's session (Claude: the session id its log file is named by; Codex: the thread id); null: none started yet. */
  sessionId: string | null;
  /** Every head of the chat and its session, the primary first. */
  heads: { engine: Engine; sessionId: string | null }[];
  /** What the main area shows of it: the chat, the Storage tab, a plugin's tab, or a subagent's run. */
  view: "chat" | "storage" | "tab" | "subagent";
  /** With view "tab": "<plugin>/<view id>"; otherwise null. */
  tab: string | null;
}

/** What `onChange` tells. */
export interface WorkspaceChange { stamp: string; botIds: string[]; kinds: WorkspaceKind[] }
