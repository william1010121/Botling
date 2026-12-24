// botlingd's command line (single-machine), built to out/server/main.cjs. Runs under plain Node and under Electron as
// Node (ELECTRON_RUN_AS_NODE=1, how the Botling 3 window starts it).
//
//   botlingd start | run      serve in the foreground until SIGTERM / SIGINT (prints "ready <socket>" once listening);
//                             exits 75 when another server or core holds the data folder
//   botlingd stop             asks the running server to stop (SIGTERM to the lock holder) and waits for it
//   botlingd service install | uninstall | status
//                             manages the login item (LaunchAgent on macOS, systemd user unit on Linux)
//   botlingd status [--json]  running or not, its pid and socket, the turns under way (from server.db), Doctor notes,
//                             and the newest backup
//   botlingd backup           an online backup of server.db into <data>/backups/
//   botlingd restore <file> [--stop]
//                             puts a backup back with the server stopped; refused (exit 75) while running unless --stop
//   botlingd plugins [grant <name> --tier read|request|write]
//                             lists plugins or grants a tier over the local admin socket
//   botlingd satellite setup  (design P, run by the primary's installer over SSH) reads the satellite configuration
//                             as JSON on stdin, writes satellite.json and a new peer.token (0600); prints no token
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { CORE_EXIT_DATA_DIR_IN_USE, DataDirLock, readLockHolder } from "../core/store/data-dir-lock";
import type { AdminClient } from "./admin-client";
import { dailyBackupsOn } from "./backup-schedule";
import type { Botlingd } from "./botlingd";
import { BOTLINGD_VERSION } from "./botlingd-setup";
import { dropInheritedImport } from "./inherited-env";
import { MEMORY_LIMIT_EXIT_CODE, MEMORY_STOP_DEADLINE_MS } from "./memory-sentinel";
import { newestAnyBackup, serverNotes, type ServerNote } from "./notes";
import type { ElectronUtilityContext } from "./packaged-electron";
import { serviceCommand, ServiceError } from "./service";
import { botlingdPaths, PathsError, readToken, type BotlingdPaths } from "./session/paths";
import { socketAnswers } from "./session/socket-probe";
import { stopOnSystemQuit, wakeOnSystemResume, type SystemQuitListener } from "./shell-bridge";
import { takeBackup } from "./store/backup";
import { openReaderDb } from "./store/connection";

const out = (line: string) => process.stdout.write(`${line}
`);
const fail = (line: string, code = 1): never => { process.stderr.write(`botlingd: ${line}
`); process.exit(code); };

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** The pid of the process holding the data folder now, or null. */
function holderPid(dataDir: string): number | null {
  const holder = readLockHolder(dataDir);
  return holder && alive(holder.pid) ? holder.pid : null;
}

export interface ServerCliOptions {
  packaged?: boolean;
  appId?: string;
  outDir?: string;
  execPath?: string;
  electronUtility?: ElectronUtilityContext;
  /** `start` in Electron: where macOS's quits for this process arrive (main-v3/main.ts); see shell-bridge.ts `answerSystemQuit`. */
  onSystemQuit?: (listener: SystemQuitListener) => void;
  /** `start` in Electron: the system's resume from sleep (main-v3 `systemResumeSource`); each is one `satellites.wake`. */
  onSystemResume?: (listener: () => void) => void;
}

async function start(options: ServerCliOptions = {}): Promise<void> {
  const ignored = dropInheritedImport(process.env);
  if (ignored.length) process.stderr.write(`botlingd: ignoring ${ignored.join(" and ")} from the environment
`);
  // Only start/run constructs the Core and its Effect runtime.
  const { Botlingd, DataDirInUseError } = await import("./botlingd");
  let daemon: Botlingd;
  let stopFor: ((code: number) => void) | null = null;
  try {
    daemon = await Botlingd.start({
      env: process.env,
      onMemoryLimit: () => {
        setTimeout(() => process.exit(MEMORY_LIMIT_EXIT_CODE), MEMORY_STOP_DEADLINE_MS).unref();
        (stopFor ?? ((code: number) => process.exit(code)))(MEMORY_LIMIT_EXIT_CODE);
      },
      outDir: options.outDir ?? join(__dirname, ".."),
      // noFrontEndMs: longer than the window's slowest reconnect wait (fe-link, 5 s once a start took over a minute).
      deferAfterListen: { noFrontEndMs: 6_000, settleMs: 1_000, maxMs: 15_000 },
      ...(options.packaged ? { packaged: true } : {}),
      ...(options.electronUtility ? { electronUtility: options.electronUtility } : {}),
    });
  } catch (error) {
    if (error instanceof DataDirInUseError) fail(error.message, process.env.BOTLING_SERVICE === "1" ? 0 : CORE_EXIT_DATA_DIR_IN_USE);
    if (error instanceof PathsError) fail(error.message, 2);
    fail(`did not start: ${(error as Error)?.stack ?? String(error)}`);
    return;
  }
  let stopping = false;
  const stop = (code: number) => {
    if (stopping) return;
    stopping = true;
    daemon.stop().then(() => process.exit(code), (error) => {
      process.stderr.write(`botlingd: stop failed: ${(error as Error)?.message ?? String(error)}
`);
      process.exit(1);
    });
  };
  stopFor = stop;
  process.on("SIGTERM", () => stop(0));
  process.on("SIGINT", () => stop(0));
  process.on("SIGHUP", () => stop(0));
  // "ready" only once SIGTERM is handled: a stop sent the moment it is read (scripts/measure-startup.mjs) otherwise
  // finds no handler and the default action ends the process unclean (startup-budget, run 20261215-055432).
  out(`ready ${daemon.paths.socket}`);
  stopOnSystemQuit(options.onSystemQuit, daemon, stop);
  wakeOnSystemResume(options.onSystemResume, daemon, () => stopping);
  process.on("uncaughtException", (error) => {
    process.stderr.write(`botlingd: uncaught: ${error?.stack ?? String(error)}
`);
    stop(1);
  });
}

