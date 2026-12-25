// How a core process builds its `Core` from its environment: the engines' commands (the real CLIs or the fake ones tests
// use), the plugin host's and checks' commands, the timings tests shorten. Shared by the 2.x core entry (core/main.ts,
// a utility process under Electron or JSON lines on stdio) and Botling 3's server (server/main.ts, `botlingd`), so the
// two build the same core; what differs is passed in: where events go, the app around it, how secrets are sealed,
// the plugin host's Node, and the store (2.x: the files; botlingd: server.db).
import { discoverCodexSkills } from "./agent/codex-skills";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { discoverModels, discoveryFailure, modelDiscoveryService } from "./agent/model-discovery";
import { preferredLanguage, savedLanguage } from "./prompts";
import { agyRuntimeChoice, agyRuntimeStatus, resolveAgyRuntime } from "./agy-runtime-settings";
import { retrieveQuota } from "./quota";
import { askModels, cachedModels } from "./agent/codex-models";
import type { CoreOptions } from "./server";
import { Doctor } from "./doctor";
import type { SessionStart, SessionStartCodex } from "./bot";
import { Layout } from "./store/workspace";
import { readSettings } from "./settings";
import { ARTIFACT_TOOL, engineLayerCarry, engineLayerFor, splitCarry } from "./agent/engine-layer";
import { claudeSessionPermissionConfig, type HeadConfig } from "./agent/head";
import { codexWorkerConfig } from "./agent/codex-types";
import type { CodexHeadConfig, CodexThreads } from "./agent/codex";
import type { BotProfile } from "./store/workspace";
import { probeEndpoint, probeNetwork } from "./network-resume";
import type { Sealer } from "./plugins/secrets";
import type { HostCommand } from "./plugins/host-client";
import type { EngineCli } from "./plugins";
import { childEnvironment } from "./agent/runner";
import { resolveExecutable } from "./process/executable";
import { ROUTINE_TICK_MS } from "./routines";
import { capabilitiesOf } from "./agent/capabilities";

type Env = Record<string, string | undefined>;

// BOTLING_AGENT uses the historical value "claude" for the live runtime, including when it launches Codex.
const LIVE_AGENT_MODE = "claude";
const isLiveAgent = (env: Env) => env.BOTLING_AGENT === LIVE_AGENT_MODE;
const cliTools = {
  claude: { pathEnv: "BOTLING_CLAUDE_PATH", fakePathEnv: null },
  codex: { pathEnv: "BOTLING_CODEX_PATH", fakePathEnv: "BOTLING_FAKE_CODEX" },
};
const cliCommand = (env: Env, tool: keyof typeof cliTools) => env[cliTools[tool].pathEnv] ?? tool;

/** How long a quit waits for the awake bots' tidy (see `quitTidyMs` below). */
export const QUIT_TIDY_MS = 10_000;

export const envNumber = (value: string | undefined, fallback: number) => (value && Number.isFinite(Number(value)) ? Number(value) : fallback);

/** `--allowedTools` as 1.x gives it: its tools, Skill when it has plugins (their skills), and the plugins' MCP tools. */
function allowedTools(tools: string[], session: SessionStart): string[] {
  const skill = session.pluginDirs?.length && !tools.includes("Skill") ? ["Skill"] : [];
  return [...new Set([...tools, ...skill, ...(session.pluginTools ?? [])])];
}

