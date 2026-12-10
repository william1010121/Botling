// What the core keeps of the app replacing itself, now that the developer tools (`<install-build>`, `<app-screenshot/>`,
// the install script and rolling back) are the built-in plugin botling.dev (builtin-plugins/botling.dev):
//  - the restart handshake: a new build says it came up by writing `healthy` once it has run HEALTHY_AFTER_MS. That
//    stays here, since it must not depend on the plugin host (a plugin turned off or slow to load would have the
//    install script put the old build back over a build that works). The plugin tells the bot that asked, afterwards;
//  - newer signed releases (main/updates.ts): an update notice in the main bot's chat, in developer mode only.
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";

/** How long a new build must have run before it counts as up (the install script waits HEALTH_WAIT_S for that). */
export const HEALTHY_AFTER_MS = 8_000;

export const updateFolder = (root: string) => join(root, "self-update");
const stateFile = (root: string) => join(updateFolder(root), "state.json");
const healthyFile = (root: string) => join(updateFolder(root), "healthy");
const rolledBackFile = (root: string) => join(updateFolder(root), "rolled-back");
const declinedFile = (root: string) => join(updateFolder(root), "declined-release");

/**
 * At start: an install is under way (the script left its state, and did not roll back). The new build counts as up once
 * it has run `afterMs`; then `healthy` is written, which the script waits for. The state stays for botling.dev, which
 * tells the bot that asked how it went. Returns the timer (null: no install under way).
 */
export function confirmHealthy(root: string, afterMs = HEALTHY_AFTER_MS): NodeJS.Timeout | null {
  if (!installUnderWay(root)) return null;
  const timer = setTimeout(() => {
    try {
      mkdirSync(updateFolder(root), { recursive: true });
      writeFileSync(healthyFile(root), "ok\n");
    } catch { /* the script rolls back; the plugin tells why */ }
  }, afterMs);
  timer.unref?.();
  return timer;
}

/**
 * Botling 3 (core/server.ts with botlingd's `app`): the new build counts as up only once a window stayed attached to its
 * botlingd for `afterMs` without a break (`held`, ShellBridge.windowHeld). Whether an install is under way is read now, at
 * start: botling.dev may finish the state before a window attaches. Without `held` it is `confirmHealthy`.
 */
export function confirmHealthyWhen(root: string, held: ((ms: number) => Promise<void>) | undefined, afterMs = HEALTHY_AFTER_MS, log: (line: string) => void = () => {}): void {
  if (!held) { confirmHealthy(root, afterMs); return; }
  if (!installUnderWay(root)) return;
  void held(afterMs).then(() => {
    try {
      mkdirSync(updateFolder(root), { recursive: true });
      writeFileSync(healthyFile(root), "ok\n");
    } catch (error) { log(`self-update: could not write healthy: ${(error as Error).message}`); }
  }, (error) => log(`self-update: ${(error as Error)?.message ?? String(error)}`));
}

function installUnderWay(root: string): boolean {
  try {
    const state = JSON.parse(readFileSync(stateFile(root), "utf8")) as { from?: { path?: unknown }; to?: { path?: unknown }; requesterID?: unknown };
    if (!state?.from?.path || !state?.to?.path || typeof state.requesterID !== "string") return false;
  } catch { return false; }
  return !existsSync(rolledBackFile(root));
}

function installerAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

const installVerifications = new WeakMap<object, () => boolean>();

export function trackDevInstallVerification(core: object, root: string): void {
  const pending = captureDevInstallVerification(root);
  if (pending) installVerifications.set(core, pending);
}

export function devInstallVerificationPending(core: object): boolean {
  return installVerifications.get(core)?.() === true;
}

