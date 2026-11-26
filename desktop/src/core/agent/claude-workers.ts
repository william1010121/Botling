// Claude's app-managed workers (spec X, now the default): every Claude subagent is a worker of its own, a
// separate `claude -p` process with its own session, started and steered by the app through the same app tools
// Codex and Antigravity coordinators use (app_handoff, app_send_message, app_cancel_task). The coordinator's
// native Agent/Task tool is removed (head.ts `agentGuard`). Because a worker is its own process, the coordinator's
// Stop, sleep, model switch or restart never touch it; only `app_cancel_task`, the row's Stop or the app quitting do.
//
// `ClaudeWorkers` is a facade over the shared worker core (worker-core/, shared-core spec S1): the core holds the
// workers' state machine, text, end, report and approvals; this file keeps only what is Claude's (spec 4.2): the
// process (one ClaudeHead per worker, kept alive a while after a result, then `--resume` of its own session), agent
// definitions and model names, the settle wait for words steered into a run (command_lifecycle), and the process's
// running cost turned into spend. The bot injects its member's core (`core`: the member's worker ledger, importing
// claude-workers.json once, and its projections); the core's items go to the bot's `emit` (its one worker entry).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { processStartTime } from "../process/kill-tree";
import { endTree, type TerminateResult } from "../process/tree";
import {
  ClaudeLegacyStore, WorkerCore,
  type HandoffRequest, type StartedBy, type WorkerCoreFactory, type WorkerCoreOptions, type RecoverResult, type RunHandle, type WorkerAdapter, type WorkerLedgerRecord,
} from "../worker-core";
import { appTools, workerAppTools } from "../app-tools/registry";
import { isBotTool, type BotToolRunner } from "../bot-tools";
import { ClaudeStreamEvents } from "./claude-worker-events";
import { BACKGROUND_HOLDS_MS, MONITOR_HOLD_MS, clearApiRetry, clearHold, earlierReportText, existingWorkerDirs, monitorWakeGraceMs, nonEmpty, reportWorkerProcess, type Proc } from "./claude-worker-proc";
import type { CodexItem } from "./codex";
import { ARTIFACT_TOOL, isHaikuModel } from "./engine-layer";
import type { AppToolSpec, HeadConfig, HeadHandlers } from "./head";
import { commandEnded, type StreamItem } from "./stream";
import { claudeWorkerCompletion, claudeWorkerTerminal, type ClaudeWorkerCommand, type ClaudeWorkerResult } from "./t3-bridge/claude-sdk-mcp";
import type { ClaudeWorkerSteer } from "./t3-bridge/claude-head";
import type { WorkerSteerContext, WorkerSteerReceipt } from "../worker-core/adapter";
import type { WaitingOn } from "../worker-core/events";
import { DEFAULT_SPEC_WRITERS } from "../spec-guard";
import { CLAUDE_MODEL_HINT, isClaudeModel } from "../../contract/claude-model";
import { composeClaudeWorker } from "../prompt-arch";
import { DEFAULT_ORCHESTRATION_RULES, type OrchestrationRules } from "../orchestration/default-rules";
import { ADMITTED, PLUGIN_STARTED } from "../orchestration/plugin-workers";
import { API_RETRY_NOTE, apiGaveUpText, apiRetryDelays, apiRetryText } from "../api-retry";
import { EFFORTS_BY_ENGINE, type EffortLevel } from "../../contract/efforts";
import type { WorkerHost, WorkerInfo, WorkerOwner, WorkerOwnerResult, WorkerSendResult } from "./workers";

/** What the adapter needs of a worker's process (ClaudeHead; a fake in tests). */
export interface ClaudeWorkerHead {
  readonly pid: number;
  readonly running: boolean;
  start(): void;
  send(text: string, uuid: string): void;
  readonly confirmsWorkerSteer?: boolean;
  sendWorkerSteer?(text: string, uuid: string, request: ClaudeWorkerSteer): Promise<WorkerSteerReceipt>;
  answer(requestId: string, allow: boolean, input: Record<string, unknown>, message?: string): void;
  finish(): void;
  terminate(graceMs?: number): Promise<TerminateResult>;
  /** Whether its process tree is gone, checked now (absent or undefined: only terminate's answer tells). */
  gone?(): boolean | undefined;
}

/** Workers on other machines (src/remote/service.ts): app_handoff's `machine` names one; its worker's process runs there. */
export interface RemoteWorkerHost {
  /** The trusted machine a name means, or why not (nothing is started). */
  resolve(name: string): { id: string; name: string } | { error: string };
  /** The worker's process on that machine, as a head (its connection, approvals and branch are the host's). */
  head(machineId: string, worker: { id: string; name: string }, cwd: string, config: HeadConfig, handlers: HeadHandlers): ClaudeWorkerHead;
  /** What its worker row shows (null: not a remote worker). */
  status?(workerId: string): { machine: string; conn: string } | null;
}

/** The in-process MCP server Claude coordinators get (head.ts `appMcp`). */
export const CLAUDE_APP_SERVER = "botling";
export const CLAUDE_APP_TOOLS: AppToolSpec[] = appTools("claude");
/** The same server for the hidden native-subagent fallback (no app workers): only app_routines and app_component_usage. */
export const CLAUDE_ROUTINE_TOOLS: AppToolSpec[] = CLAUDE_APP_TOOLS.filter((tool) => tool.name === "app_routines" || tool.name === "app_component_usage");
/** The same server inside a worker: only app_notify_owner (a note to the bot that started it). */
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
const CLAUDE_EFFORTS = EFFORTS_BY_ENGINE.claude;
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

