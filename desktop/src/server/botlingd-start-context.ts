// The state `Botlingd.start` builds up phase by phase. Each phase returns one named stage (`IdentityStage`, `CoreStage`,
// `RuntimeStage`, `SessionStage`) and takes the stages before it as its parameter, so the types say which phase may read
// which field. `StartContext` is the intersection of all of them. `Later` holds the few values a closure made in an early
// phase reads once a later phase has made it: each slot throws `LateSlotUnsetError` when read before it is set.
import type { AfterListen } from "./botlingd-after-listen";
import type { Core } from "../core/server";
import type { DataDirLock } from "../core/store/data-dir-lock";
import type { WelcomeServer } from "../protocol/messages";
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
import type { Satellite } from "./peer/satellite";
import type { PluginAdmin } from "./plugin-admin";
import type { TableFeeds } from "./replica";
import type { PluginHashCache } from "./replica/plugin-rows";
import type { BotlingdPaths, SessionServer } from "./session";
import type { ShellBridge } from "./shell-bridge";
import type { ServerStore } from "./store";

/** What the phases in botlingd-start.ts read of the server itself (`Botlingd` satisfies it). */
export interface StartDaemon {
  readonly token: string;
}

/** Thrown by `LateSlot.get` when a slot is read before the phase that sets it has run. */
export class LateSlotUnsetError extends Error {
  constructor(readonly slot: string) {
    super(`start-up slot "${slot}" was read before it was set`);
    this.name = "LateSlotUnsetError";
  }
}

/** A value that a later phase sets and a closure from an earlier phase reads (breaks a real start-up cycle). */
export class LateSlot<T> {
  private box: { value: T } | null;
  constructor(readonly name: string, initial?: { value: T }) { this.box = initial ?? null; }
  /** Whether a read now succeeds (a closure that has a defined answer for "not yet" checks this instead of catching). */
  get isSet(): boolean { return this.box !== null; }
  get(): T {
    if (!this.box) throw new LateSlotUnsetError(this.name);
    return this.box.value;
  }
  set(value: T): void { this.box = { value }; }
}

export interface Later<D = StartDaemon> {
  /** Plugin content reads on this server (set by `startSessions`). */
  readonly pluginRead: LateSlot<PluginContentRead>;
  /** Publishes one `plugin:<name>` row per installed plugin (plus audit rows for bot writes). Set by `startContent`;
   *  until then a call does nothing, because `startContent` makes a forced full sync as its first step. */
  readonly syncPlugins: LateSlot<(force?: boolean) => Promise<void>>;
  /** The server itself, once it exists (the token is read through it). */
  readonly daemon: LateSlot<D>;
}

export function makeLater<D = StartDaemon>(): Later<D> {
  return {
    pluginRead: new LateSlot<PluginContentRead>("pluginRead"),
    syncPlugins: new LateSlot<(force?: boolean) => Promise<void>>("syncPlugins", { value: async () => undefined }),
    daemon: new LateSlot<D>("daemon"),
  };
}

/** What exists when the store is open (the data-dir lock is held). */
export interface StoreStage<D = StartDaemon> {
  options: BotlingdOptions;
  env: BotlingdOptions["env"];
  paths: BotlingdPaths;
  log: (line: string) => void;
  later: Later<D>;
  lock: DataDirLock;
  store: ServerStore;
  /**
   * Satellite mode (design P): decided once at start from `satellite.json`; null on a primary. Its `config()` and
   * `peerToken()` read the files again on every call (each hello and peer request).
   */
  satellite: Satellite | null;
  /** Start-up work held until the window has its first view (botlingd-after-listen.ts). */
  afterListen: AfterListen;
}

/** `openIdentity`: the server id and the fixed bot ids. */
export interface IdentityStage {
  serverId: string;
  ids: ReturnType<typeof fixedIds>;
}

/** `startCore`: the log hub, live channel, bot stores, exports, shell bridge, and the Core on them. */
export interface CoreStage {
  hub: LogHub;
  live: LiveChannel;
  exports: BotExports;
  stores: DbBotStores;
  opened: Map<string, string>;
  coreEngine: CoreEngine;
  shell: ShellBridge;
  core: Core;
  pendingBotWrites: Map<string, { botId: string; at: number }>;
  /** R12-wire: the satellites' side of `host` (null: the switch was off at start, or this is a satellite). */
  satelliteWorkers: import("./satellites/workers-source").SatelliteWorkersBridge | null;
}

/** `startRuntime`: the engine over the core, content, feeds and the intent runtime. */
export interface RuntimeStage {
  engine: BotlingdEngine;
  content: ContentService;
  feeds: TableFeeds;
  runtime: IntentRuntime;
  pluginHashCache: PluginHashCache;
  readInstalledPlugins: () => ReturnType<PluginHashCache["read"]>;
  /** R15: this primary's satellites for `welcome.servers` (empty while the switch is off or not loaded yet). */
  satelliteServers: () => readonly WelcomeServer[];
  /** This server's name for `welcome.servers` (settings.json `serverName`, else the host name), chosen at start. */
  serverName: string;
  /** R-wire: one `satellites.wake` (the system resumed); how many supervisors were told (0 when none are loaded). */
  wakeSatellites: () => Promise<number>;
}

/** `startSessions`: the Unix socket session server and the plugin admin. */
export interface SessionStage {
  startedAt: number;
  pluginAdmin: PluginAdmin;
  server: SessionServer;
}

/** What each phase takes: everything the phases before it made. */
export type CoreInput<D = StartDaemon> = StoreStage<D> & IdentityStage;
export type RuntimeInput<D = StartDaemon> = CoreInput<D> & CoreStage;
export type ContentInput<D = StartDaemon> = RuntimeInput<D> & RuntimeStage;

/** What `Botlingd.start` has made once every phase has run. */
export type StartContext<D = StartDaemon> = ContentInput<D> & SessionStage;
