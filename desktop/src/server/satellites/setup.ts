// Installer, part II (card R08; docs/remote-server-ssh.md "Setup and version match", steps 4–9): the satellite's
// configuration, its systemd user unit, the linger check, the wait for `status --json`, the upgrade guard and remove.
// Every remote step is one exec on the app's own master (ssh.ts); values go in through `sh` (one single-quoted word) or
// on stdin, never pasted into a command, and never `sudo`.
//
// Guards (each with a test in test/unit/satellite-setup.test.ts):
// - Linger: `loginctl show-user <user> -p Linger` must say `yes`; anything else (no, no answer) stops setup before
//   anything is written, with the one command the user runs (`sudo loginctl enable-linger <user>`). The app never runs
//   sudo. No loginctl/systemctl: refused (systemd user services are required).
// - Configuration: checked here first (version, primary, PeerFolders: ids, 64 folders, PEER_FOLDERS_BYTES of UTF-8 JSON),
//   then the JSON goes on stdin of the satellite's own `botlingd satellite setup` (its own 1 MiB cap and schema), which
//   checks the allowed folders against its own data folder and ~/.ssh (peer/config.ts checkAllowedFolders) and mints a
//   new peer.token; the token never leaves the satellite here and is in no argv, env, log or error.
// - Unit: built by service/systemd.ts from satelliteServiceSpec (service/index.ts): PATH from the login shell (the last
//   `PATH=` line of `"$SHELL" -lc 'exec env'`, checked by parseLoginPath), the data folder and BOTLING_SERVICE=1, and
//   nothing else from the SSH session (no SSH_AUTH_SOCK, DISPLAY or SSH_*). Written beside its target and renamed.
// - Upgrade guard: a running service is restarted onto a newly switched bundle only when `workersRunning()` answers
//   exactly 0, asked as the last step before the restart (CS-02); missing, a throw or anything else is "unknown" and
//   keeps the old service running (fail closed). A bundle staged earlier and not yet run (an app folder besides
//   `current`) counts as pending too, so a later run restarts it.
// - Health (CS-15): after a start or restart, `status --json` must report running, answering, with a pid other than the
//   old service's that is the unit's own MainPID (a botlingd started some other way does not count); systemd's
//   restart starts the new process only after the old unit's control group has exited
//   (KillMode=control-group), and botlingd's own data-folder lock refuses a second holder. Only then are the previous
//   app folders deleted (install.ts removePrevious, re-checked under the lock).
// - Login shell: ssh hands the command to the user's login shell, which may be fish or csh. Every script goes through
//   posixShell(): the command line the login shell parses is `exec /bin/sh -c '<fixed text>' botling-sh <base64>`, one
//   line of characters every shell reads the same, and /bin/sh decodes and runs the script.
// - Health failure: no automatic rollback. `current` keeps pointing at the new bundle (its --version try-run passed),
//   the previous folders are kept, and setup fails with "health"; the next setup run (same or another bundle) restarts
//   under the same guard and deletes the kept folders only after a healthy report.
// - Remove: stop and disable the unit, then confirm systemd reports it inactive (else refuse and delete nothing:
//   files of a running service are not pulled away), then delete the unit, the app folders, `current`, the pinned
//   Node, satellite.json, peer.token and botlingd.token under the install lock, matched by the exact names the installer
//   makes (app-<64 hex>, node-v<x.y.z>, .stage-<mktemp>, .current-<pid>); the home folder or / as the data folder is
//   refused. The engines' sign-ins, the user's folders and the rest of the data folder (server.db) are kept.
import { z } from "zod";
import type { SatelliteSetupStep } from "../../contract/satellites";
import { PeerFolders } from "../../contract/peer";
import { ServerId } from "../../protocol/ids";
import { parseLoginPath, satelliteServiceSpec, ServiceError, SYSTEMD_UNIT_NAME, systemdUnit } from "../service";
import { checkPlatform, installSatellite, removePrevious, type InstallHost, type InstallOptions, type InstallResult } from "./install";
import { sh, type RemoteCommand, type RunResult } from "./ssh";

export type SetupErrorKind = "linger" | "systemd" | "config" | "service" | "health" | "remove" | "exit";