export interface ClaudeWorkersOptions {
  /** claude-workers.json: imported once into the member's ledger; the journal itself when no core is injected. */
  file: string;
  /** The member's core (Bot: its worker ledger and projections). Absent: a core of its own over `file`. */
  core?: WorkerCoreFactory;
  /** The coordinator's session now (a run's `execution.ownerSessionId`). */
  ownerSessionId(): string;
  /** The coordinator head's config now: command, environment, permissions. Null: it cannot start one. */
  base(): HeadConfig | null;
  /** The folder workers run in (the host's working folder). */
  cwd(): string;
  /** The orchestration rules the workers' own instructions come from, read as each run starts (M7-O04); absent: core's defaults. */
  rules?(): OrchestrationRules | undefined;
  /** The app's component-shot command (BOTLING_SHOT_COMMAND); a worker a plugin started, with Bash, is told it in one line. Absent or null: no line. */
  shotCommand?(): string | null;
  /** Coordinator bot's name (rendered in `<bot>` for v2 Claude workers). */
  coordinatorName?(): string;
  /** The bot's subagent model (null: the coordinator's model). */
  subagentModel(): string | null;
  /** The bot's subagent effort (null: the coordinator's effort). */
  subagentEffort?(): string | null;
  /** The machine its workers run on when app_handoff names none (the bot's `workerMachine`); null: here. */
  defaultMachine?(): string | null;
  /** Plugin folders whose agents/ count as definitions. */
  pluginDirs?(): string[];
  processStarted?(pid: number): void;
  /** How long a worker's process stays after a result for a quick follow-up (default 10 minutes). */
  keepAliveMs?: number;
  /** Order tolerance for a Worker result and queued follow-up. Also bounds a native Worker's wait for a result after its command completed (default 1.5 s). */
  settleMs?: number;
  /** How many workers may be at work in their own processes at once (settings.json `claudeWorkerLimit`); more wait for a slot. */
  maxRunning?(): number;
  /** Model families whose workers may write spec/ (settings.json `specWriters`; default ["opus"]). */
  specWriters?(): readonly string[];
  /** Folders every worker here may also use (`--add-dir`; settings.json `workerExtraDirs`), so a `cd` into a worktree outside the project sticks. Only folders that exist are added; none for a worker on another machine. */
  extraDirs?(): readonly string[];
  /** The site tools folder these workers may not write (site-tools-guard.ts); none for Maintainer's. */
  siteToolsFolder?(): string | null | undefined;
  /** The bot tools (core/bot-tools.ts: the browser pane, the Note), answered by this bot; absent: they answer that they are not available. */
  browser?: BotToolRunner;
  home?: string;
  /** Workers on other machines; absent or null: app_handoff's `machine` is refused. */
  remote?(): RemoteWorkerHost | null;
  /** The core's log lines (a run's verdict, a failed delivery). */
  log?(line: string): void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Workers at work at once in their own `claude` processes, unless settings.json says otherwise (each process is a few hundred MB). */
export const DEFAULT_CLAUDE_WORKER_LIMIT = 4;
export const CLAUDE_WORKER_LIMIT_MAX = 16;

/** How many workers may be at work at once, from settings.json's `claudeWorkerLimit` (unset or invalid: the default; never above `CLAUDE_WORKER_LIMIT_MAX`). */
export const workerLimit = (wanted = DEFAULT_CLAUDE_WORKER_LIMIT) =>
  (Number.isSafeInteger(wanted) && wanted >= 1 ? Math.min(wanted, CLAUDE_WORKER_LIMIT_MAX) : DEFAULT_CLAUDE_WORKER_LIMIT);



const WORKER_SETTLE_MS = 1_500;

interface TerminalReconciliation {
  command: string;
  timer: ReturnType<typeof setTimeout>;
  expired: boolean;
}

/** What the Claude adapter needs of the bot (ClaudeWorkersOptions without the journal and the coordinator). */
export type ClaudeAdapterOptions = Pick<ClaudeWorkersOptions, "base" | "cwd" | "subagentModel" | "subagentEffort" | "rules" | "pluginDirs" | "processStarted" | "keepAliveMs" | "settleMs" | "home" | "specWriters" | "extraDirs" | "siteToolsFolder" | "browser" | "remote" | "defaultMachine" | "shotCommand" | "coordinatorName">;

/**
 * The Claude engine adapter (shared-core spec 4.1, the Claude row of 4.2): one `claude` process per worker, its
 * stream items translated into WorkerEvents on the run's handle.
 */
export class ClaudeWorkerAdapter implements WorkerAdapter {
  readonly kind = "claude-process" as const;
  readonly engine = "claude" as const;
  readonly steersRunning = true;
  private procs = new Map<string, Proc>();
  private readonly commands = new WeakMap<RunHandle, Set<string>>();
  private readonly steerRuns = new WeakMap<RunHandle, AbortController>();
  private readonly reconciliations = new WeakMap<RunHandle, TerminalReconciliation>();
  private closed = false;
  /** app_notify_owner from a worker's process (its core's `notifyOwner`, set by the facade once the core exists). */
  notify?: (id: string, args: Record<string, unknown>) => unknown;

  constructor(private options: ClaudeAdapterOptions, private factory: (config: HeadConfig, handlers: HeadHandlers) => ClaudeWorkerHead) {}

  private procOf(id: string): Proc {
    let proc = this.procs.get(id);
    if (!proc) { proc = { queued: new Set(), stream: new ClaudeStreamEvents(), background: new Map() }; this.procs.set(id, proc); }
    return proc;
  }

  private definition(type: string | null) {
    return loadAgentDefinition(type, this.options.cwd(), { home: this.options.home, pluginDirs: this.options.pluginDirs?.() ?? [] });
  }

  private model(r: Readonly<WorkerLedgerRecord>, base: HeadConfig | null) {
    return nonEmpty(r.engineData.model) ?? this.options.subagentModel() ?? base?.model ?? null;
  }

  /** Its `--effort`: the handoff's or its definition's, else the bot's subagent effort, else the coordinator's. */
  private effort(r: Readonly<WorkerLedgerRecord>, base: HeadConfig | null) {
    return claudeEffort(r.engineData.effort) ?? claudeEffort(this.options.subagentEffort?.()) ?? base?.effort ?? null;
  }