function headConfigFor(env: Env, dataDir: string) {
  return (profile: BotProfile, session: SessionStart): HeadConfig => {
    // The subagents' model and their 1-hour prompt cache (AgentProcess.swift's `launchEnvironment`); one the
    // app's own environment sets is left as it is.
    const extra: Record<string, string> = { ...(session.pluginEnv ?? {}) };
    if (session.subagentModel) extra.CLAUDE_CODE_SUBAGENT_MODEL = session.subagentModel;
    if (session.subagentHourCache && !env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL) extra.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL = "1h";
    // Claude Code leaves the Artifact tool out of `-p` sessions unless asked (`launchEnvironment`); one the
    // app's own environment sets is left as it is. When results stay local it is not offered (`launchTools`).
    if (!env.CLAUDE_CODE_ARTIFACT) extra.CLAUDE_CODE_ARTIFACT = "1";
    const raw = readSettings(Layout.settings(dataDir));
    const localOnly = raw.resultPublishingChoice === "localOnly";
    // The engine layer (engine-layer.ts, M4a): a trial for the folders of settings `promptLayout.v2`. No Artifact tool in it (a head has none; only a designated haiku worker does).
    const layer = engineLayerFor(raw, profile.folder);
    // What of the user's own settings file is still wanted (engine-layer.ts): its `env` (proxy, Bedrock/Vertex, tokens) is the process's own environment, below the app's own variables; the rest is `--settings`.
    const carried = splitCarry(layer ? engineLayerCarry(undefined, env.CLAUDE_CONFIG_DIR?.trim() || undefined) : {});
    const launchEnv = { ...carried.env, ...extra };
    const common = {
      cwd: profile.folder, sessionId: session.sessionId, resume: session.resume,
      allowedTools: allowedTools(localOnly || layer ? profile.tools.filter((tool) => tool !== ARTIFACT_TOOL) : profile.tools, session),
      ...(layer ? { engineLayer: true, userSettings: carried.settings, pluginMcp: session.pluginMcp ?? {}, externalMcp: session.externalMcp ?? {} } : {}),
      // Tools it does not get at all (`--disallowedTools`, as 1.x passes `profile.disallowedTools`).
      disallowedTools: profile.disallowedTools ?? [],
      // Plugins' Claude parts (Maintainer's component editor among them) and their MCP servers' secrets.
      pluginDirs: session.pluginDirs ?? [], ...(Object.keys(launchEnv).length ? { env: launchEnv } : {}),
      model: env.BOTLING_MODEL ?? session.model ?? null,
      addDirs: session.addDirs ?? [],
      effort: session.effort ?? null,
      // Claude Code's auto mode and the rules for blocked calls the user allowed (AgentProcess.swift).
      ...claudeSessionPermissionConfig(session),
    };
    if (isLiveAgent(env)) {
      return {
        ...common,
        command: cliCommand(env, "claude"),
        harmless: env.BOTLING_HARMLESS !== "0",
        harmlessTools: (env.BOTLING_HARMLESS_TOOLS ?? "").split(",").filter(Boolean),
        systemPrompt: session.systemPrompt,
      };
    }
    // The fake CLI is a Node script; under Electron, process.execPath is Electron itself, which runs
    // as plain Node with ELECTRON_RUN_AS_NODE (dev only — packaged builds turn that fuse off and will
    // not ship the fake CLI).
    const script = env.BOTLING_FAKE_CLI;
    if (!script) throw new Error("BOTLING_AGENT=fake needs BOTLING_FAKE_CLI (path to fake-claude.mjs).");
    return {
      ...common,
      command: process.execPath,
      prefixArgs: [script],
      env: { ...(common.env ?? {}), ELECTRON_RUN_AS_NODE: "1" },
      systemPrompt: session.systemPrompt,
    };
  };
}

/**
 * A Codex head: the real `codex app-server` (BOTLING_CODEX_PATH, else `codex`), or with the fake
 * agent the fake app-server (BOTLING_FAKE_CODEX). Codex reads its own ~/.codex (or CODEX_HOME, which
 * passes through); the app's thread settings (approval, sandbox) are said explicitly either way.
 */