async function stopCommand(dataDir: string): Promise<void> {
  const pid = holderPid(dataDir);
  if (pid === null) { out("botlingd is not running."); return; }
  process.kill(pid, "SIGTERM");
  const holds = () => alive(pid) && readLockHolder(dataDir)?.pid === pid;
  const until = Date.now() + 60_000;
  while (holds() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
  if (holds()) fail(`pid ${pid} did not stop within 60 s`);
  out(`botlingd (pid ${pid}) stopped.`);
}

interface Status {
  version: string;
  dataDir: string;
  running: boolean;
  pid: number | null;
  socket: string;
  answers: boolean;
  bots: number;
  turns: Array<{ botId: string; turnId: string; state: string; startedAt: number | null; liveChars: number }>;
  /** The newest backup (any kind) and when it was taken, or null. */
  backup: { path: string; at: number } | null;
  notes: ServerNote[];
}

async function status(dataDir: string, socket: string): Promise<Status> {
  const pid = holderPid(dataDir);
  const answers = existsSync(socket) ? await socketAnswers(socket) : false;
  const result: Status = {
    version: BOTLINGD_VERSION, dataDir, running: pid !== null, pid, socket, answers, bots: 0, turns: [],
    backup: newestAnyBackup(join(dataDir, "backups")), notes: [],
  };
  const file = join(dataDir, "server.db");
  if (!existsSync(file)) { result.notes = serverNotes(dataDir, null, Date.now(), process.platform, dailyBackupsOn(process.env)); return result; }
  const db = openReaderDb(file);
  try {
    result.bots = Number(db.prepare("SELECT count(*) AS n FROM bots").get()?.n ?? 0);
    const live = new Map(db.prepare("SELECT botId, liveTurnId, liveText FROM bots WHERE liveTurnId IS NOT NULL").all()
      .map((row) => [`${row.botId}\u0000${row.liveTurnId}`, String(row.liveText ?? "").length]));
    result.turns = db.prepare("SELECT botId, turnId, state, startedAt FROM effects WHERE kind = 'turn' AND state IN ('queued', 'started') ORDER BY startedAt").all()
      .map((row) => ({
        botId: String(row.botId ?? ""), turnId: String(row.turnId ?? ""), state: String(row.state),
        startedAt: row.startedAt == null ? null : Number(row.startedAt), liveChars: live.get(`${row.botId}\u0000${row.turnId}`) ?? 0,
      }));
    result.notes = serverNotes(dataDir, db, Date.now(), process.platform, dailyBackupsOn(process.env));
  } finally {
    db.close();
  }
  return result;
}

/** A local admin session with the running server, or exit with why not. */
async function adminSession(paths: BotlingdPaths): Promise<AdminClient> {
  if (holderPid(paths.dataDir) === null || !existsSync(paths.socket)) fail("botlingd is not running (botlingd start).", 3);
  const token = readToken(paths.token);
  if (!token) fail(`no local token at ${paths.token}; is botlingd running?`, 3);
  try {
    const { AdminClient } = await import("./admin-client");
    return await AdminClient.connect(paths.socket, token!);
  } catch (error) {
    return fail(`cannot reach botlingd: ${(error as Error).message}`, 3);
  }
}

export async function main(argv: string[], options: ServerCliOptions = {}): Promise<void> {
  const [command = "start", ...rest] = argv;
  // The satellite installer's try-run (satellites/install.ts): load the bundle, print the version, touch no data folder.
  if (command === "--version" || command === "version") { out(BOTLINGD_VERSION); return; }
  let paths!: BotlingdPaths;
  if (command !== "service") {
    try { paths = botlingdPaths(process.env); } catch (error) { fail((error as Error).message, 2); return; }
  }
  switch (command) {
    case "start":
    case "run":
      await start(options);
      return;
    case "stop": await stopCommand(paths.dataDir); return;
    case "status": {
      const report = await status(paths.dataDir, paths.socket);
      if (rest.includes("--json")) { out(JSON.stringify(report)); return; }
      out(report.running ? `botlingd is running (pid ${report.pid})${report.answers ? ` on ${report.socket}` : ", its socket does not answer"}.` : "botlingd is not running.");
      out(`data: ${report.dataDir} · ${report.bots} bots`);
      if (!report.turns.length) out("no turns under way");
      for (const turn of report.turns) {
        const since = turn.startedAt ? ` since ${new Date(turn.startedAt).toISOString()}` : "";
        out(`turn ${turn.turnId} of ${turn.botId}: ${turn.state}${since}${turn.liveChars ? `, ${turn.liveChars} characters so far` : ""}`);
      }
      out(report.backup ? `newest backup: ${report.backup.path} (${new Date(report.backup.at).toISOString()})` : "no backup yet");
      for (const note of report.notes) out(`note: ${note.text}`);
      return;
    }
    case "plugins": {
      const { pluginsCommand } = await import("./plugin-cli");
      const client = await adminSession(paths);
      try { process.exitCode = await pluginsCommand(client, { out, ask: async () => null }, rest); } finally { client.close(); }
      return;
    }
    case "service": {
      try {
        await serviceCommand(rest, process.env, out, { packaged: options.packaged, appId: options.appId, execPath: options.execPath });
      } catch (error) {
        if (error instanceof PathsError) fail(error.message, 2);
        if (error instanceof ServiceError) fail(error.message, error.exitCode);
        throw error;
      }
      return;
    }
    case "satellite": {
      if (rest[0] !== "setup") fail("usage: botlingd satellite setup < satellite.json", 2);
      const { readSetupInput, setUpSatellite, SatelliteConfigError } = await import("./peer/config");
      try {
        const config = await readSetupInput(process.stdin);
        mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
        chmodSync(paths.dataDir, 0o700);
        const written = setUpSatellite(paths.dataDir, config);
        out(`satellite set up: serves ${written.primary}, ${written.folders.length} allowed folder(s); a new peer.token is in ${paths.dataDir}`);
      } catch (error) {
        if (error instanceof SatelliteConfigError) fail(error.message, 2);
        throw error;
      }
      return;
    }
    case "backup": {
      const file = join(paths.dataDir, "server.db");
      if (!existsSync(file)) fail(`no server.db in ${paths.dataDir}`);
      out(await takeBackup(file, join(paths.dataDir, "backups"), "manual"));
      return;
    }
    case "restore": {
      const stopFirst = rest.includes("--stop");
      const backup = rest.find((arg) => !arg.startsWith("--"));
      if (!backup) fail("restore needs the backup file: botlingd restore <file> [--stop]", 2);
      if (stopFirst) await stopCommand(paths.dataDir);
      const { RestoreError, restoreBackup } = await import("./restore");
      const lock = new DataDirLock(paths.dataDir, { version: BOTLINGD_VERSION, app: "botlingd restore" });
      const claim = lock.claim();
      if (!claim.ok) fail(`botlingd (pid ${claim.holder.pid}) is running; stop it first (botlingd stop, or botlingd restore <file> --stop).`, CORE_EXIT_DATA_DIR_IN_USE);
      try {
        const result = await restoreBackup(paths.dataDir, backup!);
        const taken = `${new Date(result.restoredTo).toISOString()}${result.restoredToFrom === "metadata" ? "" : `, from its ${result.restoredToFrom}`}`;
        out(`restored ${result.restoredFrom} (taken ${taken}); ${result.streams} streams got a new logId${result.keptAs ? `; the replaced file is kept as ${result.keptAs}` : ""}.`);
        out("Start botlingd again (botlingd start; a Botling 3 window starts it by itself).");
      } catch (error) {
        if (error instanceof RestoreError) { lock.release(); fail(error.message, 2); }
        throw error;
      } finally {
        lock.release();
      }
      return;
    }
    default:
      fail(`unknown command "${command}" (start, run, stop, status, service, backup, restore, plugins)`, 2);
  }
}

if (!(globalThis as { __vitest_worker__?: unknown }).__vitest_worker__ && !(globalThis as { __botlingdManualMain?: boolean }).__botlingdManualMain) {
  main(process.argv.slice(2)).catch((error) => fail((error as Error)?.stack ?? String(error)));
}
