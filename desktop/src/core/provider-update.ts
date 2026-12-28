// Settings → Engine setup's updates: the programs Botling starts its bots with (Claude Code, Codex, Antigravity's agy),
// each updated on the very executable the bots start, by the command that owns that install, and only when the user asks.
// An install Botling cannot keep on that path is refused, never replaced by another way of installing.

/*! @license
 * How an install is recognised (npm global prefix, Homebrew keg, native installers, agy's release manifest) and which
 * command updates it follow T3 Code (https://github.com/pingdotgg/t3code, commit 024a39d71d02), used under the MIT License:
 *
 * MIT License
 *
 * Copyright (c) 2026 T3 Tools Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
 * documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
 * rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
 * persons to whom the Software is furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
 * Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
 * WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
 * COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
 * OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */
import { accessSync, constants, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { UPDATE_MINUTES, type DoctorCheck, type ProviderUpdate, type UpdateBlock } from "../contract/doctor";
import { isAgy15Command } from "./agent/agy-worker-policy";
import { childEnvironment } from "./agent/runner";
import { cliVersion, compareVersions, DOCTOR_TIMEOUT_MS, locateExecutable, parseLatest, quoted, runCommand, type Run } from "./doctor";
import { endTree, processTreeAdapter, type TreeHandle } from "./process/tree";

export type Tool = DoctorCheck["tool"];
export const PACKAGES = { claude: "@anthropic-ai/claude-code", codex: "@openai/codex" } as const;
const CODEX_CHANNEL = "https://releases.openai.com/codex/channels/latest";
const AGY_MANIFEST = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json";
const OUTPUT_KEPT = 8_192;
/** What `claude update` (2.1.354) says when its channel has nothing newer than the version that runs. */
const NOTHING_NEWER: Partial<Record<Tool, RegExp>> = { claude: /Claude Code is up to date|which is newer than/ };
/** Where an override of the program the bots start is read. */
const PATH_ENV = { claude: "BOTLING_CLAUDE_PATH", codex: "BOTLING_CODEX_PATH" } as const;

/** Where the newest version of one install is read: each way of installing has its own release channel. */
export type LatestSource =
  | { from: "npm"; name: string }
  | { from: "codexChannel" }
  | { from: "brew"; brew: string; name: string; cask: boolean }
  | { from: "agyManifest" };

export interface Install {
  /** Why it cannot be updated from here (null: `run` updates it). */
  block: UpdateBlock | null;
  run: { file: string; args: string[]; env?: Record<string, string | undefined> } | null;
  /** The command the user can run instead. */
  copy: string | null;
  /** What installs it again with the program gone: kept after an update that was stopped half way. */
  again: string | null;
  /** Installs with one key are updated one at a time. */
  lockKey: string;
  /** The update removes or overwrites files a running process may still open: ask before it while work is under way. */
  replaces: boolean;
  latest: LatestSource | null;
}

/** The Homebrew formulae and casks that are the engine itself. A keg of anything else (mise, volta) only holds a shim. */
const KEGS = { claude: /^claude-code(@.+)?$/, codex: /^codex(@.+)?$/ };

const isExecutable = (path: string) => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } };

/** `<prefix>/lib/node_modules/<package>/…` is npm's global layout; a project's own node_modules is not. */
function npmPrefix(path: string, name: string): string | null {
  const at = path.toLowerCase().lastIndexOf(`/lib/node_modules/${name}/`);
  if (at <= 0 || path.slice(0, at).toLowerCase().includes("/node_modules/")) return null;
  const miseTool = /\/mise\/installs\/([^/]+)\/[^/]+$/.exec(path.slice(0, at))?.[1];
  return miseTool && miseTool !== "node" ? null : path.slice(0, at);
}