/** Lock the live dev install to its PID marker and append-only log before any work can write new formats. */
function captureDevInstallVerification(root: string): (() => boolean) | undefined {
  if (existsSync(rolledBackFile(root))) return;
  const pidFile = join(updateFolder(root), "script.pid");
  const logFile = join(updateFolder(root), "install.log");
  try {
    const stamp = statSync(pidFile);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    if (!Number.isSafeInteger(pid) || pid <= 0 || !installerAlive(pid)) return;
    const script = realpathSync.native(join(updateFolder(root), "install.sh"));
    const command = execFileSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 1_000 });
    if (!command.trimStart().startsWith(`/bin/bash ${script} `)) return;

    const log = statSync(logFile, { throwIfNoEntry: false });
    const healthyAtStartup = existsSync(healthyFile(root));
    let pending = true;
    return () => {
      if (!pending || installerAlive(pid)) return pending;
      try {
        const current = statSync(pidFile);
        const healthy = statSync(healthyFile(root));
        if (current.dev !== stamp.dev || current.ino !== stamp.ino || current.mtimeMs !== stamp.mtimeMs ||
            healthy.mtimeMs < stamp.mtimeMs || existsSync(rolledBackFile(root))) return true;
        // The installer may have missed a late healthy. Its success log is emitted only on the branch
        // that saw healthy, before its successful exit. The plugin may already have removed state.json.
        const fd = openSync(logFile, "r");
        try {
          const end = fstatSync(fd);
          if (!log || end.dev !== log.dev || end.ino !== log.ino || end.mtimeMs < stamp.mtimeMs ||
              (!healthyAtStartup && end.size <= log.size)) return true;
          const tail = Buffer.alloc(Math.min(end.size, 512));
          const bytes = readSync(fd, tail, 0, tail.length, end.size - tail.length);
          const lastLine = tail.toString("utf8", 0, bytes).trimEnd().split("\n").at(-1);
          if (lastLine && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d the new build is up$/.test(lastLine)) pending = false;
        } finally { closeSync(fd); }
      } catch { return true; } // An incomplete outcome leaves the candidate fenced.
      return pending;
    };
  } catch { return; }
}

/** What installing a build asks of the app around the core (CoreOptions.app). */
export interface InstallApp {
  request(op: "quit"): Promise<unknown>;
  /** Botling 3 (server/shell-bridge.ts): the window quits itself, then botlingd stops; 2.x asks main to quit instead. */
  quitForInstall?: () => Promise<void>;
}

export const STAGE_BEFORE_QUIT = "--stage-before-quit";

export function stagesBeforeQuit(command: string[]): boolean {
  return command.length === 14 && command[13] === STAGE_BEFORE_QUIT;
}

/**
 * `app.installAndRestart` (botling.dev): run the script outside the app and checkpoint work before quitting.
 * For a staged install, the current app keeps working until the script confirms the copy is ready.
 */
export function installAndQuit(command: string[], log: string, deps: {
  prepareRestart: () => void;
  cancelRestart: () => void;
  app: InstallApp | null | undefined;
  /** Starts the script; a promise that rejects when the program could not be started (it is only known a moment later). */
  spawn?: (command: string[], log: string) => void | Promise<void>;
  log: (line: string) => void;
}): void | Promise<void> {
  const app = deps.app;
  const quit = () => app?.quitForInstall ? app.quitForInstall() : app?.request("quit");
  const requestQuit = () => Promise.resolve().then(quit)
    .catch((error) => {
      deps.cancelRestart();
      deps.log(`install: could not stop for the install: ${(error as Error)?.message ?? String(error)}`);
    });
  if (stagesBeforeQuit(command)) {
    if (!app?.quitForInstall) throw new Error("Botling 3 cannot request an install restart.");
    let checkpointed = false;
    const checkpoint = () => { deps.prepareRestart(); checkpointed = true; };
    return spawnInstaller(command, log, checkpoint).then(() => { void requestQuit(); }, (error) => {
      if (checkpointed) deps.cancelRestart();
      throw error;
    });
  }

  deps.prepareRestart();
  let started: Promise<void>;
  try { started = Promise.resolve((deps.spawn ?? spawnInstaller)(command, log)); } catch (error) { deps.cancelRestart(); throw error; }
  void started.then(requestQuit, (error) => {
    // The script never ran (no /usr/bin/nohup, no bash): quitting now would leave no app and nothing to open it again.
    deps.cancelRestart();
    deps.log(`install: the install script did not start, nothing was quit: ${(error as Error)?.message ?? String(error)}`);
  });
}