  /** Its definition and model are checked before anything is recorded; its session id is chosen now (`--session-id`). */
  prepare(request: HandoffRequest) {
    const definition = this.definition(request.type);
    if (definition && "error" in definition) throw new Error(definition.error);
    if (request.model && !isClaudeModel(request.model)) throw new Error(`Unknown model "${request.model}": ${CLAUDE_MODEL_HINT}.`);
    // An effort Claude does not take is not used (the worker runs at the one it would have had); the handoff says so.
    const wanted = typeof request.args.effort === "string" && request.args.effort.trim() ? request.args.effort.trim() : null;
    const effort = claudeEffort(wanted) ?? (wanted ? null : definition?.effort ?? null);
    const ignored = [...(wanted && !claudeEffort(wanted) ? [wanted] : []), ...(!wanted && definition?.effortIgnored ? [definition.effortIgnored] : [])];
    const machine = this.machine(request.args.machine) ?? this.defaultMachine(request.args.machine);
    // `artifact: true` designates a worker that keeps the Artifact tool when workers have none (engine layer). Only a haiku one: the model is
    // the handoff's, else its definition's, else the bot's subagent model (what `model()` would pick), and nothing else is substituted.
    const artifact = request.args.artifact === true;
    if (artifact && !isHaikuModel(request.model ?? definition?.model ?? this.options.subagentModel())) throw new Error('artifact: true is only for a haiku worker: also give model: "haiku". Nothing was started.');
    return { engineData: { ...(request.args[PLUGIN_STARTED] === true ? { pluginStarted: true } : {}), ...(artifact ? { artifact: true } : {}), sessionId: randomUUID(), sessionStarted: false, model: request.model ?? definition?.model ?? null, effort, ...(ignored.length ? { effortIgnored: ignored } : {}), ...(machine ? { machine: machine.id, machineName: machine.name } : {}) } };
  }

  /** app_handoff's `machine`: a trusted machine, or the refusal (nothing started). */
  private machine(value: unknown): { id: string; name: string } | null {
    const name = typeof value === "string" ? value.trim() : "";
    if (!name || name === "local" || name === "this") return null;
    const remote = this.options.remote?.();
    if (!remote) throw new Error("Workers on other machines are not available here. Nothing was started.");
    const found = remote.resolve(name);
    if ("error" in found) throw new Error(found.error);
    return found;
  }

  /** No `machine` given: the bot's default machine (its settings), if it has one; a default that cannot be used is refused. */
  private defaultMachine(given: unknown): { id: string; name: string } | null {
    if (typeof given === "string" && given.trim()) return null;
    const name = this.options.defaultMachine?.()?.trim();
    if (!name) return null;
    try { return this.machine(name); }
    catch (error) { throw new Error(`This bot's workers run on ${name} by default (its settings), but: ${(error as Error).message} Pass machine "local" to run it here.`); }
  }

  /** A run into its kept-alive process takes no slot. */
  needsSlot(r: Readonly<WorkerLedgerRecord>) { return !nonEmpty(r.engineData.machine) && !this.procs.get(r.id)?.head?.running; }

  runtime(r: Readonly<WorkerLedgerRecord>) {
    const proc = this.procs.get(r.id);
    const base = proc?.opening?.run === r.run ? proc.opening.base : proc?.head?.running ? null : this.options.base();
    // A run into the kept-alive process goes on with the model and effort that process started with.
    if (!base && proc?.head?.running) return { reasoningEffort: proc.effort ?? null, model: proc.model ?? this.model(r, null) };
    return { reasoningEffort: this.effort(r, base), model: this.model(r, base) };
  }

  /** Sends a run's first words: into its kept-alive process, or a new one (`--resume` once its session exists). */
  start(r: Readonly<WorkerLedgerRecord>, words: string, run: RunHandle) {
    const proc = this.procOf(r.id);
    if (proc.keepAlive) { clearTimeout(proc.keepAlive); proc.keepAlive = undefined; }
    clearApiRetry(proc);
    proc.apiRetries = 0;
    const sessionId = nonEmpty(r.engineData.sessionId) ?? r.conversationId ?? r.id;
    if (proc.head?.running && proc.finishing === proc.head) {
      // Its input is closed (it went to sleep) but it lives on until its background work ends: words written now are
      // lost. They wait, shown as waiting, and go into a new process on its session once this one has ended.
      Object.assign(proc, { run: undefined, record: r, opening: { run: run.run, base: null }, pendingResult: undefined, carried: undefined, capped: undefined });
      proc.held = { run, record: r, words: [words], since: Date.now() };
      run.emit({ type: "session", conversationId: sessionId });
      run.emit({ type: "waitingOn", on: this.waitingOn(proc) });
      return;
    }
    if (proc.head?.running) {
      Object.assign(proc, { run, record: r, opening: { run: run.run, base: null }, pendingResult: undefined, carried: undefined, capped: undefined });
      proc.stream.newRun();
      proc.queued.clear();
      run.emit({ type: "session", conversationId: sessionId });
      this.offer(proc.head, run, words);
      return;
    }
    this.spawn(proc, r, words, run, sessionId);
  }

  private workerSystemPrompt(agentDefinition: string | null, shotCommand: string | null): string {
    return composeClaudeWorker({
      rules: this.options.rules?.(),
      shotCommand,
      coordinatorName: this.options.coordinatorName?.() ?? null,
      workingFolder: this.options.cwd(),
      agentDefinition,
    }).text;
  }

