// The phases of `Botlingd.start` (single-machine): each takes the `StartContext` of what the earlier phases made and
// returns what later phases read. `Botlingd.start` calls them in order; `assembleDaemon` and `listenAll` stay in
// botlingd.ts because they build and drive the `Botlingd` itself.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { coreProcessOptions, plainHostNode } from "../core/core-process";
import { PhaseMarks } from "../core/phase-marks";
import { Core } from "../core/server";
import { PluginRow } from "../protocol/table-rows";
import { pluginApproved } from "./slots/grant-check";
import { type StreamId } from "../protocol";
import { BOTLINGD_VERSION, mayRunPluginServerPart, PLUGIN_POLL_MS, readPluginAsks, readPluginGrant, SERVER_NAME, storeKeyOf } from "./botlingd-config";
import { BotlingdEngine } from "./botlingd-engine";
import type { StartContext } from "./botlingd-start-context";
import { DbBotStores } from "./botstore";
import { ContentService } from "./content";
import { lineContentRef } from "./content/line-content";
import { PluginContentRead } from "./content/plugin-read";
import { effectCheckpointSink, ensureBot } from "./effects";
import { BotExports } from "./exports";
import { fixedIds } from "./fixed-ids";
import { CoreEngine, IntentRuntime } from "./intents";
import { LiveChannel } from "./live";
import { LogHub } from "./log";
import { PluginAdmin } from "./plugin-admin";
import { pluginCapability } from "./plugin-capability";
import { ownTableStream, readRowBody, TableFeeds } from "./replica";
import { PluginHashCache, reconcilePluginRows } from "./replica/plugin-rows";
import { SessionServer, type SessionHost } from "./session";
import { ShellBridge, appBundleOf } from "./shell-bridge";
import { createUtilityHostLauncher } from "./utility-process";

type Ctx = StartContext;

/** The oldest Botling 3 window this server serves (fe-link compares it without the -suffix). */
export const MIN_FE_VERSION = "3.0.0-m1";

