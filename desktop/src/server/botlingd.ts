// botlingd, assembled (single-machine): the core running inside the local server process on server.db,
// serving the macOS Botling 3 window and CLI over the local Unix socket.
import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Core } from "../core/server";
import { CORE_EXIT_DATA_DIR_IN_USE, DataDirLock, LOCK_CHECK_MS } from "../core/store/data-dir-lock";
import { backupCheckMs, DailyBackups, removeFutureDailyBackups } from "./backup-schedule";
import { BOTLINGD_VERSION, DataDirInUseError, type BotlingdOptions } from "./botlingd-config";
import { openIdentity, startContent, startCore, startRuntime, startSessions } from "./botlingd-start";
import type { Later, StartContext } from "./botlingd-start-context";
import { DbBotStores } from "./botstore";
import { ContentService } from "./content";
import { BotExports } from "./exports";
import { IntentRuntime } from "./intents";
import { LiveChannel } from "./live";
import { LogHub, lostTailRewind } from "./log";
import { MemorySentinel, memoryLimitBytes } from "./memory-sentinel";
import { serverNotes } from "./notes";
import { NETWORK_STOP_BUDGET_MS, PhaseClock, START_PHASE_LOG_MS, withinBudget } from "./phase-clock";
import { TableFeeds } from "./replica";
import { botlingdPaths, refuse2xData, SessionServer, writeToken, type BotlingdPaths } from "./session";
import { NO_SAFE_STORAGE, ShellBridge, answerSystemQuit } from "./shell-bridge";
import { openServerStore, startBackgroundPrune, type BackgroundPrune, type ServerStore } from "./store";

export {
  BOTLINGD_VERSION, DataDirInUseError, mayRunPluginServerPart, PLUGIN_POLL_MS, readPluginAsks, readPluginGrant,
  SERVER_NAME, storeKeyOf,
} from "./botlingd-config";
export type { BotlingdOptions } from "./botlingd-config";
export { outDirOf } from "./botlingd-setup";
export { MIN_FE_VERSION } from "./botlingd-start";
export { NO_SAFE_STORAGE };

type Ctx = StartContext<Botlingd>;