  /** A new process for the run (`--resume` once its session exists), sent the run's first words. */
  private spawn(proc: Proc, r: Readonly<WorkerLedgerRecord>, words: string, run: RunHandle, sessionId: string) {
    // Never two processes on one session: an earlier tree must be gone first (a leader that exited may leave children).
    if (proc.tree && proc.tree.gone?.() === false) throw new Error("This worker's earlier process is still ending; try again in a moment.");
    const base = this.options.base();
    if (!base) throw new Error("Workers cannot start now: this bot's Claude head is unavailable.");
    const def = r.type ? this.definition(r.type) : null;
    if (def && "error" in def) throw new Error(def.error);
    const siteToolsFolder = this.options.siteToolsFolder?.();
    const extra = nonEmpty(r.engineData.machine) ? [] : existingWorkerDirs(this.options.extraDirs?.() ?? []);
    // With the engine layer (head.ts `engineLayer`, inherited from the bot's head config) a worker has no Artifact tool, unless its handoff
    // designated it (`artifact: true`, a haiku worker: `prepare`). The tool leaves `--allowedTools` and, in headArguments, is disallowed.
    // Checked again here (the model may have changed since the handoff): only a haiku worker keeps it.
    const artifact = base.engineLayer === true && r.engineData.artifact === true && isHaikuModel(this.model(r, base));
    const config: HeadConfig = {
      ...base, ...(base.engineLayer ? { keepArtifact: artifact, allowedTools: artifact ? [...base.allowedTools.filter((tool) => tool !== ARTIFACT_TOOL), ARTIFACT_TOOL] : base.allowedTools.filter((tool) => tool !== ARTIFACT_TOOL) } : {}), cwd: this.options.cwd(), sessionId, resume: r.engineData.sessionStarted === true, forkSession: false, persistSession: true,
      model: this.model(r, base), effort: this.effort(r, base), appMcp: { server: CLAUDE_APP_SERVER, tools: CLAUDE_WORKER_TOOLS }, agentGuard: CLAUDE_WORKER_GUARD,
      specGuard: { writers: r.engineData.pluginStarted === true ? [] : this.options.specWriters?.() ?? DEFAULT_SPEC_WRITERS },
      ...(siteToolsFolder ? { siteToolsGuard: { folder: siteToolsFolder } } : {}),
      systemPrompt: this.workerSystemPrompt(def?.prompt ?? null, r.engineData.pluginStarted === true && (!def?.tools || def.tools.includes("Bash")) ? this.options.shotCommand?.() ?? null : null),
      // Monitor is off for workers (2026-11-18, the user): a `tail -f` Monitor never exits, so the run sat at "Monitor running". Also under a definition's own tools list.
      disallowedTools: [...new Set([...(base.disallowedTools ?? []), "SendMessage", "TaskStop", "Monitor"])],
      ...(def?.tools ? { tools: def.tools } : {}),
      ...(extra.length ? { addDirs: [...new Set([...(base.addDirs ?? []), ...extra])] } : {}),
      // A worker a plugin started (M7-O03a, review F3/F4): never spec/ whatever its model, never the bot's skip-the-cards modes, and none of the "always allow" rules the user gave the bot (M7-O04).
      ...(r.engineData.pluginStarted === true ? { bypassPermissions: false, autoMode: false, askPermission: true, allowRules: [] } : {}),
    };
    const machine = nonEmpty(r.engineData.machine);
    const remote = machine ? this.options.remote?.() : null;
    if (machine && !remote) throw new Error("This worker runs on another machine, and workers on other machines are not available here.");
    const handlers: HeadHandlers = {
      onItem: (item) => this.onItem(r.id, head, item), onExit: (exit) => this.onExit(r.id, head, exit),
      onProcessStarted: pid => {
        if (proc.head !== head || proc.run !== run) return;
        reportWorkerProcess(pid, run, this.options);
      },
      onAppTool: async (name, args) => {
        if (isBotTool(name)) {
          if (!this.options.browser) throw new Error("That tool is not available here.");
          return this.options.browser(name, args, "worker");
        }
        if (name !== "app_notify_owner" || !this.notify) throw new Error(`Unknown app tool ${name}.`);
        if (this.procs.get(r.id)?.head !== head) throw new Error("This worker's run is not under way: say it in your final report instead.");
        return this.notify(r.id, args);
      },
    };
    const head: ClaudeWorkerHead = machine ? remote!.head(machine, { id: r.id, name: r.name }, config.cwd, config, handlers) : this.factory(config, handlers);
    head.start();
    Object.assign(proc, { head, tree: head, run, record: r, effort: config.effort ?? null, model: config.model ?? null, opening: { run: run.run, base }, pendingResult: undefined, carried: undefined, capped: undefined, finishing: undefined, finishingSince: undefined });
    proc.background.clear();
    proc.monitorCalls?.clear();
    proc.stream.newProcess();
    proc.queued.clear();
    run.emit({ type: "session", conversationId: sessionId });
    if (head.pid > 0) reportWorkerProcess(head.pid, run, this.options);
    this.offer(head, run, words);
  }

  steer(r: Readonly<WorkerLedgerRecord>, words: string, context: WorkerSteerContext): boolean | Promise<WorkerSteerReceipt> {
    const proc = this.procs.get(r.id);
    if (proc?.held) {
      proc.held.words.push(words);
      proc.held.run.emit({ type: "waitingOn", on: this.waitingOn(proc) });
      return true;
    }
    if (!proc?.run || !proc.head?.running || proc.finishing === proc.head) return false;
    const { run, head } = proc;
    const cancelRetry = () => {
      if (proc.apiRetry) { clearApiRetry(proc); run.emit({ type: "waitingOn", on: null }); }
    };
    if (head.confirmsWorkerSteer && head.sendWorkerSteer) {
      if (run !== context.run) return false;
      const scope = this.steerRuns.get(run) ?? new AbortController();
      this.steerRuns.set(run, scope);
      const uuid = randomUUID();
      return head.sendWorkerSteer(words, uuid, {
        signal: scope.signal,
        current: () => !this.closed && this.procs.get(r.id) === proc && proc.run === run
          && proc.head === head && head.running && proc.finishing !== head && context.current(),
        attempt: () => this.recordCommand(run, uuid, proc.queued),
        queued: () => { cancelRetry(); context.queued(); },
      });
    }
    cancelRetry();
    this.offer(head, run, words, proc.queued);
    return true;
  }

  private offer(head: ClaudeWorkerHead, run: RunHandle, text: string, queued?: Set<string>) {
    const uuid = randomUUID();
    this.recordCommand(run, uuid, queued);
    head.send(text, uuid);
  }

  private recordCommand(run: RunHandle, uuid: string, queued?: Set<string>) {
    const commands = this.commands.get(run) ?? new Set<string>();
    commands.add(uuid);
    this.commands.set(run, commands);
    queued?.add(uuid);
  }

  private endSteering(run: RunHandle | undefined) {
    if (run) this.steerRuns.get(run)?.abort();
  }

