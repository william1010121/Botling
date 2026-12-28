// botlingd, assembled (single-machine): the core running inside the local server process on server.db,
// serving the macOS Botling 3 window and CLI over the local Unix socket.
import { appendFileSync, chmodSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { fromPromise } from "../core/effect/from-promise";
import { runPromise } from "../core/effect/runtime";
import type { Core } from "../core/server";
import { CORE_EXIT_DATA_DIR_IN_USE, DataDirLock, LOCK_CHECK_MS } from "../core/store/data-dir-lock";
import { backupCheckMs, DailyBackups, removeFutureDailyBackups } from "./backup-schedule";
import { BOTLINGD_VERSION, DataDirInUseError, type BotlingdOptions } from "./botlingd-config";
import { makeDaemonLifetime, openIdentity, recoverContent, startContent, startCore, startRuntime, startSessions, type DaemonLifetime } from "./botlingd-start";
import { makeLater, type StartContext, type StoreStage } from "./botlingd-start-context";
import { DbBotStores } from "./botstore";
import { ContentService } from "./content";
import { BotExports } from "./exports";
import { IntentRuntime } from "./intents";
import { LiveChannel } from "./live";
import { LogHub, lostTailRewind } from "./log";
import type { Satellite } from "./peer/satellite";
import { MemorySentinel, memoryLimitBytes } from "./memory-sentinel";
import { serverNotes } from "./notes";
import { NETWORK_STOP_BUDGET_MS, PhaseClock, START_PHASE_LOG_MS } from "./phase-clock";
import { TableFeeds } from "./replica";
import { botlingdPaths, refuse2xData, SessionServer, writeToken, type BotlingdPaths } from "./session";
import { NO_SAFE_STORAGE, ShellBridge, answerSystemQuit } from "./shell-bridge";
import { openServerStore, startBackgroundPrune, type ServerStore } from "./store";

export {
  BOTLINGD_VERSION, DataDirInUseError, mayRunPluginServerPart, PLUGIN_POLL_MS, readPluginAsks, readPluginGrant,
  serverName, storeKeyOf,
} from "./botlingd-config";
export type { BotlingdOptions } from "./botlingd-config";
export { outDirOf } from "./botlingd-setup";
export { MIN_FE_VERSION } from "./botlingd-start";
export { NO_SAFE_STORAGE };

type Ctx = StartContext<Botlingd>;

/** A file's size in bytes, null when it cannot be read (for a log line only). */
const sizeOfFile = (file: string): number | null => {
  try { return statSync(file).size; } catch { return null; }
};

export class Botlingd {
  /** How long the session closes of a stop may take together (a test shortens it). */
  static networkStopBudgetMs = NETWORK_STOP_BUDGET_MS;
  private stopping: Promise<void> | null = null;
  private tokenValue = "";
  private wakeSatellitesNow: () => Promise<number> = async () => 0;

  private constructor(
    readonly paths: BotlingdPaths,
    readonly serverId: string,
    private readonly lock: DataDirLock,
    readonly store: ServerStore,
    readonly hub: LogHub,
    readonly live: LiveChannel,
    readonly exports: BotExports,
    readonly stores: DbBotStores,
    readonly core: Core,
    readonly runtime: IntentRuntime,
    readonly content: ContentService,
    readonly shell: ShellBridge,
    readonly feeds: TableFeeds,
    readonly server: SessionServer,
    private readonly log: (line: string) => void,
    private readonly closeLifetime: () => Promise<void>,
  ) {}

  get token(): string { return this.tokenValue; }

  /** R-wire: the system resumed (main-v3 `powerMonitor` "resume"): one `satellites.wake`; how many supervisors were told. */
  wakeSatellites(): Promise<number> { return this.wakeSatellitesNow(); }

  /** Start retains its lifetime beyond this call. The daemon's own stop policy closes it. */
  static start(options: BotlingdOptions): Promise<Botlingd> {
    return runPromise(Botlingd.startEffect(options));
  }

  private static readonly startEffect = Effect.fn("Botlingd.start")(function* (options: BotlingdOptions) {
    const env = options.env;
    const paths = botlingdPaths(env);
    refuse2xData(paths.dataDir);
    mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
    chmodSync(paths.dataDir, 0o700);
    const logFile = join(paths.dataDir, "botlingd.log");
    const log = options.log ?? ((line: string) => {
      const text = `${new Date().toISOString()} ${line}
`;
      try { appendFileSync(logFile, text, { mode: 0o600 }); } catch { /* the log never stops the server */ }
    });
    const lifetime = yield* makeDaemonLifetime(log, () => Botlingd.networkStopBudgetMs);
    return yield* Botlingd.startWithLifetime({ options, env, paths, log }, lifetime).pipe(
      Effect.onExit((exit) => Exit.isFailure(exit) ? lifetime.close(exit) : Effect.void),
    );
  });

  private static readonly startWithLifetime = Effect.fn("Botlingd.startWithLifetime")(function* (
    { options, env, paths, log }: Pick<Ctx, "options" | "env" | "paths" | "log">,
    lifetime: DaemonLifetime,
  ) {
    const lock = yield* lifetime.acquire("lock", Effect.gen(function* () {
      const lock = new DataDirLock(paths.dataDir, { version: BOTLINGD_VERSION, app: "botlingd" });
      const waitUntil = Date.now() + (options.lockWaitMs ?? 3_000);
      let claim = lock.claim();
      while (!claim.ok && Date.now() < waitUntil) {
        yield* Effect.sleep(200);
        claim = lock.claim();
      }
      if (!claim.ok) return yield* Effect.fail(new DataDirInUseError(paths.dataDir, claim.holder.pid));
      return lock;
    }), "lock", (lock) => lock.release());
    // Satellite mode is decided once, here: a `satellite.json` that is there but broken stops the start (never a primary).
    // Both peer modules load only here, lazily (startup-imports); a primary builds no `Satellite`.
    const { readSatelliteConfig } = yield* fromPromise(() => import("./peer/config"));
    const satelliteConfig = yield* Effect.try({ try: () => readSatelliteConfig(paths.dataDir), catch: (error) => error });
    let satellite: Satellite | null = null;
    if (satelliteConfig) {
      log(`satellite mode: serves primary ${satelliteConfig.primary}, ${satelliteConfig.folders.length} allowed folder(s)`);
      const { Satellite: SatelliteMode } = yield* fromPromise(() => import("./peer/satellite"));
      satellite = new SatelliteMode({ dataDir: paths.dataDir, outDir: options.outDir, log });
    }
    const { observeLoopTiming } = yield* fromPromise(() => import("./loop-timing"));
    yield* lifetime.acquire("loopTiming", fromPromise(async () => observeLoopTiming(log, paths.dataDir)), "loop timing", (stop) => stop());
    const later = makeLater<Botlingd>();
    const clock = new PhaseClock(log, START_PHASE_LOG_MS);
    const began = Date.now();
    const store = yield* clock.measure("start", "open the store",
      lifetime.acquire("store", fromPromise(() => openServerStore(paths.dataDir, {
        compaction: options.compaction === false ? false : { log, ...options.compaction },
        onBatch: ({ ms, queueWaitMs, sqlMs, commitMs, flushMs, ...batch }) => {
          if (ms >= 100 || queueWaitMs >= 100) log(`timing: server.db: writer.batch ${JSON.stringify({
            ...batch, ms: Math.round(ms), queueWaitMs: Math.round(queueWaitMs), sqlMs: Math.round(sqlMs),
            commitMs: Math.round(commitMs), flushMs: Math.round(flushMs),
            // A slow COMMIT is likely a WAL checkpoint: the log's size tells, afterwards.
            ...(commitMs >= 200 ? { walBytes: sizeOfFile(join(paths.dataDir, "server.db-wal")) } : {}),
          })}`);
        },
        onLostTail: lostTailRewind(log),
      })), "store", (store) => store.close()),
    );
    if (satellite) {
      // R10: the satellite's workers (`claude` in the allowed folders, keyed in server.db `peer_workers`), loaded lazily
      // (startup-imports) once the store is open; stopped with the core, before the store closes.
      const attached = satellite;
      const { satelliteWorkers } = yield* fromPromise(() => import("./peer/satellite-claude"));
      const workers = yield* lifetime.acquire("core", fromPromise(async () =>
        satelliteWorkers({ dataDir: paths.dataDir, submit: (command) => store.submit((tx) => command(tx)), env, log })
      ), "satellite workers", (own) => own.close());
      // R11: runs found under way at the last stop become `interrupted` (one `peer:` entry each, never run again) and
      // the worker ledgers are opened again, before the sessions listen (no peer can ask yet).
      yield* fromPromise(() => workers.open(() => attached.config()));
      attached.attachWorkers(workers);
    }
    // Each phase takes the stages before it and returns one named stage; the next object is built from them (no cast).
    const { AfterListen } = yield* fromPromise(() => import("./botlingd-after-listen"));
    const afterListen = new AfterListen(options.deferAfterListen);
    const base: StoreStage<Botlingd> = { options, env, paths, log, later, lock, store, satellite, afterListen };
    const identity = yield* clock.measure("start", "identity", fromPromise(() => openIdentity(base)));
    const withIdentity = { ...base, ...identity };
    const withCore = { ...withIdentity, ...(yield* clock.measure("start", "core", startCore(withIdentity, lifetime))) };
    const runtimeStage = yield* clock.measure("start", "runtime and recovery", startRuntime(withCore, lifetime));
    const withRuntime = { ...withCore, ...runtimeStage };
    yield* clock.measure("start", "content recovery", recoverContent(withRuntime));
    const rest = clock.measure("start", "plugin rows and exports", startContent(withRuntime, lifetime));
    // Built-ins held back by missing or old rows (a first start, the first start after an app update) are written before
    // any front end can ask them (a phone's pin, say): only their rows after an update, the whole sync on a folder never
    // synced (built-in-rows.ts).
    let early: "none" | "built-ins" | "all" = "none";
    if (afterListen.holds) {
      const rows = yield* fromPromise(() => import("./built-in-rows"));
      const current = rows.builtInRowsCurrent(withRuntime);
      if (!current) early = rows.rowsSyncedBefore(withRuntime) ? "built-ins" : "all";
      log(`start: plugin rows: builtInRowsCurrent=${current} early=${early}`);
      if (early === "built-ins") {
        yield* clock.measure("start", "built-in plugin rows", fromPromise(() => rows.syncBuiltInRows(withRuntime)));
      }
      if (early === "all") yield* rest;
    }
    const sessions = yield* clock.measure("start", "sessions", Effect.sync(() => startSessions(withRuntime)));
    const s: Ctx = { ...withRuntime, ...sessions };

    const daemon = new Botlingd(paths, s.serverId, lock, store, s.hub, s.live, s.exports, s.stores,
      s.core, s.runtime, s.content, s.shell, s.feeds, s.server, log, () => runPromise(lifetime.stop));
    later.daemon.set(daemon);
    daemon.tokenValue = writeToken(paths.token);
    daemon.wakeSatellitesNow = s.wakeSatellites;
    yield* clock.measure("start", "listen", Botlingd.listenAll(s, daemon, lifetime, began));
    // The plugin rows and the 2.x exports: the window's first view needs neither (botlingd-after-listen.ts).
    if (!afterListen.holds) yield* rest;
    else {
      // A stop runs what is still held before anything closes (a bot's plugin write keeps its author), but starts no
      // plugin program only to end it.
      let stopping = false;
      yield* lifetime.finalize("afterListen", "held start-up work", () => { stopping = true; return afterListen.now(); });
      afterListen.hold(async () => {
        const plugins = stopping ? undefined : s.core.corePluginWorld.startPlugins();
        if (early !== "all") await runPromise(rest);
        await plugins;
      }, () => s.server.open.length, log);
    }
    return daemon;
  });

  private static readonly listenAll = Effect.fn("Botlingd.listenAll")(function* (
    s: Ctx, daemon: Botlingd, lifetime: DaemonLifetime, began: number,
  ) {
    const { options, env, paths, log, store, serverId, hub, core, server } = s;
    // Register before opening ingress: listen can fail after the socket binds.
    yield* lifetime.acquire("sessions", Effect.succeed(server), "sessions", (server) => server.close());
    yield* fromPromise(() => server.listen());
    yield* lifetime.acquire("lockWatch", Effect.sync(() => daemon.watchLock()), "lock watch", (timer) => clearInterval(timer));
    for (const path of removeFutureDailyBackups(store.backupsDir)) log(`removed a daily backup stamped in the future: ${path}`);
    const schedule = backupCheckMs(env);
    if (schedule) {
      const backups = yield* lifetime.acquire("backups", Effect.sync(() =>
        new DailyBackups({ backupsDir: store.backupsDir, take: () => store.backup("daily"), log, ...schedule })
      ), "daily backups", (backups) => backups.stop());
      backups.start();
    } else log("daily backups are off (the default; BOTLING_SERVER_DAILY_BACKUP=1 turns them on)");
    for (const note of serverNotes(paths.dataDir, hub.reader(), Date.now(), process.platform, schedule !== null)) log(`note (${note.id}): ${note.text}`);
    if (options.compaction !== false) {
      yield* lifetime.acquire("prune", Effect.sync(() =>
        startBackgroundPrune({ log, ...options.compaction, submit: (command, label) => store.submit(command, label), changed: (stream) => hub.committed([stream]) })
      ), "background prune", (prune) => prune.stop().catch(() => undefined));
    }
    if (options.memory !== false) {
      const sentinel = yield* lifetime.acquire("sentinel", Effect.sync(() => new MemorySentinel({
        limitBytes: memoryLimitBytes(env), snapshotDir: join(paths.dataDir, "diagnostics"), log,
        onLimit: options.onMemoryLimit ?? (() => process.kill(process.pid, "SIGTERM")),
        ...options.memory,
      })), "memory sentinel", (sentinel) => sentinel.stop());
      sentinel.start();
    }
    log(`started: server ${serverId}, data ${paths.dataDir}, ${core.botIds().length} bots, pid ${process.pid}, ${Date.now() - began} ms`);
  });

  /** Turns under way now (status): from the effect rows, with the live text length when the live channel has it. */
  runningTurns(): Array<{ botId: string; turnId: string; state: string; startedAt: number | null; chars: number }> {
    return this.hub.reader().prepare("SELECT botId, turnId, state, startedAt FROM effects WHERE kind = 'turn' AND state IN ('queued', 'started') ORDER BY startedAt").all()
      .map((row) => {
        const botId = String(row.botId ?? "");
        const running = this.live.running(botId);
        return {
          botId, turnId: String(row.turnId ?? ""), state: String(row.state), startedAt: row.startedAt == null ? null : Number(row.startedAt),
          chars: running && running.turnId === String(row.turnId) ? running.turnText.length : 0,
        };
      });
  }

  answerSystemQuit(systemEnding: boolean): "kept" | "stop" {
    if (this.stopping) return "stop";
    return answerSystemQuit(this.shell, systemEnding, this.log);
  }

  /** Await this Promise before disposing the app runtime. The runtime runs the finalizers that close the store and release the lock. */
  stop(): Promise<void> {
    this.stopping ??= this.closeLifetime();
    return this.stopping;
  }

  private watchLock(): NodeJS.Timeout {
    return setInterval(() => {
      if (this.lock.owns()) return;
      this.log(`another process now owns ${this.paths.dataDir}; stopping without writing`);
      process.exit(CORE_EXIT_DATA_DIR_IN_USE);
    }, LOCK_CHECK_MS).unref();
  }
}
