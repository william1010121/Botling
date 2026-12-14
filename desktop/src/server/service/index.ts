// Login-item service management for botlingd (M6-08, M6-07c, D74): LaunchAgent on macOS, systemd user unit on Linux.
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { isPackagedElectron } from "../packaged-electron";
import { botlingdPaths } from "../session/paths";
import { DEFAULT_SERVICE_LABEL, launchAgentPath, launchAgentPlist, serviceLabel } from "./launchd";
import { SYSTEMD_UNIT_NAME, systemdUnit, systemdUnitPath } from "./systemd";

export { DEFAULT_APP_ID, DEFAULT_SERVICE_LABEL, launchAgentPath, launchAgentPlist, serviceLabel } from "./launchd";
export { SYSTEMD_UNIT_NAME, systemdUnit, systemdUnitPath } from "./systemd";

export interface ServiceSpec {
  program: string;
  args: string[];
  env: Record<string, string>;
  dataDir: string;
  label: string;
}

export type ServiceRunner = (cmd: string, args: string[]) => Promise<{ code: number; out: string }>;
export interface ServiceOptions { platform?: NodeJS.Platform; home?: string; uid?: number; label?: string }
export type ServiceStatus = "running" | "installed, not running" | "not installed";

export class ServiceError extends Error {
  constructor(message: string, readonly exitCode = 1) {
    super(message);
    this.name = "ServiceError";
  }
}

export function execServiceRunner(cmd: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(cmd, args, { encoding: "utf8" }, (error, stdout, stderr) => {
      const out = `${stdout ?? ""}${stderr ?? ""}`;
      if (!error) return resolvePromise({ code: 0, out });
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return rejectPromise(error);
      const code = typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1;
      resolvePromise({ code, out });
    });
  });
}

export interface BotlingdProgramOptions {
  packaged?: boolean;
  execPath?: string;
  script?: string;
}

/**
 * Program + arguments for the login-item service:
 * - packaged: `[process.execPath, "--botlingd", "start"]` (runAsNode fuse stays off);
 * - developer: `[process.execPath, <realpath of script>, "start"]`.
 */
export function botlingdProgram(
  scriptOrOptions: string | BotlingdProgramOptions = process.argv[1],
  options: Omit<BotlingdProgramOptions, "script"> = {},
): { program: string; args: string[] } {
  const opts: BotlingdProgramOptions = typeof scriptOrOptions === "string" || scriptOrOptions === undefined
    ? { ...options, script: scriptOrOptions }
    : scriptOrOptions;
  const program = opts.execPath ?? process.execPath;
  const packaged = opts.packaged ?? isPackagedElectron();
  if (packaged) return { program, args: ["--botlingd", "start"] };
  const script = opts.script ?? process.argv[1];
  if (!script) throw new ServiceError("Cannot determine the running botlingd script path.");
  let resolved: string;
  try { resolved = realpathSync(script); } catch { resolved = resolve(script); }
  return { program, args: [resolved, "start"] };
}

/** Only the data-folder, socket (when set), optional ELECTRON_RUN_AS_NODE=1 (dev only), and BOTLING_SERVICE=1. */
export function serviceEnv(
  env: Record<string, string | undefined>,
  options: { packaged?: boolean } = {},
): Record<string, string> {
  const packaged = options.packaged ?? isPackagedElectron();
  const out: Record<string, string> = {};
  if (env.BOTLING_SERVER_DATA_DIR) out.BOTLING_SERVER_DATA_DIR = resolve(env.BOTLING_SERVER_DATA_DIR);
  else if (env.BOTLING_DATA_DIR) out.BOTLING_DATA_DIR = resolve(env.BOTLING_DATA_DIR);
  if (env.BOTLING_SERVER_SOCKET) out.BOTLING_SERVER_SOCKET = resolve(env.BOTLING_SERVER_SOCKET);
  if (!packaged && env.ELECTRON_RUN_AS_NODE && env.ELECTRON_RUN_AS_NODE !== "0") out.ELECTRON_RUN_AS_NODE = "1";
  out.BOTLING_SERVICE = "1";
  return out;
}