  /**
   * Its background work that still holds its report back (a Monitor or a background command, started less than the cap and a
   * minute ago), the oldest first. A command holds it too (2026-11-22): its end wakes the model in the same process, and a
   * report that had gone out before left that turn with no run to take it.
   */
  private liveMonitors(proc: Proc) {
    const now = Date.now();
    return [...proc.background.values()].filter((task) => (task.kind === "monitor" || task.kind === "command") && now - task.since < MONITOR_HOLD_MS).sort((a, b) => a.since - b.since);
  }

  /** The turn's report is kept back: the run stays at work and its row says "Monitor running" (or names the background command). */
  private holdForMonitor(proc: Proc, result: Extract<StreamItem, { kind: "result" }>) {
    proc.queued.clear();
    proc.apiRetries = 0;
    // A turn that began while an API retry waited (a Monitor's event) ended well: no try is owed any more.
    clearApiRetry(proc);
    const hold = proc.monitorHold ?? (proc.monitorHold = { result });
    hold.result = result;
    hold.turn = false;
    this.monitorChanged(proc);
  }

  /** A Monitor started or ended while a report waits for it: say so, and arm what lets the report go. */
  private monitorChanged(proc: Proc) {
    const hold = proc.monitorHold, run = proc.run;
    if (!hold || !run) return;
    // The oldest Monitor's cap has run out: the report is let go (only the turn under way is awaited); a Monitor that
    // lives or starts now does not hold it again, and its row does not say "Monitor running" for it.
    if (proc.capped) return;
    const live = this.liveMonitors(proc)[0];
    // A Monitor lives: its row says so, and the report goes out at the latest when the oldest one's cap runs out. None
    // lives: the Monitor's wake turn is on its way; if it never starts, the report goes out after the grace.
    this.armHold(proc, run, live ? "cap" : "grace", live ? Math.max(0, live.since + MONITOR_HOLD_MS - Date.now()) : monitorWakeGraceMs());
    run.emit({ type: "waitingOn", on: live ? { kind: live.kind === "monitor" ? "monitorRunning" : "command", title: live.title, since: live.since, queued: 0 } : null });
  }

  /** The held report goes out when `wait` is over, unless a turn is under way by then: that turn's own result ends the run. */
  private armHold(proc: Proc, run: RunHandle, on: "cap" | "grace", wait: number) {
    const hold = proc.monitorHold;
    if (!hold) return;
    if (hold.timer) clearTimeout(hold.timer);
    hold.on = on;
    hold.timer = setTimeout(() => {
      const held = proc.monitorHold;
      if (proc.run !== run || !held) return;
      if ((held.turn || this.reconciliations.has(run)) && proc.head?.running && !this.closed) {
        // Keep this older report while a turn or native reconciliation is still pending.
        if (held.on === "cap") proc.capped = true;
        this.armHold(proc, run, "grace", monitorWakeGraceMs());
        return;
      }
      this.end(proc, run, held.result, true);
    }, wait);
    hold.timer.unref?.();
  }

  private waitingOn(proc: Proc): WaitingOn {
    const queued = proc.held?.words.length ?? 0;
    const task = [...proc.background.values()].sort((a, b) => a.since - b.since)[0];
    return task ? { ...task, queued } : { kind: "process", title: "", since: proc.finishingSince ?? proc.held?.since ?? Date.now(), queued };
  }

  private keepAlive(proc: Proc, head: ClaudeWorkerHead) {
    proc.keepAlive = setTimeout(() => {
      proc.keepAlive = undefined;
      if (proc.head !== head || proc.run || proc.held) return;
      const now = Date.now();
      if ([...proc.background.values()].some((task) => now - task.since < BACKGROUND_HOLDS_MS)) { this.keepAlive(proc, head); return; }
      proc.finishing = head;
      proc.finishingSince = now;
      head.finish();
    }, this.options.keepAliveMs ?? 10 * 60_000);
    proc.keepAlive.unref?.();
  }

  private clearReconciliation(run: RunHandle | undefined, command?: string) {
    if (!run) return;
    const waiting = this.reconciliations.get(run);
    if (!waiting || (command !== undefined && waiting.command !== command)) return;
    clearTimeout(waiting.timer);
    this.reconciliations.delete(run);
    return waiting;
  }

  private reconcileTerminal(proc: Proc, head: ClaudeWorkerHead, run: RunHandle, item: ClaudeWorkerCommand) {
    const pending = item[claudeWorkerCompletion];
    if (!pending?.() || !this.commands.get(run)?.has(item.id)) return;
    this.clearReconciliation(run);
    // Native completion starts the existing Worker settlement grace. The SDK does not promise terminal delivery here.
    const timer = setTimeout(() => {
      const waiting = this.reconciliations.get(run);
      if (waiting?.timer !== timer) return;
      if (proc.run !== run || proc.head !== head || !pending()) {
        this.clearReconciliation(run);
        return;
      }
      waiting.expired = true;
      proc.finishing = head;
      proc.finishingSince = Date.now();
      // Keep any earlier verified report for the failure. Its hold must not publish while the tree is retiring.
      clearTimeout(proc.monitorHold?.timer);
      clearTimeout(proc.settle);
      proc.settle = undefined;
      proc.pendingResult = undefined;
      void head.terminate().catch(() => {});
    }, this.options.settleMs ?? WORKER_SETTLE_MS);
    timer.unref?.();
    this.reconciliations.set(run, { command: item.id, timer, expired: false });
  }

