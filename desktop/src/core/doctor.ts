import { agyRuntimeStatus } from './agy-runtime-settings';
// Port of Sources/ClaudeCodeBotCore/Doctor.swift. No model calls, installs or sign-in changes.
import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import type { DoctorCheck, DoctorView, ProviderUpdate } from "../contract/doctor";
import { isAgy15Command } from "./agent/agy-worker-policy";
import { inspectInstall, latestVersion, PACKAGES, providerUpdater, versionEnv, type LatestSource, type Tool as Provider, type UpdateOutcome } from "./provider-update";
import { childEnvironment } from "./agent/runner";
import { resolveExecutable } from "./process/executable";

export const DOCTOR_TIMEOUT_MS = 10_000;
type Tool = "claude" | "codex";
export interface CommandResult { output: string; exitCode: number; timedOut: boolean }
export type Run = (path: string, args: string[], timeout: number, env?: Record<string, string>) => Promise<CommandResult | null>;
type Auth = { state: "signedIn"; how: string } | { state: "signedOut" | "unknown" };
const tools = {
  claude: {
    name: "Claude Code", package: "@anthropic-ai/claude-code", minimum: "2.1.111", reason: "the oldest that takes --effort xhigh",
    auth: ["auth", "status"], required: true, login: "auth login", update: "update", pathEnv: "BOTLING_CLAUDE_PATH", parseAuth: parseClaudeAuth,
  },
  codex: {
    name: "Codex", package: "@openai/codex", minimum: "0.99.0", reason: "the oldest whose codex exec takes --ephemeral",
    auth: ["login", "status"], required: false, login: "login", update: null, pathEnv: "BOTLING_CODEX_PATH", parseAuth: parseCodexAuth,
  },
};
export const cliVersion = (text: string | null): string | null => text?.match(/\d+(\.\d+)+/)?.[0] ?? null;
export function compareVersions(a: string, b: string): number {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}
export function parseLatest(output: string): string | null {
  const last = output.trim().split(/\r?\n/).at(-1)?.trim() ?? "";
  return /^\d+(\.\d+)+$/.test(last) ? last : null;
}
function parseClaudeAuth(output: string): Auth {
  try {
    const value = JSON.parse(output.slice(output.indexOf("{"), output.lastIndexOf("}") + 1));
    if (typeof value.loggedIn !== "boolean") return { state: "unknown" };
    if (!value.loggedIn) return { state: "signedOut" };
    const method = typeof value.authMethod === "string" ? value.authMethod : "";
    const plan = typeof value.subscriptionType === "string" ? ` (${value.subscriptionType})` : "";
    return { state: "signedIn", how: method === "claude.ai" ? `Claude subscription${plan}` : /api/i.test(method) ? "API key" : method || "signed in" };
  } catch { return { state: "unknown" }; }
}
function parseCodexAuth(output: string, exitCode: number): Auth {
  if (exitCode !== 0) return { state: /not logged in/i.test(output) ? "signedOut" : "unknown" };
  const how = output.split(/\r?\n/).find(line => line.includes("Logged in using "))?.split("Logged in using ")[1] ?? "";
  return { state: "signedIn", how: /API key/i.test(how) ? "API key" : /ChatGPT/i.test(how) ? "ChatGPT" : how.trim().split(/\s+/)[0] || "signed in" };
}
export function parseAuth(tool: Tool, output: string, exitCode: number): Auth {
  return tools[tool].parseAuth(output, exitCode);
}
export const quoted = (path: string) => process.platform === "win32" ? `"${path.replaceAll('"', '""')}"` : `'${path.replaceAll("'", "'\\''")}'`;
/** `updateCommand`: what updates this very install, when it is known (provider-update.ts). */
export function evaluate(tool: Tool, path: string | null, versionResult: CommandResult | null, auth: Auth, latest: string | null, updateCommand?: string | null): DoctorCheck {
  const spec = tools[tool];
  const check: DoctorCheck = { tool, name: spec.name, isRequired: spec.required, minimum: spec.minimum, status: "ok", version: null, path, auth: null, latest, summary: "", fix: null };
  const install = `npm i -g ${spec.package}@latest`;
  // null: an install nothing is known to update, so no command is offered.
  const update = updateCommand !== undefined ? updateCommand : spec.update && path ? `${quoted(path)} ${spec.update}` : install;
  if (!path) return { ...check, status: check.isRequired ? "failing" : "warning", summary: check.isRequired ? "Not found. Bots can't start without it." : "Not found. It is optional.", fix: install };
  if (auth.state === "signedIn") check.auth = auth.how;
  const version = versionResult && !versionResult.timedOut && versionResult.exitCode === 0 ? cliVersion(versionResult.output) : null;
  if (!version) return { ...check, status: "warning", summary: versionResult?.timedOut ? `Found, but \`${tool} --version\` did not answer in 10 s.` : "Found, but its version could not be read." };
  check.version = version;
  if (compareVersions(version, spec.minimum) < 0) return { ...check, status: "failing", summary: `Version ${version} is older than ${spec.minimum}, ${spec.reason}.`, fix: update };
  const login = `${quoted(path)} ${spec.login}`;
  if (auth.state !== "signedIn") return { ...check, status: auth.state === "signedOut" ? "failing" : "warning", summary: auth.state === "signedOut" ? "Not signed in." : "Couldn't tell whether it is signed in.", fix: login };
  check.summary = `Signed in with ${auth.how}.`;
  if (latest && compareVersions(version, latest) < 0) { check.summary += ` ${latest} is available.`; check.fix = update; }
  return check;
}