export function buildServiceSpec(
  env: Record<string, string | undefined>,
  options: {
    appId?: string;
    label?: string;
    program?: { program: string; args: string[] };
    packaged?: boolean;
    execPath?: string;
    script?: string;
  } = {},
): ServiceSpec {
  const packaged = options.packaged ?? isPackagedElectron();
  if (packaged && !options.label && !options.appId) {
    throw new ServiceError("Packaged botlingd service requires the v3 appId.");
  }
  const paths = botlingdPaths(env);
  const { program, args } = options.program ?? botlingdProgram({
    packaged,
    execPath: options.execPath,
    script: options.script,
  });
  const label = options.label ?? (options.appId ? serviceLabel(options.appId) : DEFAULT_SERVICE_LABEL);
  return { program, args, env: serviceEnv(env, { packaged }), dataDir: resolve(paths.dataDir), label };
}

/** The login-shell probe's line (`env` output): the last line that starts with it is the PATH; profile output before it is ignored. */
export const LOGIN_PATH_MARK = "PATH=";
const LOGIN_PATH_MAX_BYTES = 8192;

/**
 * The PATH a satellite's login shell gives (`"$SHELL" -lc 'exec env'`, design P step 5), from the probe's output: the
 * last line that starts with LOGIN_PATH_MARK. Refused (fail closed) when there is none, or the value is empty, over
 * 8 KiB, has a control character, or has an entry that is not an absolute path (a relative entry would make the
 * service's command lookup depend on its working folder).
 */
export function parseLoginPath(output: string): string {
  const line = output.split("\n").reverse().find((row) => row.startsWith(LOGIN_PATH_MARK));
  if (line === undefined) throw new ServiceError("The login shell printed no PATH.");
  const value = line.slice(LOGIN_PATH_MARK.length).replace(/\r$/, "");
  // eslint-disable-next-line no-control-regex
  if (!value || Buffer.byteLength(value) > LOGIN_PATH_MAX_BYTES || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ServiceError("The login shell's PATH is empty, too long or has control characters.");
  }
  if (value.split(":").some((entry) => !entry.startsWith("/"))) throw new ServiceError("The login shell's PATH has an entry that is not an absolute path.");
  return value;
}

/**
 * The systemd user unit of a satellite's `botlingd` (design P step 5): the pinned Node runs `<root>/current/server/
 * main.cjs start` (through `current`, so a restart picks up a newly switched bundle; never the resolved `app-<hash>`).
 * Its environment is the data folder (set by setup, not read from the SSH session), BOTLING_SERVICE=1, and the login
 * shell's PATH, and nothing else: no SSH_AUTH_SOCK, no DISPLAY, no SSH_* or other session variables.
 */
export function satelliteServiceSpec(options: { root: string; nodeBin: string; loginPath: string }): ServiceSpec {
  const root = options.root.replace(/\/+$/, "");
  if (!root.startsWith("/") || root.split("/").includes("..")) throw new ServiceError("The satellite's data folder is not an absolute path.");
  if (!options.nodeBin.startsWith(`${root}/`)) throw new ServiceError("The satellite's Node must be the pinned one under its data folder.");
  // A line break would end the unit's ExecStart= or Environment= line and start a directive of its own (review R08).
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(root) || /[\u0000-\u001f\u007f]/.test(options.nodeBin)) throw new ServiceError("The satellite's data folder or Node path has a control character.");
  const loginPath = parseLoginPath(`${LOGIN_PATH_MARK}${options.loginPath}`);
  return {
    program: options.nodeBin,
    args: [`${root}/current/server/main.cjs`, "start"],
    env: { BOTLING_SERVER_DATA_DIR: root, BOTLING_SERVICE: "1", PATH: loginPath },
    dataDir: root,
    label: SYSTEMD_UNIT_NAME,
  };
}

function resolvePlatform(options: ServiceOptions): "darwin" | "linux" {
  const platform = options.platform ?? process.platform;
  if (platform === "darwin" || platform === "linux") return platform;
  throw new ServiceError("botlingd service is for macOS and Linux.", 2);
}

function resolveUid(options: ServiceOptions): number {
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) throw new ServiceError("Cannot determine the current user id.");
  return uid;
}