  private onItem(id: string, head: ClaudeWorkerHead, item: StreamItem) {
    const proc = this.procs.get(id);
    if (!proc || proc.head !== head || this.closed) return;
    if (item.kind === "toolUse" && item.tool === "Monitor" && !item.parent) (proc.monitorCalls ??= new Set()).add(item.id);
    if (item.kind === "backgroundStarted") {
      const monitor = item.monitor || proc.monitorCalls?.has(item.id) === true;
      proc.background.set(item.id, { kind: monitor ? "monitor" : "command", title: item.description, since: Date.now() });
      this.monitorChanged(proc);
    }
    else if (item.kind === "subagentStarted" && item.background) proc.background.set(item.id, { kind: "agent", title: item.description, since: Date.now() });
    else if (item.kind === "subagentEnded") {
      const gone = proc.background.get(item.id);
      if (proc.background.delete(item.id)) {
        if (proc.held) proc.held.run.emit({ type: "waitingOn", on: this.waitingOn(proc) });
        if (gone?.kind === "monitor" || gone?.kind === "command") this.monitorChanged(proc);
      }
    }
    if (proc.monitorHold && (item.kind === "init" || item.kind === "delta" || item.kind === "textBlock" || item.kind === "assistantText" || item.kind === "toolUse" || item.kind === "toolResult")) proc.monitorHold.turn = true;
    const run = proc.run;
    if (item.kind === "init") {
      const data = proc.record?.engineData;
      if (!run || !item.sessionId || !UUID.test(item.sessionId)) return;
      if (data?.sessionStarted !== true || data.sessionId !== item.sessionId) run.setEngineData({ sessionStarted: true, sessionId: item.sessionId });
      run.emit({ type: "session", conversationId: item.sessionId });
      return;
    }
    if (!run) {
      // A kept-alive process between runs: an approval it asks has nobody to answer it.
      if (item.kind === "permission") head.answer(item.requestId, false, item.input, "Not now: this worker's run has ended.");
      return;
    }
    const event = proc.stream.event(item);
    if (event) { run.emit(event); return; }
    switch (item.kind) {
      case "command":
        // Its end with no "started": read into the turn under way, before that turn's result (nothing more to wait for).
        if (commandEnded(item.state)) {
          proc.queued.delete(item.id);
          if (item.state === "completed") this.reconcileTerminal(proc, head, run, item);
          return;
        }
        if (item.state !== "started" || !proc.queued.delete(item.id)) return;
        // "started" after the turn's result: a turn of its own (init follows), the run goes on until its result.
        // Before the result it was read into the turn under way (no init, no result of its own): nothing more to wait for.
        if (proc.pendingResult) { clearTimeout(proc.settle); proc.settle = undefined; proc.pendingResult = undefined; }
        return;
      case "result": {
        const terminal = (item as ClaudeWorkerResult)[claudeWorkerTerminal];
        if (terminal === false || (terminal === null && !proc.monitorHold?.turn) ||
          (typeof terminal === "string" && !this.commands.get(run)?.delete(terminal))) return;
        if (typeof terminal === "string") this.clearReconciliation(run, terminal);
        if (proc.queued.size) {
          // A follow-up sent during this turn was either read into it or gets a turn of its own right after.
          proc.pendingResult = item;
          proc.settle = setTimeout(() => {
            proc.settle = undefined;
            const result = proc.pendingResult;
            proc.pendingResult = undefined;
            proc.queued.clear();
            if (result) this.end(proc, run, result);
          }, this.options.settleMs ?? WORKER_SETTLE_MS);
          proc.settle.unref?.();
          return;
        }
        this.end(proc, run, item);
        return;
      }
      default: return;
    }
  }

  private end(proc: Proc, run: RunHandle, result: Extract<StreamItem, { kind: "result" }>, release = false) {
    if (proc.run !== run) return;
    const head = proc.head;
    // A good report kept back for its Monitor (or carried over an API retry) goes out with this one (the words of both, once).
    const held = proc.monitorHold?.result;
    const earlier = held?.text || proc.carried;
    if (result.ok && earlier && held !== result && earlier !== result.text) result = { ...result, text: result.text ? `${earlier}\n\n${result.text}` : earlier };
    if (result.ok) proc.carried = undefined;
    // Its Monitor still lives: the turn's report waits for it (an error ends the run at once). Not once the oldest
    // Monitor's cap has let the report go: a newer Monitor does not hold it again.
    if (result.ok && !release && head?.running && proc.finishing !== head && !this.closed && !proc.capped && this.liveMonitors(proc).length) {
      this.holdForMonitor(proc, result);
      return;
    }
    if (proc.monitorHold) { clearHold(proc); run.emit({ type: "waitingOn", on: null }); }
    let error = result.ok ? null : result.error || result.text || null;
    // A failure never takes a good report with it: it goes out with the failure (the core joins them), or after the retry.
    const kept = result.ok ? undefined : earlier;
    if (!result.ok && result.apiPassing) {
      // An API error that passes (a Cloudflare block, an overload): the same session goes on after a wait, the run
      // stays at work. Only once every try failed does it end, in plain words.
      const delays = apiRetryDelays();
      const attempt = (proc.apiRetries ?? 0) + 1;
      if (attempt <= delays.length && head?.running && proc.finishing !== head) {
        proc.apiRetries = attempt;
        proc.carried = kept;
        proc.queued.clear();
        const delay = delays[attempt - 1]!;
        run.emit({ type: "waitingOn", on: { kind: "apiRetry", title: apiRetryText(attempt, delays.length, delay), since: Date.now(), queued: 0 } });
        clearApiRetry(proc);
        proc.apiRetry = setTimeout(() => {
          proc.apiRetry = undefined;
          if (proc.run !== run || proc.head !== head || !head.running || this.closed) return;
          run.emit({ type: "waitingOn", on: null });
          this.offer(head, run, API_RETRY_NOTE);
        }, delay);
        proc.apiRetry.unref?.();
        return;
      }
      error = apiGaveUpText(delays.length, error ?? "");
    }
    this.clearReconciliation(run);
    this.endSteering(run);
    proc.run = undefined;
    proc.carried = undefined;
    proc.capped = undefined;
    proc.queued.clear();
    proc.apiRetries = 0;
    clearApiRetry(proc);
    if (head?.running) this.keepAlive(proc, head);
    run.emit({ type: "end", end: {
      how: result.how ?? (result.ok ? "normal" : "error"), finalText: result.ok ? result.text : kept ? earlierReportText(kept) : null, error, detail: result.subtype,
    } });
  }