/** Single-machine server identity and fixed bot ids on the opened server.db. */
export async function openIdentity(s: Ctx): Promise<Partial<Ctx>> {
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
export async function startCore(s: Ctx): Promise<Partial<Ctx>> {
  const { options, env, paths, log, later, store, serverId, ids } = s;
  const marks = new PhaseMarks(log, "startCore");
  const hub = new LogHub(store, { serverStreams: true, log });
  const live = new LiveChannel({ sink: effectCheckpointSink(store), onError: (error) => log(`live: ${String((error as Error)?.message ?? error)}`) });
  const exports = new BotExports({
    openReader: () => store.openReader(),
    settled: (botId) => stores.settled(botId),
    onError: (botId, error) => log(`exports of ${botId}: ${String((error as Error)?.message ?? error)}`),
  });
  const stores: DbBotStores = new DbBotStores(store, { onCommitted: (botId, directory) => exports.committed(botId, directory) });
  const opened = new Map<string, string>();
  const coreEngine = new CoreEngine();
  // Installing a developer build (botling.dev): the script waits for this process and reopens the app on these folders.
  const shell = new ShellBridge({
    appDataDir: env.BOTLING_APP_DATA_DIR || null,
    pid: process.pid,
    bundle: appBundleOf(process.execPath, !!options.packaged),
    serverDataDir: paths.dataDir,
    stopServer: () => {
      log("stopping for an install of a developer build (the windows have quit)");
      (options.stopSelf ?? (() => process.kill(process.pid, "SIGTERM")))();
    },
  });
  const { emit, deferTurn } = coreEngine.coreOptions();
  const utilityHost = options.packaged && options.electronUtility
    ? createUtilityHostLauncher({
        ...options.electronUtility,
        utilityScript: join(options.outDir, "host", "host-utility.mjs"),
        ledgerFile: join(paths.dataDir, "core", "children.json"),
        log: (text) => log(`plugin host: ${text}`),
      })
    : null;
  const pluginNode = options.packaged
    ? (utilityHost ? { command: "", launch: utilityHost.launch } : null)
    : plainHostNode(env as NodeJS.ProcessEnv);
  const pendingBotWrites = new Map<string, { botId: string; at: number }>();
  marks.lap("hub, live, exports, stores, shell, utility host");
  const core = new Core({
    phaseLog: log,
    ...coreProcessOptions({
      env: env as NodeJS.ProcessEnv, dataDir: paths.dataDir, outDir: options.outDir, emit, log: (line) => log(`core: ${line}`),
      node: pluginNode, sealer: shell.sealer(), boundSecrets: true, app: shell.appBridge(),
    }),
    deferTurn,
    mainBotId: ids.main,
    maintainerId: ids.maintainer,
    mayRunServerPart: (name, codeHash) => mayRunPluginServerPart(() => hub.reader(), `srv:${serverId}`, name, codeHash),
    separateHosts: true,
    pluginWritten: (name, botId) => { pendingBotWrites.set(name, { botId, at: Date.now() }); void later.syncPlugins(); },
    content: {
      read: async (ref, offset, length) => {
        if (!later.pluginRead) throw new Error("The machine that has this file is not reachable.");
        return later.pluginRead.read(ref, offset, length);
      },
      fetch: async (storageDir, ref) => {
        if (!later.pluginRead) throw new Error("The machine that has this file is not reachable.");
        return later.pluginRead.fetch(storageDir, ref);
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
  });
  marks.lap("new Core");
  coreEngine.bind(core);
  shell.onAttach(() => { void core.reloadPluginSecrets().catch((error) => log(`plugins: ${String((error as Error)?.message ?? error)}`)); });
  marks.lap("bind");
  return { hub, live, exports, stores, opened, coreEngine, shell, utilityHost, core, pendingBotWrites };
}

/** The engine over the core, the content index, own-table feeds, and the intent runtime (recovery at start). */
export async function startRuntime(s: Ctx): Promise<Partial<Ctx>> {
  const { paths, log, later, store, serverId, hub, live, exports, core, coreEngine } = s;
  const marks = new PhaseMarks(log, "startRuntime");
  const engine = new BotlingdEngine(coreEngine, { live, feed: (event) => { void exports.feed(event)?.catch?.(() => undefined); } });
  const content = new ContentService({
    store, dataDir: paths.dataDir, serverId, onCommitted: (streams: StreamId[]) => hub.committed(streams), audit: (text) => log(`content: ${text}`),
  });
  const feeds = new TableFeeds({ reader: () => hub.reader(), ownStream: `srv:${serverId}`, log });
  marks.lap("engine, content, feeds");
  const runtime = new IntentRuntime({
    store, engine, hub, live, log: (line) => log(line), serverEvents: "all", mirrorBotUpdates: true, coalesceMs: 200, content,
    pluginRowsChanged: () => {
      feeds.notify(feeds.ownStream);
      core.pluginGrantsChanged();
    },
    pluginGranted: (name) => core.pluginGranted(name),
    tapHooks: {
      eventSeen: (event) => {
        if (event.type === "plugins.updated") void later.syncPlugins();
      },
    },
    audit: (_tx, event) => log(`audit: ${JSON.stringify(event)}`),
  });
  const pluginHashCache = new PluginHashCache({ dataRoot: join(paths.dataDir, "plugin-data"), bundlesDir: join(paths.dataDir, "plugin-bundles") });
  const readInstalledPlugins = () => pluginHashCache.read(core.plugins.registry.plugins, log);
  marks.lap("intent runtime (built)");
  const report = await runtime.start();
  marks.lap("runtime.start (recovery, core activation)");
  log(`recovery: ${JSON.stringify(report)}`);
  return { engine, content, feeds, runtime, pluginHashCache, readInstalledPlugins };
}

/** One `plugin:<name>` row per installed plugin, kept current (`later.syncPlugins`) with a 60 s poll; then content recovery and 2.x exports. */
export async function startContent(s: Ctx): Promise<Partial<Ctx>> {
  const { log, later, core, runtime, feeds, pendingBotWrites, pluginHashCache, readInstalledPlugins, content, exports, opened } = s;
  let lastPluginsSignature = "";
  let lastPluginsStatSignature: string | null = null;
  let pluginSyncQueue: Promise<void> = Promise.resolve();
  later.syncPlugins = (force = false) => {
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
  };
  const marks = new PhaseMarks(log, "startContent", undefined, 100);
  await later.syncPlugins(true);
  marks.lap("plugin rows");
  const pluginTimer = setInterval(() => { void later.syncPlugins(); }, PLUGIN_POLL_MS);
  pluginTimer.unref?.();
  const recovered = await content.recover();
  marks.lap("content recover (hashes files still preparing)");
  log(`content recovery: ${JSON.stringify(recovered)}`);
  exports.start([...opened.entries()].map(([botId, directory]) => ({ botId, directory })));
  marks.lap("2.x exports compared and rewritten");
  return { pluginTimer };
}

/** Local Unix socket session host and plugin admin / local content reader. */
export async function startSessions(s: Ctx): Promise<Partial<Ctx>> {
  const { options, paths, log, later, store, serverId, hub, live, runtime, engine, content, shell, feeds } = s;
  const startedAt = Date.now();
  const pluginAdmin = new PluginAdmin({ runtime, reader: () => hub.reader(), serverId });
  later.pluginRead = new PluginContentRead({ serverId, service: content });
  const sessionHost: SessionHost = {
    serverId, serverName: SERVER_NAME, startedAt, minFeVersion: MIN_FE_VERSION,
    token: () => later.daemon?.token ?? "",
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
      handle: (op) => op.op === "report.render"
        ? s.core.plugins.renderReportCli(op.args, () => {
          const row = PluginRow.safeParse(readRowBody(hub.reader(), feeds.ownStream, "plugin:botling.report"));
          return row.success && row.data.author !== "builtin" && pluginApproved(row.data) ? row.data.codeHash : null;
        })
        : pluginAdmin.handle(op),
    },
    tables: {
      isOwnTable: (stream) => stream === feeds.ownStream,
      subscribe: (stream, cursor, sink) => feeds.subscribe(stream, cursor, sink),
    },
  };
  const server = new SessionServer(paths.socket, sessionHost, options.session);
  feeds.start();
  return { startedAt, pluginAdmin, server };
}

void BOTLINGD_VERSION;