export async function install(spec: ServiceSpec, run: ServiceRunner = execServiceRunner, options: ServiceOptions = {}): Promise<string> {
  const platform = resolvePlatform(options);
  const home = options.home ?? homedir();
  if (platform === "darwin") {
    const uid = resolveUid(options);
    const path = launchAgentPath(home, spec.label);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, launchAgentPlist(spec), { mode: 0o644 });
    chmodSync(path, 0o644);
    await run("launchctl", ["bootout", `gui/${uid}/${spec.label}`]);
    const boot = await run("launchctl", ["bootstrap", `gui/${uid}`, path]);
    if (boot.code !== 0) throw new ServiceError(`launchctl bootstrap failed (${boot.code}): ${boot.out.trim() || "unknown error"}`);
    return path;
  }
  const path = systemdUnitPath(home);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, systemdUnit(spec), { mode: 0o644 });
  chmodSync(path, 0o644);
  const reload = await run("systemctl", ["--user", "daemon-reload"]);
  if (reload.code !== 0) throw new ServiceError(`systemctl --user daemon-reload failed (${reload.code}): ${reload.out.trim() || "unknown error"}`);
  const enable = await run("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT_NAME]);
  if (enable.code !== 0) throw new ServiceError(`systemctl --user enable --now failed (${enable.code}): ${enable.out.trim() || "unknown error"}`);
  return path;
}

export async function uninstall(run: ServiceRunner = execServiceRunner, options: ServiceOptions = {}): Promise<void> {
  const platform = resolvePlatform(options);
  const home = options.home ?? homedir();
  if (platform === "darwin") {
    const uid = resolveUid(options);
    const label = options.label ?? DEFAULT_SERVICE_LABEL;
    await run("launchctl", ["bootout", `gui/${uid}/${label}`]);
    rmSync(launchAgentPath(home, label), { force: true });
    return;
  }
  await run("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT_NAME]);
  rmSync(systemdUnitPath(home), { force: true });
  const reload = await run("systemctl", ["--user", "daemon-reload"]);
  if (reload.code !== 0) throw new ServiceError(`systemctl --user daemon-reload failed (${reload.code}): ${reload.out.trim() || "unknown error"}`);
}

export async function status(run: ServiceRunner = execServiceRunner, options: ServiceOptions = {}): Promise<ServiceStatus> {
  const platform = resolvePlatform(options);
  const home = options.home ?? homedir();
  if (platform === "darwin") {
    const uid = resolveUid(options);
    const label = options.label ?? DEFAULT_SERVICE_LABEL;
    const path = launchAgentPath(home, label);
    const print = await run("launchctl", ["print", `gui/${uid}/${label}`]);
    if (print.code === 0) return /\bstate\s*=\s*running\b/i.test(print.out) ? "running" : "installed, not running";
    return existsSync(path) ? "installed, not running" : "not installed";
  }
  const active = await run("systemctl", ["--user", "is-active", SYSTEMD_UNIT_NAME]);
  if (active.code === 0) return "running";
  return existsSync(systemdUnitPath(home)) ? "installed, not running" : "not installed";
}

export async function serviceCommand(
  args: string[],
  env: Record<string, string | undefined>,
  out: (line: string) => void,
  deps: {
    run?: ServiceRunner;
    options?: ServiceOptions;
    program?: { program: string; args: string[] };
    packaged?: boolean;
    appId?: string;
    execPath?: string;
  } = {},
): Promise<void> {
  const [sub, ...extra] = args;
  if (sub !== "install" && sub !== "uninstall" && sub !== "status") {
    throw new ServiceError(`unknown service command "${sub ?? ""}" (use: botlingd service install | uninstall | status)`, 2);
  }
  if (extra.length) throw new ServiceError("service takes one subcommand: install | uninstall | status", 2);
  const run = deps.run ?? execServiceRunner;
  const label = deps.options?.label ?? (deps.appId ? serviceLabel(deps.appId) : undefined);
  const options: ServiceOptions = label ? { ...deps.options, label } : (deps.options ?? {});
  if (sub === "install") {
    const spec = buildServiceSpec(env, {
      label: options.label,
      appId: deps.appId,
      program: deps.program,
      packaged: deps.packaged,
      execPath: deps.execPath,
    });
    const path = await install(spec, run, options);
    out(`installed: botlingd starts at login (${path})`);
  } else if (sub === "uninstall") {
    await uninstall(run, options);
    out("removed: botlingd no longer starts at login");
  } else {
    out(await status(run, options));
  }
}