function codexConfigFor(env: Env) {
  return (profile: BotProfile, session: SessionStartCodex, threads: CodexThreads): CodexHeadConfig => {
    const common = {
      cwd: profile.folder, sessionId: session.sessionId, resume: session.resume, threads,
      instructions: session.systemPrompt, workerInstructions: session.workerInstructions, ...(session.workerInstructionsFor ? { workerInstructionsFor: session.workerInstructionsFor } : {}),
      model: env.BOTLING_CODEX_MODEL || session.codexModel,
      // Codex's efforts go up to xhigh: Max is its highest (`CodexSession.effort`).
      effort: env.BOTLING_CODEX_EFFORT || (session.effort === "max" ? "xhigh" : session.effort) || null,
      ...codexWorkerConfig(session.codexWorkers),
      routinesFile: session.routinesFile,
      // Auto mode: Codex's own reviewer answers escalations (settings.json `autoApprove`, as for Claude).
      autoMode: session.autoMode !== false,
      bypassPermissions: session.codexBypassPermissions === true,
      // Its other folders (the main bot: every bot's inbox; Maintainer: folders you let it use) are writable, as in 1.x.
      writableRoots: session.addDirs ?? [],
      // Plugins' skills (engine-skills.ts), as Codex skills of its app-server.
      skillRoots: session.skillRoots ?? [],
    };
    if (isLiveAgent(env)) return { ...common, command: cliCommand(env, "codex") };
    const script = env.BOTLING_FAKE_CODEX;
    if (!script) throw new Error("BOTLING_AGENT=fake needs BOTLING_FAKE_CODEX (path to fake-codex.mjs) for a Codex head.");
    return { ...common, command: process.execPath, prefixArgs: [script], env: { ELECTRON_RUN_AS_NODE: "1" } };
  };
}

/**
 * An engine's CLI for a plugin's one-shot model call (`engines.cli`): the real `claude` or `codex` (found
 * where the bots' are, BOTLING_*_PATH), or under the fake agent the fake Codex (with the FAKE_CODEX_*
 * variables tests give it; the plugin host gets no environment of the core's own).
 */
function engineCliFor(env: Env) {
  return (engine: "claude" | "codex"): EngineCli | null => {
    if (isLiveAgent(env)) {
      const command = cliCommand(env, engine);
      return { file: resolveExecutable(command, childEnvironment()), args: [], env: {} };
    }
    const { fakePathEnv } = cliTools[engine];
    const script = fakePathEnv ? env[fakePathEnv] : undefined;
    if (!script) return null;
    const fake = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[0].startsWith("FAKE_CODEX_") && entry[1] !== undefined));
    return { file: process.execPath, args: [script], env: { ...fake, ELECTRON_RUN_AS_NODE: "1" } };
  };
}

/** The models the local Codex offers (`model/list`): the real CLI, or the fake app-server. */
function codexModelsFor(env: Env) {
  if (isLiveAgent(env)) return cachedModels(() => askModels({ file: cliCommand(env, "codex") }));
  const script = env.BOTLING_FAKE_CODEX;
  return script ? cachedModels(() => askModels({ file: process.execPath, prefixArgs: [script], env: { ELECTRON_RUN_AS_NODE: "1" } })) : null;
}

function queryModelsFor(env: Env, dataDir: string) {
  const query = {
    claude: (cwd: string) => discoverModels("claude", { file: cliCommand(env, "claude"), cwd }),
    codex: (cwd: string) => discoverModels("codex", { file: cliCommand(env, "codex"), cwd }),
    agy: async () => {
      try {
        const settings = readSettings(Layout.settings(dataDir));
        const command = resolveAgyRuntime(settings, dataDir);
        const language = savedLanguage(settings.languageChoice) ?? preferredLanguage([Intl.DateTimeFormat().resolvedOptions().locale]);
        return await discoverModels("agy", { file: command, language });
      } catch {
        return discoveryFailure("agy", "unavailable", "Configure and verify the official ACP runtime in Settings → Engines and subagents, then retry.");
      }
    },
  };
  // The program the list comes from: another path, or an update of it, drops the kept list.
  const stamp = (engine: "claude" | "codex" | "agy") => {
    let command = "";
    try {
      command = (capabilitiesOf(engine).runtimeFromSettings
        ? agyRuntimeChoice(readSettings(Layout.settings(dataDir))).effective
        : cliCommand(env, engine as keyof typeof cliTools)) ?? "";
      const file = resolveExecutable(command, childEnvironment());
      const stat = statSync(file);
      return `${file}:${stat.mtimeMs}:${stat.size}`;
    } catch { return command; }
  };
  return modelDiscoveryService(async (engine, folder) => {
    if (!isLiveAgent(env)) return discoveryFailure(engine, "unsupported", "Live discovery is disabled for the test runtime.");
    return query[engine](folder);
  }, { stamp, file: join(dataDir, "model-lists.json") });
}