/** The external volume a path is on (`/Volumes/<name>`), or null when it is on this Mac's own disk. */
export function externalVolume(path: string): string | null {
  const match = /^\/Volumes\/([^/]+)(?:\/|$)/.exec(resolve(path));
  return match ? join("/Volumes", match[1]!) : null;
}

/** Whether a folder is there: on an external volume only when that volume is mounted (not an empty /Volumes stub). */
export function folderAvailable(path: string): boolean {
  const volume = externalVolume(path);
  try {
    if (volume && statSync(volume).dev === statSync("/Volumes").dev) return false;
    return statSync(path).isDirectory();
  } catch { return false; }
}

/** The external work drive's folder for development (BOTLING_DEV_WORK_DIR; Botling's maintainers use /Volumes/My-SSD/botling-work). */
export const DEV_WORK_DIR = "/Volumes/My-SSD/botling-work";

/** Where developer work (worktrees, builds) goes: the work drive's folder when it is there, else null (beside the project). */
export function devWorkRoot(env: Record<string, string | undefined> = process.env, available = folderAvailable): string | null {
  const dir = env.BOTLING_DEV_WORK_DIR?.trim() || DEV_WORK_DIR;
  return dir.startsWith("/") && available(dir) ? resolve(dir) : null;
}

/** The release the user said Not now to (it is not announced again). */
export function declinedRelease(root: string): string | null {
  try { return readFileSync(declinedFile(root), "utf8").trim() || null; } catch { return null; }
}

function setDeclinedRelease(root: string, version: string) {
  mkdirSync(updateFolder(root), { recursive: true });
  writeFileSync(declinedFile(root), `${version}\n`);
}

/** A newer signed release main found (main/updates.ts), to announce in the main bot's chat. */
export interface ReleaseNotice {
  version: string;
  name: string;
  url: string;
  /** The version running now. */
  current: string;
  /** Null: it can be installed from here; else why not (open the release page instead). */
  unavailable: string | null;
}

/** The main bot's chat, as far as a release notice needs it. */
export interface NoticeBot {
  appNotice(text: string, choices?: { label: string; recommended?: boolean; detail?: string }[], onPick?: (index: number) => void, more?: { sourceID?: string }): string;
}

export interface ReleaseNoticeDeps {
  /** The core's data folder (self-update/declined-release). */
  root: string;
  /** Whether developer mode is on (Settings → Developer). The chat notice is shown only then. */
  developerMode: () => boolean;
  mainBot: () => NoticeBot;
  /** Main downloads the newer release and restarts on it (`main/updates.ts`). */
  installRelease?: () => Promise<{ ok: boolean; error?: string }>;
  log: (line: string) => void;
}

export class ReleaseNotices {
  constructor(private deps: ReleaseNoticeDeps) {}

  /** Releases announced in this run (a card does not outlive a restart, so the next run announces again). */
  private announced = new Set<string>();