  private onExit(id: string, head: ClaudeWorkerHead, exit: Parameters<HeadHandlers["onExit"]>[0]) {
    const proc = this.procs.get(id);
    if (!proc || proc.head !== head) return;
    proc.head = undefined;
    proc.finishing = undefined;
    proc.background.clear();
    proc.monitorCalls?.clear();
    // Hold the next run until the entire previous tree is gone.
    void endTree(head, 1_500).then((gone) => {
      // An earlier tree can finish its check after the session has moved to a new tree.
      const latest = proc.tree === head;
      if (gone && latest) proc.tree = undefined;
      const held = proc.held;
      if (!held || this.closed || !latest) return;
      proc.held = undefined;
      held.run.emit({ type: "waitingOn", on: null });
      const sessionId = nonEmpty(held.record.engineData.sessionId) ?? held.record.conversationId ?? held.record.id;
      try { this.spawn(proc, held.record, held.words.join("\n\n"), held.run, sessionId); } catch (error) {
        held.run.emit({ type: "end", end: { how: "error", finalText: null, error: (error as Error).message, detail: "spawn" } });
      }
    });
    if (proc.keepAlive) { clearTimeout(proc.keepAlive); proc.keepAlive = undefined; }
    clearApiRetry(proc);
    const run = proc.run;
    if (this.clearReconciliation(run)?.expired && run && !this.closed) {
      // The native Head calls onExit only after the exact query and owned process tree have ended.
      this.end(proc, run, {
        kind: "result", ok: false, text: "", subtype: "claude_terminal_unconfirmed",
        error: "Claude completed the command, but its terminal result could not be verified. The command may have run. Botling retired the process without replaying it.",
      }, true);
      return;
    }
    if (proc.settle) {
      clearTimeout(proc.settle);
      proc.settle = undefined;
      const result = proc.pendingResult;
      proc.pendingResult = undefined;
      if (result && run) { this.end(proc, run, result); return; }
    }
    if (!run || this.closed) return;
    if (proc.monitorHold) { this.end(proc, run, proc.monitorHold.result, true); return; }
    this.endSteering(run);
    proc.run = undefined;
    const carried = proc.carried;
    proc.carried = undefined;
    proc.capped = undefined;
    run.emit({ type: "end", end: {
      how: "exited", finalText: carried ? earlierReportText(carried) : null, detail: exit.signal ?? `exit ${exit.code}`,
      error: `The worker's process ended before its report${exit.code !== null ? ` (exit ${exit.code})` : ""}.${exit.stderr ? `\n${exit.stderr.slice(-2_000)}` : ""}`,
    } });
  }

  /** Ends its process (its work so far stays in its session); also a worker not at work: its kept-alive process. */
  async stop(r: Readonly<WorkerLedgerRecord>) {
    const proc = this.procs.get(r.id);
    if (!proc) return { cleaned: true };
    this.clearReconciliation(proc.run);
    this.endSteering(proc.run);
    proc.run = undefined;
    proc.held = undefined;
    proc.carried = undefined;
    proc.capped = undefined;
    proc.queued.clear();
    clearApiRetry(proc);
    clearHold(proc);
    if (proc.settle) { clearTimeout(proc.settle); proc.settle = undefined; proc.pendingResult = undefined; }
    if (proc.keepAlive) { clearTimeout(proc.keepAlive); proc.keepAlive = undefined; }
    const tree = proc.tree ?? proc.head;
    if (!tree) return { cleaned: true };
    // Clean only once its tree is confirmed gone; otherwise it is kept, for recovery to end it again.
    const ended = await this.ended(proc, r, tree);
    return { cleaned: ended };
  }

  /**
   * Ends `tree` and confirms it is gone (the process layer's `endTree`, checked live, and no recorded process of it
   * lives on); then it is let go.
   */
  private async ended(proc: Proc, r: Readonly<WorkerLedgerRecord>, tree: ClaudeWorkerHead): Promise<boolean> {
    const gone = await endTree(tree, 1_500) && !r.processes.some(({ pid, started }) => pid === tree.pid && processStartTime(pid) === started);
    if (gone) {
      if (proc.tree === tree) proc.tree = undefined;
      if (proc.head === tree) proc.head = undefined;
    }
    return gone;
  }

  answer(r: Readonly<WorkerLedgerRecord>, nativeId: string, allow: boolean, input: Record<string, unknown>, message?: string) {
    this.procs.get(r.id)?.head?.answer(nativeId, allow, input, message);
  }

  /**
   * An interrupted worker may continue only once its old processes are gone (never two processes on one session). A
   * pid with the recorded start time is that process, still alive.
   */
  recover(r: Readonly<WorkerLedgerRecord>): RecoverResult | Promise<RecoverResult> {
    const proc = this.procs.get(r.id);
    const tree = proc?.tree;
    // Its kept-alive process, at hand and fine: the next run goes into it.
    if (proc && tree && proc.head === tree && tree.running && r.cleanup !== "failed") return { state: "clean" };
    // A tree a stop could not end, or one whose leader exited: ended and confirmed gone first.
    if (proc && tree) {
      return this.ended(proc, r, tree).then((ended): RecoverResult => ended ? { state: "clean" }
        : { state: "blocked", reason: "This worker's earlier process could not be ended; it cannot be resumed until it has." });
    }
    const alive = r.processes.some(({ pid, started }) => processStartTime(pid) === started);
    return alive ? { state: "blocked", reason: "This worker's earlier process is still running; it cannot be resumed until it has ended." } : { state: "clean" };
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.procs.values()].map((proc) => {
      this.clearReconciliation(proc.run);
      this.endSteering(proc.run);
      if (proc.settle) clearTimeout(proc.settle);
      if (proc.keepAlive) clearTimeout(proc.keepAlive);
      clearApiRetry(proc);
      clearHold(proc);
      Object.assign(proc, { settle: undefined, keepAlive: undefined, pendingResult: undefined, run: undefined, held: undefined, carried: undefined, capped: undefined });
      const tree = proc.tree ?? proc.head;
      proc.head = undefined;
      return tree?.terminate(1_500);
    }));
  }
}

/**
 * claude-workers.json for a core of its own (no member ledger: tests, tools). A worker the journal still lists at work
 * was cut off by a crash: it goes to the core as running, so the core marks it interrupted and writes that down.
 */
