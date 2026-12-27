import { tabMcpTools } from "../app-tools/tab-tools";
// Claude worker agent definitions, role instructions and launch options.
import { WAIT_TOOLS } from "../worker-core/wait";
import { workerModelOrHead } from "../../contract/worker-default-model";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { EFFORTS_BY_ENGINE, type EffortLevel } from "../../contract/efforts";
import { isClaudeModel } from "../../contract/claude-model";
import { appTools, workerAppTools } from "../app-tools/registry";
import type { OrchestrationRules } from "../orchestration/default-rules";
import { MARK_ENV, workerMark } from "../process/leftovers";
import { composeClaudeWorker } from "../prompt-arch";
import type { WorkerLedgerRecord } from "../worker-core";
import type { ClaudeAdapterOptions } from "./claude-workers";
import { existingWorkerDirs, nonEmpty } from "./claude-worker-proc";
import { ARTIFACT_TOOL, isHaikuModel } from "./engine-layer";
import type { AppToolSpec, HeadConfig } from "./head";

/** The in-process MCP server Claude coordinators get (head.ts `appMcp`). */
export const CLAUDE_APP_SERVER = "botling";
export const CLAUDE_APP_TOOLS: AppToolSpec[] = appTools("claude");
/** The same server for the hidden native-subagent fallback (no app workers): only app_routines and app_component_usage (the head Greps its chat archive itself). */
export const CLAUDE_ROUTINE_TOOLS: AppToolSpec[] = CLAUDE_APP_TOOLS.filter((tool) => tool.name === "app_routines" || tool.name === "app_component_usage");
/** The same server inside a worker: app_notify_owner (a note to the bot that started it), app_wait and app_progress. */
export const CLAUDE_WORKER_TOOLS: AppToolSpec[] = workerAppTools("claude");

/** The deny reason the coordinator reads if a native Agent/Task call still gets through (head.ts `agentGuard`). */
export const CLAUDE_AGENT_GUARD = "Native subagents are off in Botling: the app runs every subagent as a worker of its own. Call the app_handoff tool instead (botling MCP server; load it with ToolSearch if it is deferred), with this call's prompt as instructions, its description as name, and its subagent_type. Do not retry Agent or Task.";
/** The same guard inside a worker: workers do their task themselves. */
export const CLAUDE_WORKER_GUARD = "You are an app-managed worker: you cannot start subagents or workers. Do this part yourself, or say in your report what should be handed to someone else.";

/** What a worker is told about itself, before any agent definition's own prompt. */
export const claudeWorkerPolicy = (rules?: OrchestrationRules, shotCommand: string | null = null): string => composeClaudeWorker({ rules, shotCommand }).text;
export const CLAUDE_WORKER_POLICY = claudeWorkerPolicy();


/** A `.claude/agents/<type>.md` definition, as far as a worker can reproduce it. */
export interface AgentDefinition {
  name: string; prompt: string; model: string | null; tools: string[] | null;
  /** Its `effort:` (Claude's `--effort`); null: none, or one Claude does not take (`effortIgnored`). */
  effort?: EffortLevel | null;
  /** An `effort:` Claude does not take: not used, and the handoff says so. */
  effortIgnored?: string;
}

/** Types Claude Code has built in (no file): a plain worker. */
const BUILT_IN_TYPES = new Set(["general-purpose", "Explore", "Plan", "statusline-setup", "claude-code-guide"]);
/** The levels Claude's `--effort` takes (the composer's and Settings' own list). */
export const CLAUDE_EFFORTS = EFFORTS_BY_ENGINE.claude;
/** `value` as a Claude effort level; null: none, or one Claude does not take. */
export const claudeEffort = (value: unknown): EffortLevel | null => (CLAUDE_EFFORTS as readonly unknown[]).includes(value) ? value as EffortLevel : null;

/**
 * The definition for `subagent_type`: the project's .claude/agents, then the user's, then the plugins' agents/ folders
 * (`plugin:name` or `name`). Null: none needed (no type, or a built-in one). An error: refused, never substituted.
 */