  /**
   * A newer release: an update notice in the main bot's chat, like a build card. Nothing is
   * installed until the user picks Install and restart there; then the app installs it and restarts on it.
   * Not now is remembered for that version.
   */
  announce(release: ReleaseNotice): string | null {
    // Everyone else updates from the sidebar entry (renderer/UpdateEntry.tsx); the chat notice is for developers.
    if (!this.deps.developerMode()) return null;
    if (this.announced.has(release.version) || declinedRelease(this.deps.root) === release.version) return null;
    this.announced.add(release.version);
    const main = this.deps.mainBot();
    const lines = [`**Botling ${release.version}** is available (running ${release.current}).`, "", `[${release.name}](${release.url})`];
    if (release.unavailable || !this.deps.installRelease) {
      lines.push("", `It can't be installed from here: ${release.unavailable ?? "this Botling cannot replace itself."}`);
      return main.appNotice(lines.join("\n"));
    }
    lines.push("", "Bots save their original conversations and unfinished work before restart. Supported work resumes automatically; pending permissions or uncertain execution stay paused for reconciliation.");
    return main.appNotice(lines.join("\n"), [
      { label: "Install and restart", recommended: true },
      { label: "Not now" },
    ], (index) => this.answer(release, index === 0));
  }

  /** Your pick on a release card. */
  answer(release: ReleaseNotice, install: boolean) {
    if (!install) { setDeclinedRelease(this.deps.root, release.version); return; }
    const installRelease = this.deps.installRelease;
    if (!installRelease) return;
    this.deps.log(`installing release ${release.version}`);
    const failed = (why: string) => {
      this.announced.delete(release.version);
      this.deps.mainBot().appNotice(`Couldn't install Botling ${release.version}: ${why}`);
    };
    void installRelease().then((answer) => { if (!answer.ok) failed(answer.error ?? "it did not start."); }, (error) => failed((error as Error).message));
  }
}

/**
 * How the install script is started: in a session and process group of its own (`detached`: setsid), so what ends botlingd or
 * its process group does not reach it; no input; its output goes straight to the install log file, never through a pipe to
 * this process (nothing to break: no SIGPIPE when this process is gone). The script ignores a hangup itself and logs the
 * signals it gets (swap.ts).
 */
export function installerSpawnOptions(logFd: number): { detached: true; stdio: ["ignore", number, number]; windowsHide: true } {
  return { detached: true, stdio: ["ignore", logFd, logFd], windowsHide: true };
}

/** Starts the install script detached from the core (its output in the install log); it outlives the app. Resolves once it runs. */
export function spawnInstaller(command: string[], log: string, checkpoint?: () => void): Promise<void> {
  mkdirSync(join(log, ".."), { recursive: true });
  const out = openSync(log, "a");
  try {
    const options = installerSpawnOptions(out);
    const child = spawn(command[0]!, command.slice(1), checkpoint ? {
      ...options, stdio: [...options.stdio, "pipe"], env: { ...process.env, BOTLING_UPDATE_HANDSHAKE: "1" },
    } : options);
    child.unref();
    if (checkpoint) {
      const closed = new Promise<void>((resolve) => { child.once("close", () => resolve()); });
      return new Promise((resolve, reject) => {
        child.once("error", reject);
        void acknowledgeStaging(child.stdio[3] as Duplex, checkpoint).then(resolve, async (error) => {
          await closed;
          reject(error);
        });
      });
    }
    return new Promise((resolve, reject) => { child.once("spawn", () => resolve()); child.once("error", reject); });
  } finally {
    closeSync(out); // the script has its own copy
  }
}

/** FD 3 belongs to this installer only. EOF cancels a staged swap if the core dies or cannot checkpoint. */
function acknowledgeStaging(channel: Duplex, checkpoint: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: channel });
    const fail = (error: Error) => { reject(error); channel.destroy(); };
    const ended = () => fail(new Error("The install script ended before staging finished. See install.log."));
    channel.on("error", fail);
    lines.on("error", fail);
    lines.once("close", ended);
    lines.once("line", (line) => {
      if (line !== "staged") {
        fail(new Error(line.startsWith("error: ") ? line.slice(7) : "The install script did not confirm staging. See install.log."));
        return;
      }
      lines.off("close", ended);
      try { checkpoint(); } catch (error) { fail(error as Error); return; }
      channel.end("quit\n", (error?: Error | null) => { if (error) fail(error); else resolve(); });
    });
  });
}