export class SetupError extends Error {
  constructor(readonly kind: SetupErrorKind, message: string, readonly command?: string) {
    super(message);
    this.name = "SetupError";
  }
}

const STEP_TIMEOUT_MS = 60_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 60_000;
const HEALTH_INTERVAL_MS = 500;
/** A user name the linger command can show as typed (no quoting needed). */
const USER_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const APP_DIR = /^app-[0-9a-f]{64}$/;

// Exit codes of the remote scripts below (64–89 are free in sh and in ssh's own 255).
const EXIT: Record<number, string> = {
  72: "a file operation in the satellite's data folder failed",
  75: "another install on this satellite holds the install lock",
  80: "this host has no systemd user services (loginctl and systemctl are needed)",
  81: "this host's login shell ($SHELL) could not be run",
  82: "systemctl --user failed",
  83: "the service is still running after it was stopped",
};

/** One clean line of remote text (L-004). */
function oneLine(text: string, max = 300): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function fail(host: InstallHost, kind: SetupErrorKind, step: string, result: RunResult): never {
  const why = result.code !== null && Object.hasOwn(EXIT, result.code) ? EXIT[result.code] : "the remote step failed";
  const detail = oneLine(result.stderr);
  throw new SetupError(result.code === 80 ? "systemd" : kind, `${step} on ${host.alias} failed: ${why} (exit ${result.code})${detail ? `: ${detail}` : ""}`);
}

/**
 * The script as a command line any login shell (sh, bash, zsh, fish, csh) parses the same way: a fixed single-quoted
 * word for /bin/sh and the script in base64 as its `$1`. No newline, backslash or `!` reaches the login shell.
 */
export function posixCommand(command: RemoteCommand): RemoteCommand {
  const script = Buffer.from(command.text, "utf8").toString("base64");
  return { text: `exec /bin/sh -c 'eval "$(printf %s "$1" | base64 -d)"' botling-sh ${script}`, brand: "RemoteCommand" };
}

/** The host with every command run by /bin/sh whatever the login shell is (posixCommand). */
export function posixShell(host: InstallHost): InstallHost {
  return { alias: host.alias, exec: (command, opts) => host.exec(posixCommand(command), opts) };
}

/** `<root>` without a trailing slash; absolute, no "..", no control characters (it goes into sh as one word). */
function checkRoot(root: string): string {
  // eslint-disable-next-line no-control-regex
  if (!root.startsWith("/") || root.split("/").includes("..") || /[\u0000-\u001f\u007f]/.test(root) || root.length > 1024) {
    throw new SetupError("config", `Not a usable satellite data folder: ${oneLine(root)}`);
  }
  return root.replace(/\/+$/, "") || "/";
}

/** The systemd user unit's folder and file under the satellite's $HOME (from the platform probe). */
export function unitPaths(home: string): { dir: string; file: string } {
  const dir = `${checkRoot(home) === "/" ? "" : checkRoot(home)}/.config/systemd/user`;
  return { dir, file: `${dir}/${SYSTEMD_UNIT_NAME}` };
}

// ---------------------------------------------------------------- step 6: linger

/** The exact command the user runs once on the satellite when lingering is off (shown, never run). */
export function lingerCommand(user: string): string {
  return `sudo loginctl enable-linger ${user}`;
}

/**
 * Step 6: the satellite's user must have lingering on, so its user services run without a login session. Refuses
 * (before anything is written) with the one command to run; the app never runs it.
 */
export async function checkLinger(host: InstallHost): Promise<{ user: string }> {
  const result = await host.exec(sh`user=$(id -un 2>/dev/null) || exit 72
command -v loginctl >/dev/null 2>&1 && command -v systemctl >/dev/null 2>&1 || { echo 'no loginctl or systemctl' >&2; exit 80; }
printf 'user=%s\\n' "$user"
loginctl show-user "$user" -p Linger 2>/dev/null
exit 0`, { timeoutMs: STEP_TIMEOUT_MS, maxStdout: 16 << 10 });
  if (result.code !== 0) fail(host, "linger", "The linger check", result);
  const lines = result.stdout.toString("utf8").split("\n").map((line) => line.trim());
  const user = lines.find((line) => line.startsWith("user="))?.slice(5) ?? "";
  if (!USER_NAME.test(user)) throw new SetupError("linger", `${host.alias}'s user name cannot be shown as a command; turn on lingering for that user (loginctl enable-linger) and set it up again.`);
  if (!lines.includes("Linger=yes")) {
    const command = lingerCommand(user);
    throw new SetupError("linger", `${host.alias} stops user services when ${user} logs out (Linger=no). Run this once on ${host.alias}, then set it up again: ${command}`, command);
  }
  return { user };
}