export function loadAgentDefinition(type: string | null | undefined, cwd: string, { home = homedir(), pluginDirs = [] as string[] } = {}): AgentDefinition | { error: string } | null {
  const wanted = type?.trim();
  if (!wanted || BUILT_IN_TYPES.has(wanted)) return null;
  if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(wanted)) return { error: `Invalid subagent_type "${wanted}". Nothing was started.` };
  const short = wanted.includes(":") ? wanted.slice(wanted.lastIndexOf(":") + 1) : wanted;
  const files = [join(cwd, ".claude", "agents", `${short}.md`), join(home, ".claude", "agents", `${short}.md`), ...pluginDirs.map((dir) => join(dir, "agents", `${short}.md`))];
  for (const file of files) {
    let raw: string;
    try { raw = readFileSync(file, "utf8"); } catch { continue; }
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(raw);
    const fields: Record<string, string> = {};
    for (const line of match?.[1]!.split(/\r?\n/) ?? []) {
      const at = line.indexOf(":");
      if (at > 0 && !/^\s/.test(line)) fields[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
    const prompt = (match ? match[2]! : raw).trim();
    if (!prompt) return { error: `The agent definition ${file} has no instructions. Nothing was started.` };
    for (const key of ["hooks", "mcpServers", "mcp_servers"]) {
      if (key in fields) return { error: `The agent definition ${file} sets ${key}, which an app-managed worker cannot reproduce. Nothing was started; no other worker was substituted.` };
    }
    const model = fields.model && fields.model !== "inherit" ? fields.model : null;
    if (model && !isClaudeModel(model)) return { error: `The agent definition ${file} names an unknown model "${model}". Nothing was started.` };
    const tools = fields.tools ? fields.tools.split(",").map((tool) => tool.trim()).filter(Boolean) : null;
    const wantedEffort = fields.effort && fields.effort !== "inherit" ? fields.effort : null;
    const effort = claudeEffort(wantedEffort);
    return { name: fields.name || short, prompt, model, tools: tools?.length ? tools : null, effort, ...(wantedEffort && !effort ? { effortIgnored: wantedEffort } : {}) };
  }
  return { error: `No agent definition named "${wanted}" in ${join(cwd, ".claude", "agents")}, ~/.claude/agents or the plugins. Nothing was started; use a type that exists or leave subagent_type out.` };
}

export function claudeWorkerModel(options: ClaudeAdapterOptions, r: Readonly<WorkerLedgerRecord>, base: HeadConfig | null) {
  return nonEmpty(r.engineData.model) ?? workerModelOrHead(options.subagentModel(), base?.model);
}

/** Its `--effort`: the handoff's or its definition's, else the bot's subagent effort, else the coordinator's. */
export function claudeWorkerEffort(options: ClaudeAdapterOptions, r: Readonly<WorkerLedgerRecord>, base: HeadConfig | null) {
  return claudeEffort(r.engineData.effort) ?? claudeEffort(options.subagentEffort?.()) ?? base?.effort ?? null;
}

function workerSystemPrompt(options: ClaudeAdapterOptions, agentDefinition: string | null, shotCommand: string | null, waits: boolean): string {
  return composeClaudeWorker({
    rules: options.rules?.(),
    shotCommand,
    waits,
    coordinatorName: options.coordinatorName?.() ?? null,
    workingFolder: options.cwd(),
    agentDefinition,
    machine: options.machinePrompt?.(),
  }).text;
}

export function claudeWorkerLaunch(options: ClaudeAdapterOptions, r: Readonly<WorkerLedgerRecord>,
  base: HeadConfig, sessionId: string): HeadConfig {
  const def = r.type ? loadAgentDefinition(r.type, options.cwd(), { home: options.home, pluginDirs: options.pluginDirs?.() ?? [] }) : null;
  if (def && "error" in def) throw new Error(def.error);
  const siteToolsFolder = options.siteToolsFolder?.();
  const extra = existingWorkerDirs(options.extraDirs?.() ?? []);
  // With the engine layer (head.ts `engineLayer`, inherited from the bot's head config) a worker has no Artifact tool, unless its handoff
  // designated it (`artifact: true`, a haiku worker: `prepare`). The tool leaves `--allowedTools` and, in headArguments, is disallowed.
  // Checked again here (the model may have changed since the handoff): only a haiku worker keeps it.
  const artifact = base.engineLayer === true && r.engineData.artifact === true && isHaikuModel(claudeWorkerModel(options, r, base));
  // app_wait and app_progress run a shell command: a definition whose tools leave out Bash does not get them.
  const listed = options.workerTools?.() ?? CLAUDE_WORKER_TOOLS;
  const workerTools = def?.tools && !def.tools.includes("Bash") ? listed.filter((tool) => !WAIT_TOOLS.has(tool.name)) : listed;
  const config: HeadConfig = {
    ...base, ...(base.engineLayer ? { keepArtifact: artifact, allowedTools: artifact ? [...base.allowedTools.filter((tool) => tool !== ARTIFACT_TOOL), ARTIFACT_TOOL] : base.allowedTools.filter((tool) => tool !== ARTIFACT_TOOL) } : {}), cwd: options.cwd(), sessionId, resume: r.engineData.sessionStarted === true, forkSession: false, persistSession: true,
    model: claudeWorkerModel(options, r, base), effort: claudeWorkerEffort(options, r, base),
    appMcp: { server: CLAUDE_APP_SERVER, tools: [...workerTools, ...tabMcpTools(r.startedBy ? [] : options.tabTools?.(), true)] },
    agentGuard: CLAUDE_WORKER_GUARD,
    ...(siteToolsFolder ? { siteToolsGuard: { folder: siteToolsFolder } } : {}),
    systemPrompt: workerSystemPrompt(options, def?.prompt ?? null, r.engineData.pluginStarted === true && (!def?.tools || def.tools.includes("Bash")) ? options.shotCommand?.() ?? null : null,
      !r.startedBy && workerTools.some((tool) => tool.name === "app_wait")),
    // Monitor is off for workers (2026-11-18, the user): a `tail -f` Monitor never exits, so the run sat at "Monitor running". Also under a definition's own tools list.
    disallowedTools: [...new Set([...(base.disallowedTools ?? []), "SendMessage", "TaskStop", "Monitor"])],
    ...(def?.tools ? { tools: def.tools } : {}),
    // Its commands inherit this, so what they leave behind can be told apart and ended (process/leftovers.ts).
    env: { ...base.env, [MARK_ENV]: workerMark(r.id) },
    ...(extra.length ? { addDirs: [...new Set([...(base.addDirs ?? []), ...extra])] } : {}),
    // A worker a plugin started (M7-O03a, review F3/F4): never the bot's skip-the-cards modes, and none of the "always allow" rules the user gave the bot (M7-O04).
    ...(r.engineData.pluginStarted === true ? { bypassPermissions: false, autoMode: false, askPermission: true, allowRules: [] } : {}),
  };
  return config;
}
