// The phases of `Botlingd.start` (single-machine): each takes the stages the earlier phases made and returns its own
// named stage (`IdentityStage`, `CoreStage`, `RuntimeStage`, `SessionStage`; see botlingd-start-context.ts). `Botlingd.start` calls them in order; `assembleDaemon` and `listenAll` stay in
// botlingd.ts because they build and drive the `Botlingd` itself.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { fromPromise } from "../core/effect/from-promise";
import { coreProcessOptions, plainHostNode } from "../core/core-process";
import { PhaseMarks } from "../core/phase-marks";
import { Core } from "../core/server";
import { whiteboardApproval } from "./whiteboard-approval";
import type { Command } from "../contract";
import { type StreamId } from "../protocol";
import { folderHash } from "../core/plugins/catalog";
import { BOTLINGD_VERSION, chooseServerName, lazyLoad, mayRunPluginServerPart, PLUGIN_POLL_MS, readPluginAsks, readPluginGrant, satellitesAtStart, storeKeyOf } from "./botlingd-config";
import { BotlingdEngine } from "./botlingd-engine";
import type { ContentInput, CoreInput, CoreStage, IdentityStage, RuntimeInput, RuntimeStage, SessionStage, StoreStage } from "./botlingd-start-context";
import { DbBotStores } from "./botstore";
import { ContentService } from "./content";
import { lineContentRef } from "./content/line-content";
import { PluginContentRead } from "./content/plugin-read";
import { effectCheckpointSink, ensureBot } from "./effects";
import { BotExports, botExportCallbacks } from "./exports";
import { fixedIds } from "./fixed-ids";
import { CoreEngine, IntentRuntime } from "./intents";
import { LiveChannel } from "./live";
import { LogHub } from "./log";
import { PhaseClock, START_PHASE_LOG_MS, withinBudgetEffect } from "./phase-clock";
import { PluginAdmin } from "./plugin-admin";
import { pluginCapability } from "./plugin-capability";
import { ownTableStream, TableFeeds } from "./replica";
import { PluginHashCache, reconcilePluginRows } from "./replica/plugin-rows";
import { seedCommonSkills } from "./seed-common-skills";
import { errorText, SessionServer, type SessionHost } from "./session";
import { ShellBridge, appBundleOf } from "./shell-bridge";
import { createUtilityHostLauncher } from "./utility-process";

// Stop producers and ingress before the core emits its final events. Keep the writer and lock until all drains finish.
// Startup interleaves these resources, so a single LIFO finalizer stack would close them in the wrong order.
const STOP_ORDER = [
  "afterListen", "lockWatch", "sentinel", "prune", "pluginPoll", "networkBudget", "backups", "sessions", "feeds", "shell",
  "core", "utilityHost", "events", "runtime", "content", "botDurability", "botStores", "exports", "readers",
  "store", "loopTiming", "lock",
] as const;
type StopStage = typeof STOP_ORDER[number];

