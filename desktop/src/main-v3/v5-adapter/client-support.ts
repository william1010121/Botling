import { readFileSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import type { Command, DoctorView, EventEnvelope, PluginsView } from "../../contract";
import type { PilotEvent, PilotInput, PilotLiveFrame, PilotResult } from "../../contract/pilot";
import { NOTE_PLUGIN, type NoteRequest } from "../../contract/pilot-note";
import type { RequestVia } from "../../contract/request-via";
import type { ChatSnapshot } from "../../contract/results";
import type { ChatView } from "../../contract/workspace-view";
import type { DoctorModel } from "../../core/doctor";
import type { SkillsBotRow, SkillsService } from "../../core/skills-service";
import type { Clock } from "../../fe-link/link-types";
import type { BoardComponents } from "./board-components";
import type { LocalStore } from "./local-store";
import type { ProgramData } from "./plugin-data";
import type { PluginCompat } from "./plugin-compat";
import type { PluginPrograms, ProgramMethod, ProgramWorld } from "./plugin-programs";
import type { BuiltinScan } from "./plugins-bridge";
import { isVirtual, type MachineInput, type MachineRow } from "./v5-exclusives";

/** Core v5's events as the client takes them: the change notices, and live frames of running turns. */
export type V5Event = PilotEvent | { type: "live"; frame: PilotLiveFrame };

/** What the client needs of a Core v5 connection: post, files up and down, and its events. */
export interface V5Connection {
  connect(): void;
  post(input: PilotInput): Promise<PilotResult>;
  note?(input: NoteRequest): Promise<PilotResult>;
  noteAsset?(id: string, name: string): Promise<{ ok: true; bytes: Buffer } | { ok: false; status: number }>;
  upload(projectId: string, file: { name: string; mimeType: string; bytes: Buffer }): Promise<PilotResult>;
  download(projectId: string, messageId: number, position: number): Promise<{ ok: true; bytes: Buffer } | { ok: false; status: number }>;
  /** An `html_render` document (GET /api/bots/:id/html-renders/:render); absent: none are read, the cards say so. */
  html?(projectId: string, renderId: string): Promise<{ ok: true; bytes: Buffer } | { ok: false; status: number }>;
  close(): Promise<void>;
  /** The machines it can show and the one it shows (absent: the local machine only). */
  machines?(): { machines: readonly MachineRow[]; active: string };
  /** Shows another machine: only its events come from now on (`Refused` for one it does not know). */
  use?(machineId: string): void;
  addMachine?(input: MachineInput): void;
  removeMachine?(machineId: string): void;
  /** How to restart the app-managed local Core v5 now, or why it cannot be. */
  restartCore?(): (() => Promise<void>) | string;
}

/** Where the window keeps local copies of files (the chat origin serves them by path); content-addressed. */
export interface FileCache { keep(bytes: Buffer, type: string): string }

export interface V5CoreClientOptions {
  onEvent: (envelope: EventEnvelope) => void;
  audit: (entry: string) => void;
  /** Opens the connection; its events go to `emit`. */
  connection: (emit: (event: V5Event) => void) => V5Connection;
  store: LocalStore;
  /** The file cache (null or absent: files of lines cannot be shown, files in the box show no picture). */
  files?: FileCache | null;
  clock?: Clock;
  newEpoch?: () => string;
  newId?: () => string;
  /** How long `changed` notices are merged before the snapshots are read (default 50 ms). */
  mergeMs?: number;
  /** Before Core v5 first answers, how long a snapshot waits for it (default 15 s). */
  firstReadyWaitMs?: number;
  /** "Connecting" / "Offline" show only after this long (default 400 ms). */
  noticeDelayMs?: number;
  /** Most projects whose snapshots are read at start (default 64; the rest when they change). */
  startLimit?: number;
  /** The build's v3 built-in plugins (`readBuiltinPlugins`); absent: none. */
  builtins?: () => BuiltinScan;
  /** v3's machine check (Settings → Doctor), told `changed` as it runs; absent: v3's own `DoctorModel`. */
  doctor?: (changed: (view: DoctorView) => void) => Readonly<Pick<DoctorModel, "view" | "run">>;
  /** v3's Settings → Skills over these bots; absent: `skills.view` says it is not set up. */
  skills?: (bots: () => readonly SkillsBotRow[]) => Readonly<Pick<SkillsService, "readView">>;
  /** Reloads the window's page (the hot update's Reload UI); absent: it is not offered. */
  reloadUi?: () => Promise<boolean>;
  /** The plugin list carries Core v5's own features as virtual plugins (`createV5CoreClient` sets it; tests of other parts leave it out). */
  virtualPlugins?: boolean;
  /** Serves the v3 built-ins' web parts (`plugin-compat.ts`), told `changed` when one failed in the page; absent: none are served. */
  compat?: (changed: () => void, program: PluginPrograms["status"], active: () => boolean, marked: ProgramData["marked"]) => PluginCompat;
  board?: BoardComponents;
  programs?: (world: ProgramWorld, methods: Map<string, ProgramMethod>) => PluginPrograms;
}

/**
 * A virtual plugin's frame, or a v3 built-in's whose web part this window serves (`served`), asking about its own panel, call
 * or command: the only requests made in a plugin's name here.
 */
export function ownRequest(cmd: Command, via: RequestVia, served: (name: string) => boolean = () => false): boolean {
  if (!isVirtual(via.plugin) && !served(via.plugin)) return false;
  if (cmd.type === "plugins.call" || cmd.type === "plugins.panel") return cmd.name === via.plugin;
  if (cmd.type === "plugins.approvalAsk") return via.plugin === NOTE_PLUGIN && cmd.name === via.plugin;
  if (cmd.type === "plugins.command") return cmd.name === via.plugin && cmd.id.startsWith(`${via.plugin}.`);
  return false;
}

export function chatSnapshot(chat: ChatView): ChatSnapshot {
  return {
    botId: chat.botId, messages: chat.messages, running: chat.running, live: chat.live,
    runs: (chat.runs ?? []).map((run) => ({ turnId: run.turnId, messageId: run.messageId, live: run.live, ...(run.head ? { head: run.head } : {}) })),
    heads: null,
    ...(chat.pluginData ? { pluginData: chat.pluginData } : {}),
    ...(chat.history ? { history: chat.history } : {}),
  };
}

/** A file the main process's picker chose: an absolute path to a regular file of at most `limit` bytes. */
export function readPicked(path: string, limit: number): { name: string; bytes: Buffer } {
  if (!isAbsolute(path)) throw new Error("Not a file path.");
  const name = basename(path);
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error(`${name} is not a file.`);
  if (stat.size > limit) throw new Error(`${name} is larger than Core v5 takes (16 MB).`);
  const bytes = readFileSync(path);
  if (bytes.length > limit) throw new Error(`${name} is larger than Core v5 takes (16 MB).`);
  return { name, bytes };
}

export async function runLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++]!);
  });
  await Promise.all(lanes);
}