function groupTiming(text: string | undefined) {
  const [busy, busyNamed, answer, answerNamed] = (text ?? "").split(",").map(Number);
  return [busy, busyNamed, answer, answerNamed].every((value) => Number.isFinite(value) && value! > 0) ? { busy: busy!, busyNamed: busyNamed!, answer: answer!, answerNamed: answerNamed! } : undefined;
}

/**
 * The plugin host's Node when no Electron utility process runs it: BOTLING_NODE_PATH, else the Node this process runs
 * on (under Electron, Electron itself run as Node: development; packaged builds turn that fuse off).
 */
export function plainHostNode(env: Env): HostCommand {
  if (env.BOTLING_NODE_PATH) return { command: env.BOTLING_NODE_PATH };
  if (process.versions.electron) return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } };
  return { command: process.execPath };
}

export interface CoreProcessParts {
  env: Env;
  dataDir: string;
  /** The built app's out/ folder (host/, agent/, builtin-plugins/ live there). */
  outDir: string;
  /** The build resources outside asar, when the daemon runs inside a packaged app. */
  resourcesDir?: string;
  emit: CoreOptions["emit"];
  log: (line: string) => void;
  /** The plugin host's Node (null: plugins' program parts do not run). */
  node: HostCommand | null;
  sealer: Sealer | null;
  /** Botling 3 (botlingd) passes true for bound plugin secret blobs; 2.x leaves it unset. */
  boundSecrets?: boolean;
  app: CoreOptions["app"];
}