export const makeDaemonLifetime = Effect.fn("Botlingd.makeLifetime")(function* (log: StoreStage["log"], networkBudgetMs: () => number) {
  const scope = yield* Scope.make();
  const stages = new Map<StopStage, Scope.Scope>();
  for (const stage of [...STOP_ORDER].reverse()) stages.set(stage, yield* Scope.fork(scope));

  const clock = new PhaseClock(log);
  const failures: unknown[] = [];
  let until = 0;
  // Preserve the shared budget: it starts after the background prune drains and includes waiting for backups.
  yield* Scope.addFinalizer(stages.get("networkBudget")!, Effect.sync(() => {
    until = Date.now() + networkBudgetMs();
  }));
  const release = <A, E>(label: string, effect: Effect.Effect<A, E>) =>
    clock.measure("stop", label, effect).pipe(Effect.catchCause((cause) => Effect.sync(() => {
      const error = Cause.squash(cause);
      failures.push(error);
      try { log(`stop: ${label}: ${String((error as Error)?.message ?? error)}`); } catch { /* logging must not interrupt cleanup */ }
    })));
  const acquire = <A, E, R>(stage: StopStage, make: Effect.Effect<A, E, R>, label: string, close: (resource: A) => unknown) =>
    Effect.acquireRelease(make, (resource) => release(label, stage === "sessions"
      ? withinBudgetEffect(until, label, () => close(resource), log, Date.now, (error) => { failures.push(error); })
      : fromPromise(async () => close(resource)))).pipe(Scope.provide(stages.get(stage)!));
  const finalize = (stage: StopStage, label: string, close: () => unknown) =>
    Scope.addFinalizer(stages.get(stage)!, release(label, fromPromise(async () => close())));

  const close = (exit: Exit.Exit<unknown, unknown>) => Scope.close(scope, exit);
  const stop = Effect.gen(function* () {
    yield* close(Exit.void);
    // A detached session close can report later. Only failures observed so far can affect the settled stop result.
    log(`stopped${failures.length ? ` with ${failures.length} failure(s)` : ""}`);
    if (failures.length) return yield* Effect.fail(failures[0]);
  });
  return { acquire, finalize, close, stop };
});

export type DaemonLifetime = Effect.Success<ReturnType<typeof makeDaemonLifetime>>;

/** The oldest Botling 3 window this server serves (fe-link compares it without the -suffix). */
export const MIN_FE_VERSION = "3.0.0-m1";