// ---------------------------------------------------------------- step 4: configuration

/** What the primary sends (`satellite.json` without the satellite's own `root` records); the satellite re-checks it. */
const SetupConfig = z.strictObject({ version: z.literal(1), primary: ServerId, folders: PeerFolders });

/**
 * Step 4: the configuration (a JSON value; its shape is the satellite's to check) goes on stdin of the satellite's own
 * `botlingd satellite setup`, which refuses folders that are, hold or lie inside its data folder or ~/.ssh and mints a
 * new peer.token (the old one stops opening links). Nothing it prints is returned.
 */
export async function writeSatelliteConfig(host: InstallHost, options: { root: string; nodeBin: string; config: unknown }): Promise<void> {
  const root = checkRoot(options.root);
  if (!options.nodeBin.startsWith(`${root}/`)) throw new SetupError("config", "The satellite's Node must be the pinned one under its data folder.");
  // The satellite checks it again (peer/config.ts SatelliteConfig, exit 2); checked here first so a folder list over
  // PEER_FOLDERS_BYTES or a bad id is named before anything is sent (review R08).
  const shaped = SetupConfig.safeParse(options.config);
  if (!shaped.success) {
    throw new SetupError("config", `The satellite configuration is refused: ${oneLine(shaped.error.issues.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`).join("; "))}`);
  }
  // Bounded by the schema (64 folders within PEER_FOLDERS_BYTES), well under the satellite's 1 MiB stdin cap.
  const json = JSON.stringify(shaped.data);
  const result = await host.exec(sh`root=${root}; node=${options.nodeBin}
exec env -u BOTLING_SERVER_SOCKET -u BOTLING_DATA_DIR BOTLING_SERVER_DATA_DIR="$root" "$node" "$root/current/server/main.cjs" satellite setup`,
  { stdin: json, timeoutMs: STEP_TIMEOUT_MS, maxStdout: 16 << 10 });
  if (result.code !== 0) fail(host, "config", "Writing the satellite configuration", result);
}

// ---------------------------------------------------------------- step 5: service

/** The login shell's PATH on the satellite: the last `PATH=` line of `"$SHELL" -lc 'exec env'` (profile output ignored). */
export async function loginPath(host: InstallHost): Promise<string> {
  const result = await host.exec(sh`login=\${SHELL:-}
[ -n "$login" ] && [ -x "$login" ] || { echo 'SHELL is not set to a program' >&2; exit 81; }
"$login" -lc 'exec env' </dev/null 2>/dev/null | grep -a '^PATH=' | tail -n 1
exit 0`, { timeoutMs: STEP_TIMEOUT_MS, maxStdout: 64 << 10 });
  if (result.code !== 0) fail(host, "service", "Reading the login shell's PATH", result);
  try {
    return parseLoginPath(result.stdout.toString("utf8"));
  } catch (error) {
    if (error instanceof ServiceError) throw new SetupError("service", `${host.alias}: ${error.message}`);
    throw error;
  }
}

/**
 * Step 5: writes the unit (beside its target, then one rename), reloads systemd and enables the unit. Does not start
 * or restart it (the caller decides, under the upgrade guard). Returns the unit text written.
 */
export async function writeServiceUnit(host: InstallHost, options: { home: string; root: string; nodeBin: string; loginPath: string }): Promise<string> {
  let unit: string;
  try {
    unit = systemdUnit(satelliteServiceSpec({ root: checkRoot(options.root), nodeBin: options.nodeBin, loginPath: options.loginPath }));
  } catch (error) {
    if (error instanceof ServiceError) throw new SetupError("service", error.message);
    throw error;
  }
  const { dir } = unitPaths(options.home);
  const result = await host.exec(sh`set -u