export class Botlingd {
  /** How long the session closes of a stop may take together (a test shortens it). */
  static networkStopBudgetMs = NETWORK_STOP_BUDGET_MS;
  private stopping: Promise<void> | null = null;
  private lockTimer: NodeJS.Timeout | null = null;
  private prune: BackgroundPrune | null = null;
  private sentinel: MemorySentinel | null = null;
  private pluginTimer: NodeJS.Timeout | null = null;
  private tokenValue = "";
  private backups: DailyBackups | null = null;
  private utilityHostShutdown: (() => Promise<void>) | null = null;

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
  ) {}

  get token(): string { return this.tokenValue; }

  /** Starts botlingd: the phases in order (botlingd-start.ts, then assembleDaemon and listenAll). */
  static async start(options: BotlingdOptions): Promise<Botlingd> {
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
    const lock = new DataDirLock(paths.dataDir, { version: BOTLINGD_VERSION, app: "botlingd" });
    const waitUntil = Date.now() + (options.lockWaitMs ?? 3_000);
    let claim = lock.claim();
    while (!claim.ok && Date.now() < waitUntil) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      claim = lock.claim();
    }
    if (!claim.ok) throw new DataDirInUseError(paths.dataDir, claim.holder.pid);
    const later = {
      pluginRead: null, syncPlugins: async () => undefined, daemon: null,
    } as Later<Botlingd>;

    let store: ServerStore | null = null;
    try {
      const clock = new PhaseClock(log, START_PHASE_LOG_MS);
      const began = Date.now();
      store = await clock.time("start", "open the store", () => openServerStore(paths.dataDir, {
        compaction: options.compaction === false ? false : { log, ...options.compaction },
        onBatch: (info) => { if (info.ms >= 100) log(`timing: server.db: batch of ${info.size} command(s) ${Math.round(info.ms)} ms${info.flushMs ? ` (flush ${Math.round(info.flushMs)} ms)` : ""}`); },
        onLostTail: lostTailRewind(log),
      }));
      const s = { options, env, paths, log, later, lock, store } as Ctx;
      Object.assign(s, await clock.time("start", "identity", () => openIdentity(s)));
      Object.assign(s, await clock.time("start", "core", () => startCore(s)));
      Object.assign(s, await clock.time("start", "runtime and recovery", () => startRuntime(s)));
      Object.assign(s, await clock.time("start", "plugin rows and content", () => startContent(s)));
      Object.assign(s, await clock.time("start", "sessions", () => startSessions(s)));
      Object.assign(s, await Botlingd.assembleDaemon(s));
      await clock.time("start", "listen", () => Botlingd.listenAll(s, began));
      return s.daemon;
    } catch (error) {
      await store?.close().catch(() => undefined);
      lock.release();
      throw error;
    }
  }

  private static async assembleDaemon(s: Ctx): Promise<Partial<Ctx>> {
    const { paths, log, later, lock, store, serverId, hub, live, exports, stores, core, runtime, content, shell, feeds, server, pluginTimer, utilityHost } = s;
    const daemon = new Botlingd(paths, serverId, lock, store, hub, live, exports, stores, core, runtime, content, shell, feeds, server, log);
    later.daemon = daemon;
    daemon.pluginTimer = pluginTimer;
    daemon.utilityHostShutdown = utilityHost?.shutdown ?? null;
    daemon.tokenValue = writeToken(paths.token);
    return { daemon };
  }

  private static async listenAll(s: Ctx, began: number): Promise<void> {
    const { options, env, paths, log, store, serverId, hub, core, server, daemon } = s;
    await server.listen();
    daemon.watchLock();
    for (const path of removeFutureDailyBackups(store.backupsDir)) log(`removed a daily backup stamped in the future: ${path}`);
    const schedule = backupCheckMs(env);
    if (schedule) {
      daemon.backups = new DailyBackups({ backupsDir: store.backupsDir, take: () => store.backup("daily"), log, ...schedule });
      daemon.backups.start();
    } else log("daily backups are off (the default; BOTLING_SERVER_DAILY_BACKUP=1 turns them on)");
    for (const note of serverNotes(paths.dataDir, hub.reader(), Date.now(), process.platform, schedule !== null)) log(`note (${note.id}): ${note.text}`);
    if (options.compaction !== false) daemon.prune = startBackgroundPrune({ log, ...options.compaction, submit: (command) => store.submit(command), changed: (stream) => hub.committed([stream]) });
    if (options.memory !== false) {
      const sentinel = new MemorySentinel({
        limitBytes: memoryLimitBytes(env), snapshotDir: join(paths.dataDir, "diagnostics"), log,
        onLimit: options.onMemoryLimit ?? (() => process.kill(process.pid, "SIGTERM")),
        ...options.memory,
      });
      sentinel.start();
      daemon.sentinel = sentinel;
    }
    log(`started: server ${serverId}, data ${paths.dataDir}, ${core.botIds().length} bots, pid ${process.pid}, ${Date.now() - began} ms`);
  }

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

  stop(): Promise<void> {
    this.stopping ??= this.doStop();
    return this.stopping;
  }

  private async doStop(): Promise<void> {
    if (this.lockTimer) clearInterval(this.lockTimer);
    this.sentinel?.stop();
    await this.prune?.stop().catch(() => undefined);
    if (this.pluginTimer) clearInterval(this.pluginTimer);
    const failures: unknown[] = [];
    const clock = new PhaseClock(this.log);
    const step = async (what: string, run: () => unknown) => {
      try { await clock.time("stop", what, run); } catch (error) { failures.push(error); this.log(`stop: ${what}: ${String((error as Error)?.message ?? error)}`); }
    };
    const until = Date.now() + Botlingd.networkStopBudgetMs;
    const network = (what: string, run: () => unknown) => step(what, () => withinBudget(until, what, run, this.log));
    await step("daily backups", () => this.backups?.stop());
    await network("sessions", () => this.server.close());
    this.feeds.close();
    this.shell.close();
    await step("core", () => this.core.shutdown());
    await step("plugin host utility", () => this.utilityHostShutdown?.());
    await step("events", () => this.runtime.scope.submit(() => undefined));
    await step("runtime", () => this.runtime.close());
    await step("content", () => this.content.close());
    await step("bot stores", () => this.stores.durable());
    await step("bot stores", () => this.stores.close());
    await step("exports", () => this.exports.close());
    this.live.close();
    this.hub.close();
    await step("store", () => this.store.close());
    this.lock.release();
    this.log(`stopped${failures.length ? ` with ${failures.length} failure(s)` : ""}`);
    if (failures.length) throw failures[0];
  }

  private watchLock(): void {
    this.lockTimer = setInterval(() => {
      if (this.lock.owns()) return;
      this.log(`another process now owns ${this.paths.dataDir}; stopping without writing`);
      process.exit(CORE_EXIT_DATA_DIR_IN_USE);
    }, LOCK_CHECK_MS);
    this.lockTimer.unref();
  }
}