/** Single-machine server identity and fixed bot ids on the opened server.db. */
export async function openIdentity(s: StoreStage): Promise<IdentityStage> {
  const { store, log } = s;
  const hadFixedIds = store.meta("ids.main") !== undefined;
  const { serverId, created } = await store.submit((tx) => {
    const readMeta = (key: string) => {
      const row = tx.prepare("SELECT value FROM meta WHERE key = ?").get(key);
      return row ? String(row.value) : undefined;
    };
    const existingServerId = readMeta("serverId");
    const existingMemberId = readMeta("memberId");
    const hasStreams = Boolean(tx.prepare("SELECT 1 FROM streams LIMIT 1").get());
    const isNew = !hadFixedIds && existingMemberId === undefined && !hasStreams;
    let id = existingServerId;
    if (!id) {
      id = `srv-${randomUUID()}`;
      tx.prepare("INSERT INTO meta (key, value) VALUES ('serverId', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(id);
    }
    return { serverId: id, created: isNew };
  });
  const ids = await store.submit((tx) => fixedIds(tx, { created }));
  if (!ids.minted && !hadFixedIds) {
    log("ids: this data folder keeps the 2.x ids for its main bot and Maintainer (made before Botling 3 M5); a new folder gets its own.");
  }
  log(`identity: server ${serverId}${created ? " (new)" : ""}`);
  return { serverId, ids };
}

/** The log hub, live channel, bots' stores and exports, shell bridge, and Core on them (plugins through the Node plugin host). */
export const startCore = Effect.fn("Botlingd.startCore")(function* (s: CoreInput, lifetime: DaemonLifetime) {
  const { options, env, paths, log, later, store, serverId, ids, satellite } = s;
  const marks = new PhaseMarks(log, "startCore");
  if (env.BOTLING_CHAT_REBUILD_SHADOW === "1") {
    const clock = new PhaseClock(log, START_PHASE_LOG_MS);
    yield* clock.measure("start", "chat rebuild shadow", fromPromise(async () => {
      try {
        const { inspectChatRebuild } = await import("./botstore/chat-rebuild");
        const counts = inspectChatRebuild(() => store.openReader());
        log(`chat rebuild shadow: ${JSON.stringify(counts)}`);
      } catch {
        // Keep the compatibility startup path and suppress errors that may include stored values.
        log('chat rebuild shadow: {"failed":1}');
      }
    }));
  }
  yield* fromPromise(() => seedCommonSkills(s));
  const hub = yield* lifetime.acquire("readers", Effect.sync(() => new LogHub(store, { serverStreams: true, log })), "log hub", (hub) => hub.close());
  const live = yield* lifetime.acquire("readers", Effect.sync(() => new LiveChannel({
    sink: effectCheckpointSink(store), onError: (error) => log(`live: ${String((error as Error)?.message ?? error)}`),
  })), "live channel", (live) => live.close());
  const exports = yield* lifetime.acquire("exports", Effect.sync(() => new BotExports({
    openReader: () => store.openReader(),
    settled: (botId) => stores.settled(botId),
    onError: (botId, error) => log(`exports of ${botId}: ${String((error as Error)?.message ?? error)}`),
  })), "exports", (exports) => exports.close());
  const opened = new Map<string, string>();
  const stores: DbBotStores = yield* lifetime.acquire("botStores", Effect.sync(() => new DbBotStores(store, botExportCallbacks(opened, exports))), "bot stores", (stores) => stores.close());
  yield* lifetime.finalize("botDurability", "bot stores", () => stores.durable());
  const coreEngine = new CoreEngine({ dataDir: paths.dataDir, log: (line) => log(line) });
  // Installing a developer build (botling.dev): the script waits for this process and reopens the app on these folders.
  const shell = yield* lifetime.acquire("shell", Effect.sync(() => new ShellBridge({
    appDataDir: env.BOTLING_APP_DATA_DIR || null,
    pid: process.pid,
    bundle: appBundleOf(process.execPath, !!options.packaged),
    serverDataDir: paths.dataDir,
    stopServer: () => {
      log("stopping for an install of a developer build (the windows have quit)");
      (options.stopSelf ?? (() => process.kill(process.pid, "SIGTERM")))();
    },
  })), "shell", (shell) => shell.close());
  const { emit, deferTurn } = coreEngine.coreOptions();
  const electronUtility = options.electronUtility;
  const utilityHost = options.packaged && electronUtility
    ? yield* lifetime.acquire("utilityHost", Effect.sync(() => createUtilityHostLauncher({
        ...electronUtility,
        utilityScript: join(options.outDir, "host", "host-utility.mjs"),
        ledgerFile: join(paths.dataDir, "core", "children.json"),
        log: (text) => log(`plugin host: ${text}`),
      })), "plugin host utility", (host) => host.shutdown())
    : null;
  const pluginNode = options.packaged
    ? (utilityHost ? { command: "", launch: utilityHost.launch } : null)
    : plainHostNode(env as NodeJS.ProcessEnv);
  const pendingBotWrites = new Map<string, { botId: string; at: number }>();
  // R12-wire: workers on satellites (`host`), only on a primary whose switch is on at start (loaded lazily; off: never
  // loaded, so a switch turned on later takes workers from the next start). The bots' worker cores ask it while built.
  const satelliteWorkers = satellite !== null ? null : yield* fromPromise(async () => {
    const [{ readSettings, satellitesSwitchOn }, { Layout }] = await Promise.all([import("../core/settings"), import("../core/store/workspace")]);
    if (!satellitesSwitchOn(readSettings(Layout.settings(paths.dataDir)))) return null;
    const { SatelliteWorkersBridge } = await import("./satellites/workers-source");
    return new SatelliteWorkersBridge({ serverId, log: (line) => log(`satellite workers: ${line}`) });
  });
  marks.lap("hub, live, exports, stores, shell, utility host");
  const core = yield* lifetime.acquire("core", Effect.sync(() => new Core({
    phaseLog: log,
    ...coreProcessOptions({
      env: env as NodeJS.ProcessEnv, dataDir: paths.dataDir, outDir: options.outDir, emit, log: (line) => log(`core: ${line}`),
      node: pluginNode, sealer: shell.sealer(), boundSecrets: true, app: shell.appBridge(),
      ...(options.packaged && process.resourcesPath ? { resourcesDir: process.resourcesPath } : {}),
    }),
    // Satellite mode: no routine clock and no quiet-run reminders, so no head starts by itself (design P).
    ...(satellite?.coreOptions() ?? {}),
    deferTurn,
    ...(satelliteWorkers ? { satelliteWorkers } : {}),
    mainBotId: ids.main,
    maintainerId: ids.maintainer,
    mayRunServerPart: (name, codeHash) => mayRunPluginServerPart(() => hub.reader(), `srv:${serverId}`, name, codeHash),
    whiteboardApproval: () => whiteboardApproval(hub.reader(), `srv:${serverId}`),
    separateHosts: true,
    pluginWritten: (name, botId) => { pendingBotWrites.set(name, { botId, at: Date.now() }); void later.syncPlugins.get()(); },
    content: {
      read: async (ref, offset, length) => {
        if (!later.pluginRead.isSet) throw new Error("The machine that has this file is not reachable.");
        return later.pluginRead.get().read(ref, offset, length);
      },
      fetch: async (storageDir, ref) => {
        if (!later.pluginRead.isSet) throw new Error("The machine that has this file is not reachable.");
        return later.pluginRead.get().fetch(storageDir, ref);
      },
    },
    lineContent: (botId, messageId, link) => lineContentRef(hub.reader(), serverId, botId, messageId, link),
    pluginGrant: (name) => readPluginGrant(hub.reader(), serverId, name),
    pluginAsks: (name) => readPluginAsks(hub.reader(), serverId, name),
    pluginCapability: (name, capability) => pluginCapability(() => hub.reader(), serverId, name, capability),
    botStore: (directory) => {
      const key = storeKeyOf(paths.dataDir, directory, ids.main);
      opened.set(key, directory);
      return stores.open(key, directory);
    },
  })), "core", (core) => core.shutdown());
  marks.lap("new Core");
  coreEngine.bind(core);
  shell.onAttach(() => { void core.reloadPluginSecrets().catch((error) => log(`plugins: ${String((error as Error)?.message ?? error)}`)); });
  marks.lap("bind");
  const stage: CoreStage = { hub, live, exports, stores, opened, coreEngine, shell, core, pendingBotWrites, satelliteWorkers };
  return stage;
});

/** The engine over the core, the content index, own-table feeds, and the intent runtime (recovery at start). */
export const startRuntime = Effect.fn("Botlingd.startRuntime")(function* (s: RuntimeInput, lifetime: DaemonLifetime) {
  const { paths, log, later, store, serverId, hub, live, exports, core, coreEngine, satelliteWorkers } = s;
  const marks = new PhaseMarks(log, "startRuntime");
  // R04: `satellites.*` are botlingd's own (server.db), loaded on the first one (or at start when the experimental
  // switch is on or an earlier run left `server:` rows, R15: `welcome.servers` and the `server:` rows); every other
  // command goes to the core. A load that fails (the import, or the registry it opens) is tried again by the next
  // command, not kept (review R04).
  let satellitesLoaded: import("./satellites").SatelliteCommands | null = null;
  let satellitesClosed = false;
  const loadSatellites = lazyLoad(() => import("./satellites").then(({ satelliteCommands, satelliteBundleDir, satellitePeerLink, PeerCursorStore }) => {
    const own = satelliteCommands({
      dataDir: paths.dataDir, store, reader: () => hub.reader(), log,
      ownTable: { stream: `srv:${serverId}`, rowsWritten: () => feeds.notify(feeds.ownStream) },
      // R-ship: `satellites.setup` installs this build's bundle (Resources/satellite packaged, out/satellite in a
      // checkout) over the satellite's own SSH master, as the satellite of this server. R12-wire: the bots' ledger rows
      // on the satellite before an upgrade restart; without the bridge (switch off at start) they are unknown (null).
      setup: {
        bundleDir: satelliteBundleDir({ packaged: !!s.options.packaged, resourcesPath: process.resourcesPath, outDir: s.options.outDir }),
        primary: serverId,
        ledgerRows: (id: string) => satelliteWorkers?.ledgerRows(id) ?? null,
      },
      // R12-wire: links (made by R-wire's reconcile) carry the `peer:` entries to the bots' satellite adapters; a
      // removed satellite's runs end `gone`. Without the bridge (switch off at start) no link is made.
      ...(satelliteWorkers ? {
        removed: (id: string) => satelliteWorkers.removed(id),
        peerLink: satellitePeerLink({
          serverId, version: BOTLINGD_VERSION, sink: satelliteWorkers.routing, log,
          cursors: new PeerCursorStore({ submit: (command) => store.submit((tx) => command(tx)), now: () => Date.now() }),
        }),
      } : {}),
    });
    satelliteWorkers?.attach(own);
    satellitesLoaded = own;
    if (satellitesClosed) void own.close();
    // R-wire: supervisors (and links) follow the switch and the registry from now on; nothing spawns with the switch off.
    else if (s.satellite === null) own.watch();
    return own;
  }));
  satelliteWorkers?.loader(loadSatellites);
  const serverRun = (cmd: Command): Promise<unknown> | undefined => {
    if (!cmd.type.startsWith("satellites.")) return undefined;
    return loadSatellites().then((own) => own.run(cmd));
  };
  // R-wire: every link and SSH master ends with botlingd (CS-15: the close waits for each group to be confirmed gone;
  // one that is not is logged, and the next start's supervisors ask the control socket before any new master).
  yield* lifetime.finalize("pluginPoll", "satellite servers", () => { satellitesClosed = true; return satellitesLoaded?.close(); });
  const engine = new BotlingdEngine(coreEngine, { live, feed: (event) => { void exports.feed(event)?.catch?.(() => undefined); }, componentSaving: (botId) => exports.hurry(botId), serverRun });
  const content = yield* lifetime.acquire("content", Effect.sync(() => new ContentService({
    store, dataDir: paths.dataDir, serverId, onCommitted: (streams: StreamId[]) => hub.committed(streams), audit: (text) => log(`content: ${text}`),
  })), "content", (content) => content.close());
  const feeds = yield* lifetime.acquire("feeds", Effect.sync(() => new TableFeeds({
    reader: () => hub.reader(), ownStream: `srv:${serverId}`, log,
  })), "table feeds", (feeds) => feeds.close());
  marks.lap("engine, content, feeds");
  const runtime = yield* lifetime.acquire("runtime", Effect.sync(() => new IntentRuntime({
    store, engine, hub, live, log: (line) => log(line), serverEvents: "all", mirrorBotUpdates: true, coalesceMs: 200, content,
    pluginRowsChanged: () => {
      feeds.notify(feeds.ownStream);
      core.pluginGrantsChanged();
    },
    pluginGranted: (name) => core.pluginGranted(name),
    tapHooks: {
      eventSeen: (event) => {
        if (event.type === "plugins.updated") void later.syncPlugins.get()();
      },
    },
    audit: (_tx, event) => log(`audit: ${JSON.stringify(event)}`),
  })), "runtime", (runtime) => runtime.close());
  yield* lifetime.finalize("events", "events", () => runtime.scope.submit(() => undefined));
  const pluginHashCache = new PluginHashCache({ dataRoot: join(paths.dataDir, "plugin-data"), bundlesDir: join(paths.dataDir, "plugin-bundles") });
  const readInstalledPlugins = () => pluginHashCache.read(core.plugins.registry.plugins, log);
  marks.lap("intent runtime (built)");
  const report = yield* fromPromise(() => runtime.start());
  marks.lap("runtime.start (recovery, core activation)");
  log(`recovery: ${JSON.stringify(report)}`);
  // R12-wire: the bots are up and every satellite adapter bound (its runs taken up again): entries are taken from now on.
  satelliteWorkers?.open();
  // R15: settings.json once (core/settings is loaded with the core already; the import stays lazy for startup-imports):
  // the name this server gives itself, and whether a primary lists its satellites from the first attach (or deletes the
  // `server:` rows an earlier run left, CS-19).
  const settings = yield* fromPromise(async () => {
    const [{ readSettings, satellitesSwitchOn }, { Layout }] = await Promise.all([import("../core/settings"), import("../core/store/workspace")]);
    const raw = readSettings(Layout.settings(paths.dataDir));
    return { raw, satellitesOn: satellitesSwitchOn(raw) };
  });
  const serverName = chooseServerName(settings.raw);
  if (satellitesAtStart({ satellite: s.satellite !== null, switchOn: settings.satellitesOn, reader: hub.reader(), ownStream: feeds.ownStream })) {
    void loadSatellites().catch((error: unknown) => log(`satellites: ${errorText(error)}`));
  }
  const satelliteServers = () => satellitesLoaded?.servers.entries() ?? [];
  // R-wire: the system's resume (main-v3 `powerMonitor`) as one `satellites.wake`; nothing loaded, nothing to wake.
  const wakeSatellites = async (): Promise<number> => {
    const own = satellitesLoaded;
    if (!own || satellitesClosed) return 0;
    const result = await own.run({ type: "satellites.wake" }) as { told: number };
    return result.told;
  };
  const stage: RuntimeStage = { engine, content, feeds, runtime, pluginHashCache, readInstalledPlugins, satelliteServers, serverName, wakeSatellites };
  return stage;
});

/** The one-time move off kept copies (content/no-pins.ts). Before the sessions listen: no front end reads a row first. */
export const recoverContent = Effect.fn("Botlingd.recoverContent")(function* (s: ContentInput) {
  const marks = new PhaseMarks(s.log, "recoverContent", undefined, 100);
  const recovered = yield* fromPromise(() => s.content.recover());
  marks.lap("content recover (rows moved off kept copies)");
  // The kept copies are removed in the background; the audit line `content: no-pins: removed …` says what was freed.
  s.log(`content recovery: ${JSON.stringify({ converted: recovered.converted, gone: recovered.gone })}`);
});

/**
 * Whether the last run's rows let every shipped built-in's program part run. No on a first start and on the first start
 * after an app update: until the first sync, `botling.board` and the others are held back, so that start does not hold it.
 */
export function builtInRowsCurrent(s: ContentInput): boolean {
  const reader = () => s.hub.reader();
  return s.core.plugins.registry.plugins.every((plugin) => {
    if (!plugin.builtIn) return true;
    try {
      return mayRunPluginServerPart(reader, `srv:${s.serverId}`, plugin.manifest.name, folderHash(plugin.folder));
    } catch {
      return false;
    }
  });
}

/**
 * One `plugin:<name>` row per installed plugin, kept current (`later.syncPlugins`) with a 60 s poll; then the 2.x exports.
 * Runs after the sessions listen (botlingd-after-listen.ts) when `builtInRowsCurrent`: until it has, the rows are the last
 * run's, so a plugin whose files changed since is still asked about by its old hash, and `syncPlugins` calls do nothing (the
 * first sync is full).
 */
export const startContent = Effect.fn("Botlingd.startContent")(function* (s: ContentInput, lifetime: DaemonLifetime) {
  const { log, later, core, runtime, feeds, pendingBotWrites, pluginHashCache, readInstalledPlugins, exports, opened } = s;
  let lastPluginsSignature = "";
  let lastPluginsStatSignature: string | null = null;
  let pluginSyncQueue: Promise<void> = Promise.resolve();
  later.syncPlugins.set((force = false) => {
    pluginSyncQueue = pluginSyncQueue.then(async () => {
      const botWrites = pendingBotWrites.size ? new Map(pendingBotWrites) : null;
      const statSig = pluginHashCache.statSignature(core.plugins.registry.plugins);
      if (!force && !botWrites && statSig !== null && statSig === lastPluginsStatSignature) return;
      const installed = readInstalledPlugins().map((plugin) => {
        const write = botWrites?.get(plugin.name);
        return write ? { ...plugin, author: "bot" as const, writtenBy: write } : plugin;
      });
      const signature = JSON.stringify(installed);
      if (!force && !botWrites && signature === lastPluginsSignature) {
        lastPluginsStatSignature = statSig;
        return;
      }
      await runtime.scope.submit((tx) => {
        const stream = ownTableStream(tx);
        let touched = false;
        reconcilePluginRows(tx, stream, installed, Date.now(), { log, trust: "migrate", onWritten: () => { touched = true; } });
        if (touched) {
          runtime.scope.afterCommit(() => core.pluginGrantsChanged());
          runtime.scope.afterCommit(() => feeds.notify(feeds.ownStream));
        }
      });
      if (botWrites) {
        for (const [name, write] of botWrites) {
          if (pendingBotWrites.get(name) === write) pendingBotWrites.delete(name);
        }
      }
      lastPluginsSignature = signature;
      lastPluginsStatSignature = statSig;
    }).catch((error) => { log(`plugin rows: ${String((error as Error)?.message ?? error)}`); });
    return pluginSyncQueue;
  });
  const marks = new PhaseMarks(log, "startContent", undefined, 100);
  yield* fromPromise(() => later.syncPlugins.get()(true));
  marks.lap("plugin rows");
  yield* lifetime.acquire("pluginPoll", Effect.sync(() =>
    setInterval(() => { void later.syncPlugins.get()(); }, PLUGIN_POLL_MS).unref()
  ), "plugin poll", (timer) => clearInterval(timer));
  exports.start([...opened.entries()].map(([botId, directory]) => ({ botId, directory })));
  marks.lap("2.x exports compared and rewritten");
});

/** Local Unix socket session host and plugin admin / local content reader. */
export function startSessions(s: ContentInput): SessionStage {
  const { options, paths, log, later, store, serverId, hub, live, runtime, engine, content, shell, feeds, satellite, afterListen } = s;
  const startedAt = Date.now();
  const pluginAdmin = new PluginAdmin({ runtime, reader: () => hub.reader(), serverId });
  later.pluginRead.set(new PluginContentRead({ serverId, service: content }));
  const sessionHost: SessionHost = {
    serverId, serverName: s.serverName, startedAt, minFeVersion: MIN_FE_VERSION,
    satelliteServers: s.satelliteServers,
    token: () => later.daemon.isSet ? later.daemon.get().token : "",
    hub, live, runtime, engine, content, shell,
    nextFor: (origin, originEpoch) => {
      const next: Record<string, number> = {};
      for (const row of hub.reader().prepare("SELECT target, next FROM slots WHERE origin = ? AND originEpoch = ?").all(origin, originEpoch)) next[String(row.target)] = Number(row.next);
      return next;
    },
    ensureBotStream: async (botId) => {
      if (!engine.hasBot(botId)) return false;
      await store.submit((tx) => { ensureBot(tx, botId); });
      return true;
    },
    log,
    admin: {
      // Held start-up work first (the plugin rows' first sync): the admin reads and writes those rows.
      handle: (op) => afterListen.now().then(() => pluginAdmin.handle(op)),
    },
    tables: {
      isOwnTable: (stream) => stream === feeds.ownStream,
      subscribe: (stream, cursor, sink) => feeds.subscribe(stream, cursor, sink),
    },
    // Satellite mode: peer hellos with `peer.token` and the peer request dispatcher. A primary has none and refuses both.
    satellite,
    viewSent: () => afterListen.viewSent(),
    pluginRows: () => afterListen.now(),
  };
  const server = new SessionServer(paths.socket, sessionHost, options.session);
  feeds.start();
  return { startedAt, pluginAdmin, server };
}