/** The options of the core this process runs, from its environment and the parts the caller gives. */
export function coreProcessOptions(parts: CoreProcessParts): CoreOptions {
  const { env, dataDir, outDir, log } = parts;
  const hostScript = join(outDir, "host", "host.mjs");
  const checkScript = join(outDir, "host", "check-plugin.cjs");
  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  // The plugin check Maintainer runs is a shell command, so it needs a Node it can name (Electron as Node in development).
  const checkNode = plainHostNode(env);
  // Under Electron, main names the app's own `--check-plugin` (BOTLING_CHECK_COMMAND); a headless core runs the script.
  // How a bot runs a command a shipped plugin gives it (`agentCommands`): the app's own flag
  // (main names itself in BOTLING_APP_COMMAND), or Node on the plugin's script in a headless core.
  const appCommand = env.BOTLING_APP_COMMAND || null;
  const nodeLine = (script: string) => `${checkNode.env?.ELECTRON_RUN_AS_NODE ? "ELECTRON_RUN_AS_NODE=1 " : ""}${quote(checkNode.command)} ${quote(script)}`;
  const runCommand = ({ script, flag }: { script: string; flag: string }) =>
    appCommand ? `env BOTLING_SERVER_DATA_DIR=${quote(dataDir)} ${appCommand} ${flag}` : nodeLine(script);
  // The plugins shipped with the app (step M11): main names them, a headless core reads out/builtin-plugins.
  const builtinPlugins = env.BOTLING_BUILTIN_PLUGINS || join(outDir, "builtin-plugins");
  const checkCommand = env.BOTLING_CHECK_COMMAND ? env.BOTLING_CHECK_COMMAND : nodeLine(checkScript);
  const real = isLiveAgent(env) && env.BOTLING_CORE_PROBE !== "1";
  const queryModels = queryModelsFor(env, dataDir);
  return {
    ...(real ? { quotaRetriever: retrieveQuota } : {}),
    // A swap's self-check (BOTLING_CORE_PROBE) runs on a scratch folder and checks no CLI.
    ...(real ? { doctor: new Doctor({ agy: () => agyRuntimeStatus(readSettings(Layout.settings(dataDir)), dataDir) }) } : {}),
    // The plugin catalog's index, once a day, only in the real app (never with the fake agent tests use).
    ...(real && env.BOTLING_APP_VERSION ? { pluginCatalog: { autoRefresh: true } } : {}),
    dataDir,
    // The Gemini app connection's home: BOTLING_HTML_MCP_HOME (test harnesses: a temp folder), else the real home only for
    // the real app (live agent, not a swap's self-check on a scratch folder); else none, and the connection is not started.
    ...(env.BOTLING_HTML_MCP_HOME ? { htmlMcpHome: env.BOTLING_HTML_MCP_HOME } : real ? { htmlMcpHome: homedir() } : {}),
    deferStartup: env.BOTLING_UPDATE_PENDING === "1",
    headConfig: headConfigFor(env, dataDir),
    agyConfig: (profile, config) => {
      const command = resolveAgyRuntime(readSettings(Layout.settings(dataDir)), config.cwd);
      return { ...config, command, transport: "acp", acpHome: join(dataDir, "agy-acp", profile.id) };
    },
    // Whether claude kept a session's transcript (only whether one is there). The fake CLI keeps one only under a
    // CLAUDE_CONFIG_DIR a test gives it: without one, a test never looks in the user's own ~/.claude.
    codexConfig: codexConfigFor(env),
    claimWaitMs: envNumber(env.BOTLING_CLAIM_WAIT_MS, 20_000),
    // How long a bot answering in another chat waits for a busy one and may take ("busy,named,answer,named" in ms; 1.x's `groupTiming`).
    groupTiming: groupTiming(env.BOTLING_GROUP_TIMING_MS),
    emit: parts.emit,
    log,
    importFrom: env.BOTLING_IMPORT_FROM || null,
    approvalTimeoutMs: envNumber(env.BOTLING_APPROVAL_TIMEOUT_MS, 10 * 60_000),
    // A bot goes to sleep after 50 quiet minutes, as in 1.x (`CCB_IDLE_SECONDS` default).
    idleMs: envNumber(env.BOTLING_IDLE_MS, 50 * 60_000),
    interruptGraceMs: envNumber(env.BOTLING_INTERRUPT_GRACE_MS, 2_000),
    tidyTimeoutMs: envNumber(env.BOTLING_TIDY_TIMEOUT_MS, 5 * 60_000),
    // Quitting waits for awake bots to tidy their notes (1.x's `putEveryoneToSleep`), but at most this long: the bots tidy
    // together, so this is also about how long a quit or an install waits for them. Measured quits with no limit took 7 s
    // to 52 s ("stop: core took"). A tidy cut off here is interrupted; the bot's session is kept, so its next idle tidy
    // writes the note. BOTLING_QUIT_TIDY_MS changes it (0 = no tidy).
    quitTidyMs: envNumber(env.BOTLING_QUIT_TIDY_MS, QUIT_TIDY_MS),
    routineTickMs: envNumber(env.BOTLING_ROUTINE_TICK_MS, ROUTINE_TICK_MS),
    watchMs: envNumber(env.BOTLING_WATCH_MS, 20_000),
    stallMinuteMs: envNumber(env.BOTLING_STALL_MINUTE_MS, 60_000),
    // Whether Claude's API answers again, while a bot waits for the network (BOTLING_NETWORK_PROBE_URL: another address, for tests).
    networkProbe: () => probeNetwork(env.BOTLING_NETWORK_PROBE_URL || probeEndpoint()),
    engineCli: engineCliFor(env),
    skills: {
      bundledRoot: resolve(parts.resourcesDir ?? outDir, "common-skills", "bundled"),
      ...(isLiveAgent(env) ? { codex: (roots: readonly string[]) => discoverCodexSkills(cliCommand(env, "codex"), roots) } : {}),
    },
    codexModels: codexModelsFor(env),
    engineModels: (engine, profile, refresh) => queryModels(engine, profile.folder, refresh),
    // The library and memory files are watched; these are the slow looks that catch what a watcher missed.
    componentScanMs: envNumber(env.BOTLING_COMPONENT_SCAN_MS, 60_000),
    waitingScanMs: envNumber(env.BOTLING_WAITING_SCAN_MS, 60_000),
    plugins: { node: parts.node, hostScript, sealer: parts.sealer, ...(parts.boundSecrets ? { boundSecrets: true } : {}), builtIns: builtinPlugins },
    checkCommand,
    shotCommand: env.BOTLING_SHOT_COMMAND || null,
    runCommand,
    // Tests: hold the first chat.snapshot this long, so the page shows its input box before its first state.
    firstSnapshotDelayMs: envNumber(env.BOTLING_TEST_FIRST_SNAPSHOT_MS, 0),
    languages: env.BOTLING_LANGUAGES ? env.BOTLING_LANGUAGES.split(",").filter(Boolean) : undefined,
    app: parts.app,
  };
}
