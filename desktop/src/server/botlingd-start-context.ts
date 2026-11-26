// The state `Botlingd.start` builds up phase by phase, as types only: `StartContext` is what the phases have made so
// far, `Later` is what a closure made in an early phase reads once a later phase has made it.
import type { Core } from "../core/server";
import type { DataDirLock } from "../core/store/data-dir-lock";
import type { BotlingdOptions } from "./botlingd-config";
import type { BotlingdEngine } from "./botlingd-engine";
import type { DbBotStores } from "./botstore";
import type { ContentService } from "./content";
import type { PluginContentRead } from "./content/plugin-read";
import type { BotExports } from "./exports";
import type { fixedIds } from "./fixed-ids";
import type { CoreEngine, IntentRuntime } from "./intents";
import type { LiveChannel } from "./live";
import type { LogHub } from "./log";
import type { PluginAdmin } from "./plugin-admin";
import type { TableFeeds } from "./replica";
import type { PluginHashCache } from "./replica/plugin-rows";
import type { BotlingdPaths, SessionServer } from "./session";
import type { ShellBridge } from "./shell-bridge";
import type { ServerStore } from "./store";
import type { createUtilityHostLauncher } from "./utility-process";

/** What the phases in botlingd-start.ts read of the server itself (`Botlingd` satisfies it). */
export interface StartDaemon {
  readonly token: string;
}

export interface Later<D = StartDaemon> {
  /** Plugin content reads on this server (set by `startSessions`). */
  pluginRead: PluginContentRead | null;
  /** Publishes one `plugin:<name>` row per installed plugin (plus audit rows for bot writes). */
  syncPlugins: (force?: boolean) => Promise<void>;
  /** The server itself, once it exists (the token is read through it). */
  daemon: D | null;
}

/** What `Botlingd.start` has made so far. Each phase takes what it reads and returns what later phases read. */
export interface StartContext<D = StartDaemon> {
  options: BotlingdOptions;
  env: BotlingdOptions["env"];
  paths: BotlingdPaths;
  log: (line: string) => void;
  later: Later<D>;
  lock: DataDirLock;
  store: ServerStore;
  serverId: string;
  ids: ReturnType<typeof fixedIds>;
  hub: LogHub;
  live: LiveChannel;
  exports: BotExports;
  stores: DbBotStores;
  opened: Map<string, string>;
  coreEngine: CoreEngine;
  shell: ShellBridge;
  utilityHost: ReturnType<typeof createUtilityHostLauncher> | null;
  core: Core;
  pendingBotWrites: Map<string, { botId: string; at: number }>;
  engine: BotlingdEngine;
  content: ContentService;
  feeds: TableFeeds;
  runtime: IntentRuntime;
  pluginHashCache: PluginHashCache;
  readInstalledPlugins: () => ReturnType<PluginHashCache["read"]>;
  pluginTimer: NodeJS.Timeout;
  startedAt: number;
  pluginAdmin: PluginAdmin;
  server: SessionServer;
  daemon: D;
}