umask 022
dir=${dir}; name=${SYSTEMD_UNIT_NAME}
mkdir -p -- "$dir" || exit 72
tmp=$(mktemp "$dir/.$name.XXXXXX") || exit 72
trap 'rm -f -- "$tmp"' EXIT
cat > "$tmp" || exit 72
chmod 644 "$tmp" || exit 72
mv -f -T -- "$tmp" "$dir/$name" || exit 72
trap - EXIT
systemctl --user daemon-reload || exit 82
systemctl --user enable "$name" >/dev/null 2>&1 || exit 82
exit 0`, { stdin: unit, timeoutMs: STEP_TIMEOUT_MS, maxStdout: 4096 });
  if (result.code !== 0) fail(host, "service", "Installing the service", result);
  return unit;
}

interface ServiceState {
  active: boolean;
  /** What `current` points at (an `app-<sha256>` name), or "". */
  current: string;
  /** Every `app-<sha256>` folder on disk. */
  apps: string[];
}

async function serviceState(host: InstallHost, root: string): Promise<ServiceState> {
  const result = await host.exec(sh`root=${root}; name=${SYSTEMD_UNIT_NAME}
if systemctl --user is-active --quiet "$name"; then echo active=yes; else echo active=no; fi
printf 'current=%s\\n' "$(readlink "$root/current" 2>/dev/null)"
for d in "$root"/app-*; do [ -d "$d" ] && [ ! -L "$d" ] && printf 'app=%s\\n' "\${d##*/}"; done
exit 0`, { timeoutMs: STEP_TIMEOUT_MS, maxStdout: 64 << 10 });
  if (result.code !== 0) fail(host, "service", "Reading the service state", result);
  const lines = result.stdout.toString("utf8").split("\n");
  const current = lines.find((line) => line.startsWith("current="))?.slice(8) ?? "";
  return {
    active: lines.includes("active=yes"),
    current: APP_DIR.test(current) ? current : "",
    apps: lines.filter((line) => line.startsWith("app=")).map((line) => line.slice(4)).filter((name) => APP_DIR.test(name)),
  };
}

const StatusJson = z.object({ running: z.boolean(), pid: z.number().int().positive().nullable(), answers: z.boolean(), socket: z.string().min(1).max(4096) });
export type ServiceHealth = { pid: number; socket: string };

/** `botlingd status --json` on the satellite (from `current`), or null when it cannot be read. */
export async function serviceStatus(host: InstallHost, options: { root: string; nodeBin: string }): Promise<z.infer<typeof StatusJson> | null> {
  const root = checkRoot(options.root);
  const result = await host.exec(sh`root=${root}; node=${options.nodeBin}