/** How the program at `path` was installed, read from where its links lead. */
export function inspectInstall(tool: Tool, path: string, options: { home?: string; npm?: () => string | null } = {}): Install {
  const home = options.home ?? homedir();
  const channel: LatestSource | null = tool === "antigravity" ? null : { from: "npm", name: PACKAGES[tool] };
  const refused = (block: UpdateBlock, copy: string | null, latest: LatestSource | null = channel): Install =>
    ({ block, run: null, copy, again: null, lockKey: `refused:${tool}`, replaces: false, latest });
  const runs = (run: NonNullable<Install["run"]>, rest: Omit<Install, "block" | "run">): Install => ({ block: null, run, ...rest });
  const own = `${quoted(path)} update`;
  let real: string, realHome: string;
  try { real = realpathSync.native(path); realHome = realpathSync.native(home); }
  catch { return refused("other", null); }

  if (tool === "antigravity") {
    // The pinned ACP 1.4.3 runtime stays as it is; only the standalone agy of Google's installer updates itself.
    if (!isAgy15Command(path)) return refused("pinned", null, null);
    const latest: LatestSource = { from: "agyManifest" };
    if (real !== join(realHome, ".local/bin/agy")) return refused("other", null, latest);
    return runs({ file: path, args: ["update"], env: { AGY_CLI_DISABLE_AUTO_UPDATE: undefined } }, { copy: own, again: null, lockKey: "native:antigravity", replaces: true, latest });
  }

  const slash = real.replaceAll("\\", "/"), name = PACKAGES[tool];
  const keg = /^(.*)\/(cellar|caskroom)\/([^/]+)\/[^/]+\//i.exec(slash);
  // Global packages of a Homebrew Node are npm's, not that keg's.
  if (keg && !/^node(@\d+)?$/.test(keg[3]!)) {
    const [, root, kind, formula] = keg as unknown as [string, string, string, string];
    if (!KEGS[tool].test(formula)) return refused("other", null);
    const cask = kind.toLowerCase() === "caskroom", brew = join(root, "bin/brew");
    const args = cask ? ["upgrade", "--cask", formula] : ["upgrade", formula], copy = `brew ${args.join(" ")}`;
    if (!isExecutable(brew)) return refused("homebrew", copy);
    return runs({ file: brew, args }, { copy, again: copy, lockKey: `brew:${root}`, replaces: true, latest: { from: "brew", brew, name: formula, cask } });
  }
  const prefix = npmPrefix(slash, name);
  // A prefix under PNPM_HOME is npm's own; otherwise these two are refused with their own command.
  if (!prefix) {
    if (slash.includes("/.bun/")) return refused("bun", `bun i -g ${name}@latest`);
    if (/\/pnpm\//i.test(slash)) return refused("pnpm", `pnpm add -g ${name}@latest`);
  }

  // Each program's own installers (engine differences are a table, docs/engine-contract.md).
  const claude = (): Install => {
    // `claude update` updates Anthropic's native installer (which keeps the running version's file), its local install
    // under ~/.claude/local, and npm's global packages. A package inside a project is that project's.
    const native = real.startsWith(join(realHome, ".local/share/claude/versions") + sep);
    const local = real.startsWith(join(realHome, ".claude/local") + sep) && slash.includes(`/node_modules/${name}/`);
    const npm = prefix !== null || local;
    if (!native && !npm) return refused("other", null);
    // `claude update` is that very program; npm puts either npm install back without it. The native installer has no such command here.
    const again = prefix ? `npm i -g --prefix ${quoted(prefix)} ${name}@latest`
      : local ? `npm i --prefix ${quoted(join(realHome, ".claude/local"))} ${name}@latest` : null;
    return runs({ file: path, args: ["update"] }, { copy: own, again, lockKey: native ? "native:claude" : `npm:${prefix ?? real}`, replaces: npm, latest: channel });
  };
  const codex = (): Install => {
    // Codex's own installer keeps releases that are in use.
    const standalone = /^(.*)\/packages\/standalone\//i.exec(slash)?.[1];
    if (standalone !== undefined) {
      const run = { file: path, args: ["update"], env: { CODEX_HOME: standalone || "/" } };
      return runs(run, { copy: own, again: null, lockKey: "native:codex", replaces: false, latest: { from: "codexChannel" } });
    }
    if (!prefix) return refused("other", null);
    const beside = join(prefix, "bin/npm");
    const npm = isExecutable(beside) ? beside : (options.npm ?? (() => locateExecutable("npm")))();
    const copy = `npm i -g --prefix ${quoted(prefix)} ${name}@latest`;
    if (!npm) return refused("noNpm", copy);
    return runs({ file: npm, args: ["install", "-g", "--prefix", prefix, `${name}@latest`] }, { copy, again: copy, lockKey: `npm:${prefix}`, replaces: true, latest: channel });
  };
  return { claude, codex }[tool]();
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOCTOR_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

export interface LatestOptions { run?: Run; npm?: () => string | null; fetchText?: (url: string) => Promise<string> }

/** The newest version that install would get, or null when it cannot be read. */
export async function latestVersion(source: LatestSource, options: LatestOptions = {}): Promise<string | null> {
  const run = options.run ?? runCommand;
  const output = async (path: string | null, args: string[]) => {
    const result = path ? await run(path, args, DOCTOR_TIMEOUT_MS) : null;
    return result && !result.timedOut && result.exitCode === 0 ? result.output : null;
  };
  const released = (version: unknown, pattern = /^\d+(\.\d+)+$/) => typeof version === "string" ? pattern.exec(version)?.[0] ?? null : null;
  try {
    if (source.from === "npm") return parseLatest(await output((options.npm ?? (() => locateExecutable("npm")))(), ["view", source.name, "version"]) ?? "");
    if (source.from === "brew") {
      const text = await output(source.brew, ["info", "--json=v2", source.name]) ?? "";
      const info = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
      return released(source.cask ? String(info.casks?.[0]?.version).split(",")[0] : info.formulae?.[0]?.versions?.stable);
    }
    const value = JSON.parse(await (options.fetchText ?? fetchText)(source.from === "codexChannel" ? CODEX_CHANNEL : AGY_MANIFEST));
    return source.from === "codexChannel" ? released(String(value.tag_name).replace(/^rust-v/, "")) : released(value.version);
  } catch { return null; }
}

/** One line without colour codes or control characters. */
const clean = (line: string) => line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ").trim().slice(0, 300);
const outputLines = (output: string) => output.split(/[\r\n]+/).map(clean).filter(Boolean);
/** The line of a failed command that says why: npm ends with where its log is, so its own error line is picked. */
function failure(output: string): { reason: "exit" | "permission"; detail: string | null } {
  const lines = outputLines(output);
  const denied = lines.find(line => /\b(EACCES|EPERM)\b.*(denied|not permitted)/i.test(line));
  if (denied) return { reason: "permission", detail: denied };
  const code = lines.map(line => /^npm (?:error|ERR!) code (\S+)/.exec(line)?.[1]).find(Boolean);
  const said = code && lines.map(line => /^npm (?:error|ERR!) (?!code |syscall |path |errno )(.+)/.exec(line)?.[1]).find(Boolean);
  return { reason: "exit", detail: said ? `${code}: ${said}` : lines.at(-1) ?? null };
}

export interface UpdaterOptions {
  /** The executable the bots start. */
  locate?: (tool: Tool) => string | null;
  /** The Antigravity runtime the bots start, when Botling can start it. */
  agy?: () => string | null;
  home?: string;
  timeoutMs?: number;
  run?: Run;
  /** What runs on that engine now, asked right before an update that would replace its files. */
  busy?: (tool: Tool) => { workers: number; turns: number };
  latest?: (source: LatestSource) => Promise<string | null>;
  /** Throws when Botling cannot start the agy now at `path` (its signature, its helper). */
  validate?: (path: string) => void;
}

/** The line of a program that did not start that says why: Node ends with its own version, after the stack. */
function startError(output: string): string | null {
  const lines = outputLines(output);
  return lines.find(line => /^(\w*Error\b|error:)/i.test(line)) ?? lines.findLast(line => !/^(at |Node\.js v|\^)/.test(line)) ?? null;
}

/** `command`: what installs it again, kept for an update that was stopped half way. */
export type UpdateOutcome = ProviderUpdate & { command?: string };

/** Asking agy anything but `update` must not let it update itself. */
export const versionEnv = (tool: Tool) => tool === "antigravity" ? { AGY_CLI_DISABLE_AUTO_UPDATE: "1" } : undefined;

export function providerUpdater(options: UpdaterOptions = {}): (tool: Tool, confirmed?: boolean) => Promise<UpdateOutcome> {
  const locate = options.locate ?? ((tool: Tool) => tool === "antigravity" ? options.agy?.() ?? null
    : locateExecutable(process.env[PATH_ENV[tool]] ?? tool));
  const versionOf = async (tool: Tool, path: string) => {
    const env = versionEnv(tool);
    const result = await (options.run ?? runCommand)(path, ["--version"], DOCTOR_TIMEOUT_MS, ...(env ? [env] as const : []));
    // A program that fails has no version: the numbers in its error (Node's own version) are not it.
    const started = !!result && !result.timedOut && result.exitCode === 0;
    return { version: started ? cliVersion(result.output) : null, error: result && !started ? startError(result.output) : null };
  };
  const inspect = (tool: Tool, path: string) => inspectInstall(tool, path, { home: options.home });
  // The last update of each install: the next one of that install waits for it.
  const queue = new Map<string, Promise<unknown>>();
  // Updates that outlived their time limit: none of that install starts until the process group is confirmed gone.
  const stuck = new Map<string, TreeHandle>();

  async function one(tool: Tool, confirmed: boolean, key: string): Promise<UpdateOutcome> {
    let from: string | null = null;
    const failed = (reason: NonNullable<ProviderUpdate["reason"]>, detail: string | null = null): ProviderUpdate => ({ state: "failed", from, to: null, reason, detail });
    const done = (to: string): ProviderUpdate => ({ state: "done", from, to, reason: null, detail: null });
    const held = stuck.get(key);
    if (held && !(await endTree(held))) return failed("timeout");
    stuck.delete(key);
    const path = locate(tool);
    if (!path) return failed("notFound");
    const install = inspect(tool, path);
    if (!install.run) return failed(install.block ?? "other");
    const found = await versionOf(tool, path);
    from = found.version;
    // npm or brew puts the program there: running it again also repairs one that no longer starts.
    const repairs = install.run.file !== path;
    if (!from && !repairs) return failed("noVersion", found.error);
    if (tool === "antigravity" && from) {
      // `agy update` takes whatever is newest, so Botling looks first: it starts only agy 1.x.
      const latest = await (options.latest ?? latestVersion)(install.latest!);
      if (!latest) return failed("noLatest");
      if (!latest.startsWith("1.")) return failed("unsupported", latest);
      if (compareVersions(latest, from) <= 0) return done(from);
    }
    // Nothing may be awaited between this question and the start of the command.
    if (install.replaces && !confirmed) {
      const busy = options.busy?.(tool);
      if (busy && busy.workers + busy.turns > 0) return { state: "confirm", from, to: null, reason: null, detail: null, ...busy };
    }
    const env = childEnvironment({ NO_COLOR: "1", ...install.run.env });
    env.PATH = [dirname(install.run.file), dirname(path), env.PATH ?? ""].join(delimiter); // npm needs the node beside it
    const proc = processTreeAdapter().spawn(install.run.file, install.run.args, { env, cwd: options.home ?? homedir() });
    let output = "";
    const keep = (chunk: string) => { output = (output + chunk).slice(-OUTPUT_KEPT); };
    // Each stream decodes on its own, across its chunks.
    proc.child.stdout.setEncoding("utf8");
    proc.child.stderr.setEncoding("utf8");
    proc.child.stdout.on("data", keep);
    proc.child.stderr.on("data", keep);
    proc.child.stdin.on("error", () => {});
    proc.child.stdin.end();
    let timer: NodeJS.Timeout | undefined;
    const ended = await Promise.race([
      new Promise<{ code: number | null } | { error: Error }>(resolve => {
        proc.child.once("error", error => resolve({ error }));
        proc.child.once("close", code => resolve({ code }));
      }),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), options.timeoutMs ?? UPDATE_MINUTES[tool] * 60_000); }),
    ]);
    clearTimeout(timer);
    if (!ended) {
      const tree: TreeHandle = { terminate: graceMs => proc.terminate(graceMs === undefined ? {} : { graceMs }), gone: () => proc.gone?.() };
      if (!(await endTree(tree))) stuck.set(key, tree);
      return { ...failed("timeout", outputLines(output).at(-1) ?? null), ...(install.again ? { command: install.again } : {}) };
    }
    if ("error" in ended) return failed("exit", clean(ended.error.message));
    if (ended.code !== 0) { const why = failure(output); return failed(why.reason, why.detail); }
    const last = outputLines(output).at(-1) ?? null;
    // Read back from the path Botling resolves now: an update that went to some other install leaves this one as it was.
    const after = locate(tool);
    const now = after ? await versionOf(tool, after) : null;
    const to = now?.version;
    if (!to) return failed("noVersion", now?.error ?? last);
    if (tool === "antigravity") {
      try { options.validate?.(after!); }
      catch (error) { return failed("rejected", clean(String(error instanceof Error ? error.message : error))); }
    }
    if (to === from && NOTHING_NEWER[tool]?.test(output)) return done(to);
    if (from && compareVersions(to, from) <= 0) return failed("unchanged", last);
    return done(to);
  }

  return (tool, confirmed = false) => {
    const path = locate(tool);
    const key = path ? inspect(tool, path).lockKey : `missing:${tool}`;
    const next = (queue.get(key) ?? Promise.resolve()).then(() => one(tool, confirmed, key));
    queue.set(key, next.catch(() => {}));
    return next;
  };
}