class ClaudeJournal extends ClaudeLegacyStore {
  load(): WorkerLedgerRecord[] {
    return super.load().map((r) => (r.interruptedBy === "crash" ? { ...r, status: "running" as const } : r));
  }
}

/** The status words app_cancel_task answers with (the journal's). */
const statusWord = (status: WorkerLedgerRecord["status"]) => (status === "done" ? "completed" : status);

/** A bot's Claude workers: the shared worker core with the Claude adapter, behind the interface the bot has always used. */
export class ClaudeWorkers implements WorkerHost {
  readonly workerHostKind = "claude-process" as const;
  readonly steersRunning = true;
  /** The shared core that holds these workers (state, runs, reports, approvals). */
  readonly core: WorkerCore;
  private readonly adapter: ClaudeWorkerAdapter;

  constructor(
    options: ClaudeWorkersOptions,
    emit: (item: CodexItem) => void,
    /** Hands a run's report to the coordinator; false: it could not take it now (it stays pending for `redeliver`). */
    report: (id: string, text: string, run: number) => boolean,
    factory: (config: HeadConfig, handlers: HeadHandlers) => ClaudeWorkerHead,
  ) {
    this.adapter = new ClaudeWorkerAdapter(options, factory);
    const core: WorkerCoreOptions = {
      store: new ClaudeJournal(options.file),
      // A Claude coordinator is done with a report once it has it (decision D4: no checkpoint).
      port: { ack: "none", deliver: (r, text) => (report(r.id, text, r.run) ? "taken" : "busy") },
      sink: { item: emit },
      adapters: [this.adapter],
      ownerSessionId: () => options.ownerSessionId(),
      maxRunning: () => workerLimit(options.maxRunning?.()),
      log: (line) => options.log?.(line),
    };
    this.core = options.core?.(core, { claudeFile: options.file }) ?? new WorkerCore(core);
    this.adapter.notify = (id, args) => ({ ...this.core.notifyOwner(id, args), message: "Sent to your owner. Keep working; an answer, if any, joins this run as a message." });
  }

  listWorkers(): WorkerInfo[] { return this.core.listWorkers(); }
  /** `via`: the plugin that sends (plugin-workers.ts): the words reach the worker with a line that says so. */
  sendToWorker(id: string, words: string, via?: StartedBy): WorkerSendResult | Promise<WorkerSendResult> { return this.core.sendToWorker(id, words, "owner", via); }
  stopWorker(id: string): Promise<boolean> { return this.core.stopWorker(id); }
  /** settings.json's `claudeWorkerLimit` changed: a raised limit lets waiting workers start now. */
  slotsChanged(): void { this.core.slotsChanged(); }
  /** workers.ts `setWorkerOwner`: a report still waiting for the coordinator goes to the owner instead. */
  setWorkerOwner(id: string, owner: WorkerOwner | null): WorkerOwnerResult { return this.core.setWorkerOwner(id, owner); }
  /** An approval card's answer (`worker:<task>:<run>:<claude's request id>`). */
  answer(requestId: string, allow: boolean, input: Record<string, unknown>, message?: string): boolean { return this.core.answer(requestId, allow, input, message); }
  /** Reports that did not reach the coordinator (it could not take them, or the app stopped first): handed over again, once each. */
  redeliver() { this.core.redeliver(); }
  get running(): string[] { return this.core.running; }
  /**
   * The app is quitting (or the bot is removed): every worker's process ends. One at work is `interrupted`; it is not
   * replayed, and a later app_send_message resumes its session (`--resume`).
   */
  close(): Promise<void> { return this.core.close(); }

  /** A handoff a plugin asked for (plugin-workers.ts, after its checks): the worker is marked `pluginStarted` (less than a bot's own). */
  startFor(args: Record<string, unknown>, startedBy?: StartedBy): Promise<{ task_id: string; run: number }> {
    return this.core.handoff("claude-process", { ...args, [PLUGIN_STARTED]: true, [ADMITTED]: true }, startedBy);
  }

  /** Where a worker stands now, for a plugin that was away (restart pickup, plugin-workers.ts); null: no such worker. */
  look(id: string): { run: number; running: boolean; status: string; report: string; botOwed: boolean } | null {
    const r = this.core.get(id);
    // `botOwed`: the report is still waiting for the bot's head (not handed to it yet); the next run would reset it (workers.send refuses then, O05).
    return r ? { run: r.run, running: r.status === "running" || r.status === "new", status: statusWord(r.status), report: r.report.text ?? "", botOwed: r.report.state === "pending" || r.report.state === "dispatching" } : null;
  }

  /** The app tools (the coordinator's in-process MCP server). */
  async tool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (name === "app_handoff") {
      // The Agent tool's own names (prompt, description) and "task" are taken too: models carry them over (live check).
      const started = await this.core.handoff("claude-process", args);
      const record = this.core.get(started.task_id);
      const ignored = Array.isArray(record?.engineData.effortIgnored) ? record.engineData.effortIgnored as string[] : [];
      const effort = record ? this.adapter.runtime(record).reasoningEffort : null;
      const notice = ignored.length ? `Effort "${ignored.join('", "')}" ignored: Claude takes ${CLAUDE_EFFORTS.join(", ")}. The worker runs at ${effort ?? "the model's default"} effort.` : undefined;
      return { ...started, effort, ...(notice ? { notice } : {}), message: "The worker runs on its own in this folder. Its report arrives later as an app message (<app_task_result>). Start any other independent workers you need, say in one sentence what you handed off, then finish your turn: do not wait or poll." };
    }
    if (name === "app_send_message") {
      const sent = await this.core.message(args);
      return { ...sent, message: sent.status === "steered" ? "Joined into its run under way." : "Its next run started; its report comes as an app message." };
    }
    if (name === "app_cancel_task") {
      const id = typeof args.task_id === "string" ? args.task_id : "";
      const { status } = await this.core.cancel(id, args.run as number | undefined);
      return { task_id: id, run: this.core.get(id)?.run, status: statusWord(status) };
    }
    throw new Error(`Unknown app tool ${name}.`);
  }
}

/** claude-workers.json in a bot's store. */
export const claudeWorkersFile = (storeDir: string) => join(storeDir, "claude-workers.json");