exec env -u BOTLING_SERVER_SOCKET -u BOTLING_DATA_DIR BOTLING_SERVER_DATA_DIR="$root" "$node" "$root/current/server/main.cjs" status --json`,
  { timeoutMs: STEP_TIMEOUT_MS, maxStdout: 1 << 20 }).catch(() => null);
  if (!result || result.code !== 0) return null;
  try {
    const parsed = StatusJson.safeParse(JSON.parse(result.stdout.toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export interface HealthOptions {
  timeoutMs?: number;
  /** Waits between two status reads; tests give one that resolves at once. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * The pid systemd runs the unit's main process as (`MainPID`), or null when it runs none or cannot say. A botlingd
 * started some other way (a shell, an old install) can answer `status --json` for the same data folder; only the unit's
 * own process counts as the service (review R08).
 */
export async function unitMainPid(host: InstallHost): Promise<number | null> {
  const result = await host.exec(sh`systemctl --user show -p MainPID --value ${SYSTEMD_UNIT_NAME} 2>/dev/null || exit 82`, { timeoutMs: STEP_TIMEOUT_MS, maxStdout: 4096 }).catch(() => null);
  if (!result || result.code !== 0) return null;
  const text = result.stdout.toString("utf8").trim();
  // `0` (no main process) is returned as is: it never equals the positive pid `status --json` must report.
  return /^[0-9]{1,10}$/.test(text) ? Number(text) : null;
}

/**
 * Step 7: waits until `status --json` reports the service running and answering on its socket, with a pid other than
 * `notPid` (the service before a restart) that is the unit's own main process (`unitMainPid`). Throws
 * SetupError("health") when the time is up.
 */
export async function waitHealthy(host: InstallHost, options: { root: string; nodeBin: string; notPid: number | null } & HealthOptions): Promise<ServiceHealth> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const deadline = now() + timeoutMs;
  for (;;) {
    const status = await serviceStatus(host, options);
    if (status && status.running && status.answers && status.pid !== null && status.pid !== options.notPid && (await unitMainPid(host)) === status.pid) {
      return { pid: status.pid, socket: status.socket };
    }
    if (now() >= deadline) throw new SetupError("health", `botlingd on ${host.alias} did not answer within ${Math.round(timeoutMs / 1000)} s after it was started.`);
    await sleep(HEALTH_INTERVAL_MS);
  }
}

async function systemctl(host: InstallHost, verb: "start" | "restart"): Promise<void> {
  const result = await host.exec(sh`systemctl --user ${verb} ${SYSTEMD_UNIT_NAME} || exit 82`, { timeoutMs: 3 * STEP_TIMEOUT_MS, maxStdout: 4096 });
  if (result.code !== 0) fail(host, "service", `systemctl --user ${verb}`, result);
}

/** The number of running workers, or null when it is not known (no answer, a throw, anything but a count). */
async function countWorkers(workersRunning: (() => Promise<number>) | undefined): Promise<number | null> {
  if (!workersRunning) return null;
  try {
    const count = await workersRunning();
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- steps 4–8 together

export interface SetupOptions extends Omit<InstallOptions, "healthy"> {
  /** The satellite configuration (`satellite.json` contents) as the satellite's `satellite setup` takes it. */
  config: unknown;
  /**
   * The satellite's running workers (the primary asks `peer.worker.status`). Asked only when a running service would
   * be restarted onto a new bundle; anything but 0 (or no function) keeps the old service running.
   */
  workersRunning?: () => Promise<number>;
  health?: HealthOptions;
  /** Told as each step starts (R19's Settings progress); a throw from it is ignored. */
  onStep?: (step: SetupStep) => void;
}

/** The steps setup reports as it goes: install is Node, the bundle and the `current` switch (install.ts). */
export type SetupStep = SatelliteSetupStep;

export type SetupResult = InstallResult & (
  | { outcome: "ready"; pid: number; socket: string; restarted: boolean; removed: string[] }
  /** A new bundle is staged (`current` switched), but the old service keeps running: `workers` are running (null: unknown). */
  | { outcome: "waiting"; workers: number | null }
);

/**
 * Setup of one satellite (steps 1–8): platform, linger, Node and bundle (install.ts), configuration, unit, then start
 * the service, or restart it onto a new bundle when no worker runs, and wait for it to answer. Previous app folders are
 * deleted only after that.
 */
export async function setUpSatelliteHost(loginHost: InstallHost, options: SetupOptions): Promise<SetupResult> {
  const host = posixShell(loginHost);
  // Progress only: a throwing listener must not fail a setup, so its error is dropped on purpose.
  const step = (name: SetupStep) => { try { options.onStep?.(name); } catch (error) { void error; } };
  step("platform");
  const platform = await checkPlatform(host);
  step("linger");
  await checkLinger(host);
  step("install");
  const installed = await installSatellite(host, { ...options, healthy: undefined });
  const { root, nodeBin } = installed;
  step("config");
  await writeSatelliteConfig(host, { root, nodeBin, config: options.config });
  step("service");
  const path = await loginPath(host);
  await writeServiceUnit(host, { home: platform.home, root, nodeBin, loginPath: path });

  const state = await serviceState(host, root);
  const stale = state.apps.filter((name) => name !== state.current);
  let restarted = false;
  let notPid: number | null = null;
  if (!state.active) {
    await systemctl(host, "start");
  } else if (installed.bundle === "installed" || stale.length > 0) {
    notPid = (await serviceStatus(host, { root, nodeBin }))?.pid ?? null;
    // CS-02: the last await before the restart; nothing else is awaited between this answer and the restart.
    const workers = await countWorkers(options.workersRunning);
    if (workers !== 0) return { ...installed, outcome: "waiting", workers };
    await systemctl(host, "restart");
    restarted = true;
  }
  step("health");
  const health = await waitHealthy(host, { root, nodeBin, notPid, ...options.health });
  // Only now, after a healthy report, are the other app folders deleted; one that cannot be (current again, the lock
  // busy) is kept and named, as installSatellite does (kept/keptError), instead of failing a finished setup.
  const removed: string[] = [];
  const base: InstallResult = { ...installed };
  delete base.kept;
  delete base.keptError;
  for (const previous of stale) {
    try {
      await removePrevious(host, { root, previous, lockWaitSec: options.lockWaitSec });
      removed.push(previous);
    } catch (error) {
      if (base.kept === undefined) {
        base.kept = previous;
        base.keptError = oneLine(error instanceof Error ? error.message : String(error));
      }
    }
  }
  return { ...base, outcome: "ready", pid: health.pid, socket: health.socket, restarted, removed };
}

// ---------------------------------------------------------------- step 9: remove

/**
 * Step 9: stops and disables the unit, confirms it is inactive (else refuses and deletes nothing), then deletes the
 * unit, the app folders, `current`, the pinned Node, satellite.json, peer.token and botlingd.token. Keeps the engines'
 * sign-ins, the user's folders and the rest of the data folder.
 */
export async function removeSatelliteInstall(loginHost: InstallHost, options: { root?: string; lockWaitSec?: number } = {}): Promise<void> {
  const host = posixShell(loginHost);
  const platform = await checkPlatform(host);
  const root = checkRoot(options.root ?? `${platform.home === "/" ? "" : platform.home}/.botling`);
  // The folder's own entries are deleted by name pattern below; the home folder (or /) is never taken for it, so a
  // wrong `root` cannot reach the user's files (review R08).
  if (root === "/" || root === platform.home) throw new SetupError("remove", `Not a satellite data folder: ${oneLine(root)} is ${root === "/" ? "/" : "the home folder"}.`);
  const { file } = unitPaths(platform.home);
  const wait = options.lockWaitSec ?? 120;
  if (!Number.isInteger(wait) || wait < 0 || wait > 3600) throw new SetupError("remove", "The install lock wait must be 0–3600 s.");
  const result = await host.exec(sh`set -u