/** Same environment, override and executable search as the bot heads; never source a shell. */
export function locateExecutable(command: string, env = childEnvironment()): string | null {
  const resolved = resolveExecutable(command, env);
  const candidates = process.platform === "win32" && !isAbsolute(resolved)
    ? (env.PATH ?? "").split(delimiter).filter(isAbsolute).flatMap(folder => ["", ...(env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")].map(ext => join(folder, resolved + ext)))
    : [resolved];
  return candidates.find(path => {
    if (!isAbsolute(path)) return false;
    try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
  }) ?? null;
}
export const runCommand: Run = (path, args, timeout, extra) => new Promise(resolve => {
  const env = childEnvironment({ NO_COLOR: "1", ...extra });
  env.PATH = [dirname(path), env.PATH ?? ""].join(delimiter);
  const child = execFile(path, args, { env, timeout, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, windowsHide: true, encoding: "utf8" }, (error, stdout, stderr) => {
    if (error && typeof error.code === "string") { resolve(null); return; }
    resolve({ output: stdout + stderr, exitCode: typeof error?.code === "number" ? error.code : error ? 1 : 0, timedOut: !!error?.killed });
  });
  child.stdin?.end();
});
export class Doctor {
  constructor(private options: {
    locate?: (tool: Tool) => string | null; run?: Run; latest?: (source: LatestSource) => Promise<string | null>; home?: string;
    agy?: () => ReturnType<typeof agyRuntimeStatus>;
  } = {}) {}
  async check(includeLatest: boolean): Promise<DoctorCheck[]> {
    const run = this.options.run ?? runCommand;
    const latestOf = async (source: LatestSource | null) => includeLatest && source
      ? cliVersion(await (this.options.latest ?? (value => latestVersion(value, { run })))(source).catch(() => null)) : null;
    const checks = await Promise.all((["claude", "codex"] as const).map(async tool => {
      const spec = tools[tool];
      const path = this.options.locate ? this.options.locate(tool) : locateExecutable(process.env[spec.pathEnv] ?? tool);
      const install = path ? inspectInstall(tool, path, { home: this.options.home }) : null;
      const [version, auth, latest] = await Promise.all([
        path ? run(path, ["--version"], DOCTOR_TIMEOUT_MS) : null, path ? run(path, spec.auth, DOCTOR_TIMEOUT_MS) : null,
        latestOf(install ? install.latest : { from: "npm", name: PACKAGES[tool] })]);
      const check = evaluate(tool, path, version, auth && !auth.timedOut ? parseAuth(tool, auth.output, auth.exitCode) : { state: "unknown" }, latest, install?.copy);
      // An npm or brew install that no longer starts keeps its command: running it again repairs it.
      const repair = !check.version && install?.run && install.run.file !== path ? { fix: install.copy } : {};
      return { ...check, ...repair, ...(install?.block ? { updateBlocked: install.block } : {}), ...(install?.copy ? { updateCommand: install.copy } : {}) };
    }));
    checks.push(await this.antigravity(run, latestOf));
    return checks;
  }

  /** The standalone agy says its own version and can update itself; the ACP 1.4.3 runtime is the one Botling tested. */
  private async antigravity(run: Run, latestOf: (source: LatestSource | null) => Promise<string | null>): Promise<DoctorCheck> {
    const agy = this.options.agy?.() ?? agyRuntimeStatus({}, process.cwd());
    const check: DoctorCheck = { tool: "antigravity", name: "Antigravity", isRequired: false, minimum: "1.4.3",
      status: agy.valid ? "ok" : "warning", version: agy.valid ? "1.4.3" : null, path: agy.effective,
      auth: null, latest: null, summary: agy.message + (agy.override ? " BOTLING_AGY_ACP_PATH is active; remove it and restart Botling to use automatic local installation." : ""), fix: null };
    if (!agy.valid || !agy.effective) return check;
    if (!isAgy15Command(agy.effective)) return { ...check, updateBlocked: "pinned" };
    const install = inspectInstall("antigravity", agy.effective, { home: this.options.home });
    const [result, latest] = await Promise.all([run(agy.effective, ["--version"], DOCTOR_TIMEOUT_MS, versionEnv("antigravity")), latestOf(install.latest)]);
    const block = install.block ?? (latest && !latest.startsWith("1.") ? "unsupported" : null);
    const version = result && !result.timedOut && result.exitCode === 0 ? cliVersion(result.output) : null;
    return { ...check, minimum: "1.5", version, latest, ...(block ? { updateBlocked: block } : {}), ...(install.copy ? { updateCommand: install.copy } : {}) };
  }
}

export class DoctorModel {
  private state: DoctorView = { checks: [], isRunning: false, checkedAt: null, includedLatest: false, needsAttention: false };
  private pending: Promise<DoctorView> | null = null;
  private readonly updating = new Set<Provider>();
  /** The command of an update that was stopped half way. */
  private readonly commands = new Map<Provider, string>();
  constructor(private doctor: Pick<Doctor, "check"> = new Doctor(), private changed: (view: DoctorView) => void = () => {},
    private runUpdate: (tool: Provider, confirmed: boolean) => Promise<UpdateOutcome> = providerUpdater()) {}
  /** How many updates run now: a restart of the app would cut them off. */
  get updatesUnderWay(): number { return this.updating.size; }
  view(): DoctorView { return this.state; }
  async run(includeLatest: boolean): Promise<DoctorView> {
    if (this.pending) {
      await this.pending;
      if (includeLatest && !this.state.includedLatest) return this.run(true);
      return this.state;
    }
    this.state = { ...this.state, isRunning: true }; this.changed(this.state);
    this.pending = (async () => {
      try {
        const checks = (await this.doctor.check(includeLatest)).map(check => {
          // What was stopped half way may not be found any more: the command shown still names that very install.
          const command = this.commands.get(check.tool);
          return command && !check.version ? { ...check, fix: command } : check;
        });
        this.state = { ...this.state, checks, isRunning: false, checkedAt: Date.now(), includedLatest: includeLatest,
          needsAttention: checks.some(check => check.isRequired && check.status === "failing") };
        return this.state;
      } finally {
        this.pending = null;
        this.state = { ...this.state, isRunning: false };
        this.changed(this.state);
      }
    })();
    return this.pending;
  }
  /**
   * Starts an update and answers at once: it goes on whatever page is shown, and `changed` tells how it ended. A call
   * while that program's update runs starts nothing. `confirmed`: the user has seen what is at work and said yes, or
   * (false) no, and the question is forgotten.
   */
  update(tool: Provider, confirmed?: boolean): DoctorView {
    if (this.updating.has(tool)) return this.state;
    if (confirmed === false) {
      const { [tool]: asked, ...updates } = this.state.updates ?? {};
      if (asked?.state === "confirm") { this.state = { ...this.state, updates }; this.changed(this.state); }
      return this.state;
    }
    this.updating.add(tool);
    const from = this.state.checks.find(check => check.tool === tool)?.version ?? null;
    const say = (update: ProviderUpdate) => { this.state = { ...this.state, updates: { ...this.state.updates, [tool]: update } }; this.changed(this.state); };
    say({ state: "running", from, to: null, reason: null, detail: null });
    void (async () => {
      const { command, ...outcome } = await this.runUpdate(tool, confirmed === true).catch((error): UpdateOutcome => {
        const detail = String(error instanceof Error ? error.message : error).split("\n")[0]!.slice(0, 300);
        return { state: "failed", from, to: null, reason: "exit", detail };
      });
      if (command) this.commands.set(tool, command);
      else if (outcome.state === "done") this.commands.delete(tool);
      if (outcome.state !== "confirm") {
        // A check under way may have read the old version: wait for it, then read again before saying how it ended.
        await this.pending?.catch(() => {});
        await this.run(true).catch(() => {});
      }
      this.updating.delete(tool);
      say(outcome);
    })();
    return this.state;
  }
}