root=${root}; unit=${file}; name=${SYSTEMD_UNIT_NAME}; wait=${wait}
command -v systemctl >/dev/null 2>&1 || exit 80
systemctl --user disable --now "$name" >/dev/null 2>&1 || true
state=$(systemctl --user is-active "$name" 2>/dev/null)
case "$state" in inactive|failed|unknown) ;; *) echo "the service is $state" >&2; exit 83;; esac
rm -f -- "$unit" || exit 72
systemctl --user daemon-reload >/dev/null 2>&1 || true
systemctl --user reset-failed "$name" >/dev/null 2>&1 || true
[ -e "$root" ] || [ -L "$root" ] || exit 0
[ -d "$root" ] && [ ! -L "$root" ] && cd -- "$root" || exit 72
exec 9>>install.lock || exit 72
if [ "$wait" = 0 ]; then flock -n 9; else flock -w "$wait" 9; fi || { echo 'install lock busy' >&2; exit 75; }
# Only names the installer makes: app-<64 hex>, node-v<x.y.z>, .stage-<mktemp>, .current-<pid> (review R08). Hex is
# spelled out: a range like a-f may take in other letters in some locales.
ours() {
  case $1 in
    app-*) h=\${1#app-}; [ \${#h} -eq 64 ] || return 1; case $h in *[!0123456789abcdef]*) return 1;; esac;;
    node-v*) v=\${1#node-v}; case $v in ""|*[!0-9.]*) return 1;; esac;;
    .stage-*) v=\${1#.stage-}; case $v in ""|*[!A-Za-z0-9]*) return 1;; esac;;
    .current-*) v=\${1#.current-}; case $v in ""|*[!0-9]*) return 1;; esac;;
    *) return 1;;
  esac
  return 0
}
for f in app-* node-v* .stage-* .current-*; do
  ours "$f" || continue
  if [ -e "$f" ] || [ -L "$f" ]; then rm -rf -- "$f" || exit 72; fi
done
rm -f -- current satellite.json peer.token botlingd.token || exit 72
exit 0`, { timeoutMs: 3 * STEP_TIMEOUT_MS, maxStdout: 4096 });
  if (result.code !== 0) fail(host, "remove", "Removing Botling", result);
}
