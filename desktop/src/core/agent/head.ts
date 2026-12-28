import { HtmlPreviewOutput } from "../app-tools/html-preview";
import { WAIT_TOOLS } from "../worker-core/wait";
import { capabilitiesOf } from "./capabilities";
import { ClaudeRequestTracker } from "../token-speed";
import { BACKGROUND_CAP_HOOK, backgroundCapDecision } from "./background-cap";
import { HELD_WAKE_REASON } from "./late-background";

const BACKGROUND_WAKE_HOOK = "botling-background-wake";
import { BOT_FILES_GREP_HOOK, BOT_FILES_GREP_MATCHER, botFilesGrepDecision } from "./bot-files-grep";
import { claudeAutoRiskSettings } from "./auto-risk-policy";
import { siteToolsGuardDecision } from "../site-tools-guard";
import { APP_WORKERS_OFF_TOOLS, BASH_SEARCH_TOOLS, ENGINE_OFF_TOOLS, engineSkillOverrides } from "./engine-layer";
import { safeExternalMcpForLaunch } from "./external-mcp";
import { claudeHotEffortEnabled, settingsChange, type HotSettings } from "./hot-settings";
// A bot's head: one long-lived `claude -p --input-format stream-json` process (as the Swift app's
// `ClaudeAgentProcess`). Messages go in as JSON lines on stdin; replies, tool calls and permission
// requests come out as stream-json lines. It runs in its own process group (see process/tree.ts)
// so ending it ends every tool command and helper it started.
//
// This class only speaks the protocol. Turn bookkeeping, approvals, gates and restarts are the
// bot's (bot.ts).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { imageMediaType } from "../attachments";
import { processTreeAdapter, type ManagedProcess, type ProcessTreeAdapter, type TerminateResult } from "../process/tree";
import { registerMemoryProbe } from "../memory-probes";
import { CLI_LINE_TOO_LONG, claudeEnvironment, splitLines } from "./runner";
import { cliStartError, resolveExecutable } from "../process/executable";
import { parseLine, type StreamItem } from "./stream";
import { HEAD_CAPABILITIES, type HeadAdapter } from "./head-adapter";
import { z } from "zod";

export interface HeadConfig {
  /** `claude`, or the fake CLI's interpreter for tests. */
  command: string;
  /** Put before claude's own arguments (the fake CLI's script path). */
  prefixArgs?: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  sessionId: string;
  /** Go on with `sessionId` (`--resume`) instead of starting it (`--session-id`). */
  resume: boolean;
  model?: string | null;
  /** More folders it may use (`--add-dir`). */
  addDirs?: string[];
  /** How hard it thinks (`--effort`); null: the model's default. */
  effort?: string | null;
  /** Tools it uses without asking (`--allowedTools`); anything else is asked about. */
  allowedTools: string[];
  /** Explicit tool inventory for an app execution role; omitted for ordinary heads. */
  tools?: string[];
  /** Appended to claude's system prompt. */
  systemPrompt?: string | null;
  /**
   * A lean process (a card worker, which only gathers a few numbers): no MCP server but the app's own (`--strict-mcp-config`), no skills or
   * slash commands (`--disable-slash-commands`), only the project's own settings files (`--setting-sources project`), and no plugins. Each of
   * these costs start-up time and prompt tokens it does not use. The `--settings` of this config (allow rules, hooks) still apply. None in harmless mode.
   */
  lean?: boolean;
  /**
   * The engine layer (engine-layer.ts, M4a; a trial for the folders of settings `promptLayout.v2`): the user's own Claude layer
   * is not read (`--setting-sources project,local`), only the MCP servers this config names are (`--strict-mcp-config`: the app's
   * and `pluginMcp`), the engine tools Botling's bots never use are off (`--disallowedTools`), and the
   * common skill set is the `pluginDirs`. None in harmless mode (`--safe-mode`) and in lean mode (which is stricter).
   */
  engineLayer?: boolean;
  /** With `engineLayer`: an app worker's skill list, shorter than a head's (engine-layer.ts `engineSkillOverrides`). */
  workerSkills?: boolean;
  /** false: Claude Code's auto-memory is off (`autoMemoryEnabled`): neither its instructions nor its index, and nothing is written. App workers. */
  autoMemory?: boolean;
  /** With `engineLayer`: what of the user's settings file is still wanted, as `--settings` content (engine-layer.ts `engineLayerCarry`). */
  userSettings?: Record<string, unknown> | null;
  /** With `engineLayer`: MCP servers of the enabled plugins' Claude parts, by name, for `--mcp-config` (`strict` drops their own). */
  pluginMcp?: Record<string, unknown> | null;
  /** With `engineLayer`: per-bot opted-in external MCP servers (external-mcp.ts), merged into `--mcp-config` without auto-allowing tools. */
  externalMcp?: Record<string, unknown> | null;
  /**
   * Development and live tests: no MCP servers, no CLAUDE.md/hooks/plugins (`--safe-mode`), no
   * session written to ~/.claude, and only `harmlessTools` (default none) exist at all.
   */
  harmless?: boolean;
  harmlessTools?: string[];
  /** Plugins' Claude parts (`--plugin-dir`); none in harmless mode. */
  pluginDirs?: string[];
  /** false: nothing is asked about (`asksPermission` off): no permission prompt tool. */
  askPermission?: boolean;
  /** With `resume`: go on in a copy of that session (`--fork-session`), leaving it as it was. */
  forkSession?: boolean;
  /** false: its transcript is not kept (`--no-session-persistence`). */
  persistSession?: boolean;
  /** Tools it may not use at all (`--disallowedTools`, beside AskUserQuestion when it asks). */
  disallowedTools?: string[];
  /**
   * Claude Code's auto mode (`--permission-mode auto`, 1.x's `autoMode`): its classifier approves safe
   * actions itself and blocks risky ones; only what it still asks about comes as a permission request.
   * Off: `acceptEdits`, and every tool not allowed is asked about.
   */
  autoMode?: boolean;
  /** Explicit app opt-in; harmless test sessions still retain their restrictions. */
  bypassPermissions?: boolean;
  /** Permission rules let through without asking ("Bash(rm -rf build)"): calls the user allowed after auto mode blocked them (`--settings`). */
  allowRules?: string[];
  /**
   * The app's own tools (app_handoff, …), served by this process's host over the SDK control channel: `--mcp-config`
   * names an in-process ("sdk") server and claude sends its MCP requests as `mcp_message` control requests, answered
   * by `HeadHandlers.onAppTool`. Its tools are allowed without asking (`mcp__<server>__<tool>`). None in harmless mode.
   */
  appMcp?: { server: string; tools: AppToolSpec[] } | null;
  /**
   * Native subagents are off: Agent and Task are removed (`--disallowedTools`; spike S6: the init list names it Task,
   * calls name it Agent), and a PreToolUse hook denies any call that still comes with this reason, in case a CLI
   * version ignores the disallow. None in harmless mode.
   */
  agentGuard?: string | null;
  /** The site tools folder this session may not write (every bot but Maintainer, and their workers; site-tools-guard.ts). */
  siteToolsGuard?: { folder: string } | null;
}

/** One app tool as MCP's tools/list gives it. */
export interface AppToolSpec { name: string; description: string; inputSchema: Record<string, unknown> }

/** The PreToolUse hook that keeps native subagents out of a head whose workers the app manages. */
export const AGENT_GUARD_HOOK = "botling-agent-guard";
const NATIVE_AGENT_TOOLS = ["Agent", "Task"];
const ToolCallBlock = z.object({ type: z.literal("tool_use"), id: z.string() });
const ToolAnswerBlock = z.object({ type: z.literal("tool_result"), tool_use_id: z.string() });

/** The fields of a stream frame that `trackForeground` reads. */
interface ForegroundFrame {
  type?: string; subtype?: string; state?: string; command_uuid?: unknown; task_type?: string; is_backgrounded?: boolean;
  tool_use_id?: string; parent_tool_use_id?: string | null; message?: { content?: unknown };
}
/** The PreToolUse hook that keeps every session but Maintainer's out of the browser's site tools folder. */
export const SITE_TOOLS_GUARD_HOOK = "botling-site-tools-guard";
/** How long the CLI has to answer the policy `initialize` before the head fails closed. Under load it took ~20 s (2026-11-06). */
export const POLICY_INIT_TIMEOUT_MS = 60_000;

const backgroundRequest = (toolUseId: string) =>
  ({ type: "control_request", request_id: `background-${randomUUID()}`, request: { subtype: "background_tasks", tool_use_id: toolUseId } });

/** The hook's answer: every Agent/Task call is denied with `reason` (shown to the model as "PreToolUse:Agent hook error: <reason>"). */
export function agentGuardDecision(input: any, reason: string): Record<string, unknown> {
  if (input?.hook_event_name !== "PreToolUse" || !NATIVE_AGENT_TOOLS.includes(input?.tool_name)) return {};
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}

/** Only normal bot sessions explicitly carry the app setting. Auxiliary sessions omit it. */
export function claudeSessionPermissionConfig(session: { autoMode?: boolean; allowRules?: string[]; claudeBypassPermissions?: boolean }) {
  return { autoMode: session.autoMode ?? false, allowRules: session.allowRules ?? [], bypassPermissions: session.claudeBypassPermissions === true };
}

/** claude's arguments for a long-lived head (cf. `ClaudeAgentProcess.arguments`). */
/** App tools that run a command of the model's choosing: asked about like any command, never pre-allowed. */
const ASKED_APP_TOOLS: ReadonlySet<string> = WAIT_TOOLS;

export function headArguments(config: HeadConfig): string[] {
  const args = [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    config.resume ? "--resume" : "--session-id", config.sessionId,
    "--permission-mode", config.harmless ? "default" : config.bypassPermissions ? "bypassPermissions" : config.autoMode ? "auto" : "acceptEdits",
  ];
  if (config.forkSession && config.resume) args.push("--fork-session");
  if (config.persistSession === false && !config.harmless) args.push("--no-session-persistence");
  // Approvals are asked on stdout and answered on stdin.
  if (config.askPermission !== false) args.push("--permission-prompt-tool", "stdio");
  // Bots ask in the chat; AskUserQuestion would arrive as a permission request with no way to answer it.
  const guard = !!config.agentGuard && !config.harmless;
  const layer = engineLayerOn(config);
  const disallowed = [...new Set([...(config.askPermission !== false ? ["AskUserQuestion"] : []), ...(guard ? NATIVE_AGENT_TOOLS : []), ...(config.disallowedTools ?? []),
    ...(layer ? [...ENGINE_OFF_TOOLS, ...(guard ? APP_WORKERS_OFF_TOOLS : [])] : []), ...(searchesWithRg(config) ? BASH_SEARCH_TOOLS : [])])];
  if (disallowed.length) args.push("--disallowedTools", disallowed.join(","));
  const app = config.appMcp && !config.harmless ? config.appMcp : null;
  const allowed = config.harmless ? [] : [...new Set([...config.allowedTools, ...(app?.tools.filter((tool) => !ASKED_APP_TOOLS.has(tool.name)).map((tool) => `mcp__${app.server}__${tool.name}`) ?? [])])];
  if (allowed.length) args.push("--allowedTools", allowed.join(","));
  if (config.tools && !config.harmless) args.push("--tools", config.tools.join(","));
  if (config.model) args.push("--model", config.model);
  if (config.effort) args.push("--effort", config.effort);
  // In `--settings`, as a command may hold commas (AgentProcess.swift's `settingsJSON`).
  if (!config.harmless) {
    const carried: Record<string, unknown> = layer ? { ...layerSettings(config), skillOverrides: engineSkillOverrides(config.cwd, !!config.workerSkills) } : {};
    if (config.autoMemory === false) carried.autoMemoryEnabled = false;
    const settings: Record<string, unknown> = { ...carried, ...JSON.parse(allowSettings(config.allowRules ?? [])), ...claudeAutoRiskSettings(config.autoMode, config.bypassPermissions) };
    // The user's own permission rules and the app's allow rules are one list (the flag layer has one `permissions`).
    if (layer && config.allowRules?.length) settings.permissions = layerPermissions(config, config.allowRules);
    if (Object.keys(settings).length) args.push("--settings", JSON.stringify(settings));
  }
  // The app's own instructions (Prompts.swift's). Not in harmless mode: they rely on Read/Write/Edit
  // (memory.md, routines), and a live run with no tools but these instructions wrote fake tool calls
  // as text for minutes instead of answering (Phase 2a).
  if (config.systemPrompt && !config.harmless) args.push("--append-system-prompt", config.systemPrompt);
  const lean = !!config.lean && !config.harmless;
  if (lean) args.push("--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "project");
  if (layer) args.push("--strict-mcp-config", "--setting-sources", "project,local");
  if (!config.harmless && !lean) for (const dir of config.pluginDirs ?? []) args.push("--plugin-dir", dir);
  if (!config.harmless) for (const dir of config.addDirs ?? []) args.push("--add-dir", dir);
  // With the layer `--strict-mcp-config` drops plugin servers too: they come here, beside opted-in external servers and the app's own (sdk) server.
  const external = layer ? safeExternalMcpForLaunch(config.externalMcp, config.pluginMcp, app?.server) : {};
  const servers = { ...external, ...(layer ? config.pluginMcp ?? {} : {}), ...(app ? { [app.server]: { type: "sdk", name: app.server } } : {}) };
  if (app || (layer && Object.keys(servers).length)) args.push("--mcp-config", JSON.stringify({ mcpServers: servers }));
  if (config.harmless) {
    args.push("--safe-mode", "--strict-mcp-config", "--no-session-persistence", "--tools", (config.harmlessTools ?? []).join(","));
  }
  return args;
}

/**
 * Whether `rg` in this process does all the pre-allowed Grep did: it has Bash (not a harmless test session, not left out of
 * its tool list, not disallowed), and a search is never asked about. With `acceptEdits` and no Bash in the allow list, claude
 * 2.1.358 asks about an `rg` outside the working folders, where Grep ran: such a session keeps Grep and Glob.
 */
function searchesWithRg(config: HeadConfig): boolean {
  const bash = !config.harmless && (config.tools?.includes("Bash") ?? true) && !config.disallowedTools?.includes("Bash");
  return bash && !!(config.bypassPermissions || config.autoMode || config.allowedTools.includes("Bash"));
}

/** Whether the engine layer applies to this process (not in harmless mode, and a lean card process has its own, stricter flags). */
function engineLayerOn(config: HeadConfig): boolean { return !!config.engineLayer && !config.harmless && !config.lean; }

/** The `permissions` the engine layer sends: the user's own rules (allow, deny, ask) with `rules`, the app's allow rules, joined into its allow list. */
function layerPermissions(config: HeadConfig, rules: readonly string[]): Record<string, unknown> {
  const own = (layerSettings(config).permissions ?? {}) as { allow?: string[] };
  return { ...own, allow: [...new Set([...(own.allow ?? []), ...rules])] };
}

/**
 * `--settings` content the engine layer adds: the user's own file as far as it is still wanted (`engineLayerCarry`). Its `model` and
 * `effortLevel` apply only when the app names none, so `--model` and `--effort` are the only word when they are given.
 */
function layerSettings(config: HeadConfig): Record<string, unknown> {
  const user: Record<string, unknown> = config.userSettings ?? {};
  // `env` is never put in an argument list (a token in it would show in `ps`): the launcher gives it to the process itself (engine-layer.ts `splitCarry`).
  const { model, effortLevel, env: _env, ...rest } = user;
  return { ...rest, ...(!config.model && model ? { model } : {}), ...(!config.effort && effortLevel ? { effortLevel } : {}) };
}

/** `{"permissions":{"allow":[…]}}`: the flag settings layer's allow rules; the user's own settings files stay as they are. */
export function allowSettings(rules: string[]): string {
  return JSON.stringify(rules.length ? { permissions: { allow: rules } } : {});
}

export interface HeadExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  /** An app-authored failure reason that can be shown without exposing engine diagnostics. */
  reason?: string;
  /** The app ended it (finish, terminate); false: it crashed or quit by itself. */
  expected: boolean;
  /** It printed nothing at all before exiting (a resume of an unknown session, a bad flag). */
  silent: boolean;
  /** The exit notification is terminal, but the old group still owns its execution slot. */
  groupUnconfirmed?: true;
  /** The engine refused the restart's strict resume of the session (Codex's `thread/resume`): retrying it would be refused again. */
  resumeRefused?: true;
}

export interface HeadHandlers {
  onItem(item: StreamItem): void;
  onExit(exit: HeadExit): void;
  /** An app tool call (`HeadConfig.appMcp`): its result (JSON-able), or a thrown error the model reads. */
  onAppTool?(name: string, args: Record<string, unknown>): Promise<unknown>;
  /** A prompt claude is about to run (`UserPromptSubmit`; its own background notices are prompts too). true: not this one. */
  onBackgroundWake?(prompt: unknown): boolean;
  /** true: a late end of this process's own background Bash is taken by the app, so its wait is not capped. */
  lateBackground?(): boolean;
}

export class ClaudeHead implements HeadAdapter {
  readonly engine = "claude" as const;
  readonly capabilities = HEAD_CAPABILITIES.claude;
  private process: ManagedProcess | null = null;
  private buffer = "";
  /** A stdout line passed MAX_CLI_LINE_CHARS: the CLI is being ended and its output is no longer read. */
  private overflowed = false;
  private stderrTail = "";
  private printed = false;
  private expected = false;
  private closed = false;
  private exitedResolve!: () => void;
  /** Resolves when the CLI process has exited. */
  readonly exited = new Promise<void>((resolve) => (this.exitedResolve = resolve));
  running = false;
  private monitorInit: string | null = null;
  private monitorPolicyFailed = false;
  private monitorInitTimer: ReturnType<typeof setTimeout> | null = null;
  private queuedMessages: unknown[] = [];
  /**
   * Its foreground subagents at work, by the id of the top-level Agent/Task call that started each: a message sent
   * `now` moves them to the background first (`background_tasks`), as claude would otherwise wait for one and then stop it.
   */
  private foregroundAgents = new Set<string>();
  /** Its own Bash calls not asked to run in the background, until their result: true once one has its task and can be moved. */
  private foregroundShells = new Map<string, boolean>();
  /** Messages sent `now` that claude has not begun to read: a command that can only be moved later is moved for them. */
  private unreadNow = new Set<string>();
  /** Control requests the app waits on (`set_model`, …): resolved with whether claude answered success. */
  private controls = new Map<string, { resolve(ok: boolean): void; timer: ReturnType<typeof setTimeout> }>();

  constructor(readonly config: HeadConfig, private handlers: HeadHandlers, private adapter: ProcessTreeAdapter = processTreeAdapter()) {}

  get pid() {
    return this.process?.pid ?? -1;
  }

  /** The launch config a restart resumes from (`HeadAdapter.nativeConfig`). */
  get nativeConfig(): HeadConfig { return this.config; }

  start() {
    // The app's allow rules do not go in `--settings`: claude keeps those for the process's life, whatever a later
    // `apply_flag_settings` says (seen with 2.1.354), so one the user takes back would still pass. `allow` below gives
    // them, where a later, shorter list replaces them.
    const rules = this.config.harmless ? [] : this.config.allowRules ?? [];
    const args = [...(this.config.prefixArgs ?? []), ...headArguments({ ...this.config, allowRules: [] })];
    const env = claudeEnvironment(this.config.env);
    const managed = this.adapter.spawn(resolveExecutable(this.config.command, env), args, { cwd: this.config.cwd, env });
    this.process = managed;
    this.running = true;
    const child = managed.child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    // The unfinished stdout line, for the memory sentinel's report (server/memory-sentinel.ts).
    const forgetBuffer = registerMemoryProbe("claude.stdoutPendingChars", () => this.buffer.length);
    child.stdout.on("data", (chunk: string) => this.read(chunk));
    child.stderr.on("data", (chunk: string) => { this.stderrTail = (this.stderrTail + chunk).slice(-4_000); });
    child.stdin.on("error", () => { /* EPIPE once it exited */ });
    let reported = false;
    const report = (code: number | null, signal: NodeJS.Signals | null, extra = "") => {
      if (reported) return;
      reported = true;
      forgetBuffer();
      if (this.monitorInitTimer) clearTimeout(this.monitorInitTimer);
      this.queuedMessages = [];
      this.running = false;
      this.closed = true;
      this.settleControls();
      if (this.buffer.trim()) this.line(this.buffer.trim());
      this.buffer = "";
      this.exitedResolve();
      this.handlers.onExit({ code, signal, stderr: `${this.stderrTail}${extra}`.trim(), expected: this.expected, silent: !this.printed });
    };
    child.once("error", (error) => report(null, null, cliStartError("claude", this.config.command, error)));
    child.once("close", (code, signal) => report(code, signal));
    // The SDK control hook runs before execution, including auto/bypass mode.
    // Unsupported CLIs fail closed before any queued user input is sent.
    // The app's tools and the native-subagent guard register in the same initialize, before any input.
    const guard = !this.config.harmless && !!this.config.agentGuard;
    const app = !this.config.harmless && this.config.appMcp ? this.config.appMcp : null;
    const siteTools = !this.config.harmless && !!this.config.siteToolsGuard;
    const bgCap = !this.config.harmless; // background waits stay within 50 minutes, except where background-cap.ts says
    // and, in a session that still has Grep (no Bash), it finds a bot's own files in its gitignored .bot folder (bot-files-grep.ts)
    if (guard || app || siteTools || bgCap) {
      this.monitorInit = `monitor-policy-${randomUUID()}`;
      this.monitorInitTimer = setTimeout(() => this.failMonitorPolicy(), POLICY_INIT_TIMEOUT_MS);
      this.monitorInitTimer.unref();
      const hooks = [...(guard ? [{ matcher: "^(Agent|Task)$", hookCallbackIds: [AGENT_GUARD_HOOK] }] : []),
        ...(siteTools ? [{ matcher: "^(Edit|Write|MultiEdit|NotebookEdit|Bash)$", hookCallbackIds: [SITE_TOOLS_GUARD_HOOK] }] : []),
        ...(bgCap ? [{ matcher: "^(Bash|Monitor)$", hookCallbackIds: [BACKGROUND_CAP_HOOK] }, { matcher: BOT_FILES_GREP_MATCHER, hookCallbackIds: [BOT_FILES_GREP_HOOK] }] : [])];
      const wake = !this.config.harmless && this.handlers.onBackgroundWake ? { UserPromptSubmit: [{ hookCallbackIds: [BACKGROUND_WAKE_HOOK] }] } : {};
      this.write({ type: "control_request", request_id: this.monitorInit, request: { subtype: "initialize",
        ...(hooks.length ? { hooks: { PreToolUse: hooks, ...wake } } : {}), ...(app ? { sdkMcpServers: [app.server] } : {}) } });
    }
    // Ahead of any input: what waits for the policy above is written only once claude answers it.
    if (rules.length) this.allow(rules);
  }

  private read(chunk: string) {
    if (this.overflowed) return;
    this.printed = true;
    const { rest, overflow } = splitLines(this.buffer, chunk, (line) => this.line(line));
    this.buffer = rest;
    if (!overflow) return;
    // A line that never ends (8 MB): the run fails cleanly, claude is ended and nothing more is kept.
    this.overflowed = true;
    this.queuedMessages = [];
    this.stderrTail = `${this.stderrTail}\n${CLI_LINE_TOO_LONG}`.slice(-4_000);
    void this.process?.terminate({ graceMs: 0 });
  }

  private speed = new ClaudeRequestTracker();
  private failMonitorPolicy() {
    this.monitorPolicyFailed = true;
    if (this.monitorInitTimer) clearTimeout(this.monitorInitTimer);
    this.queuedMessages = [];
    this.stderrTail += "\nBotling could not register its tool policy (the native subagent guard, the background wait cap, the app tools); no queued user input was sent.";
    void this.process?.terminate({ graceMs: 0 });
  }

  private line(line: string) {
    let message: any;
    try { message = JSON.parse(line); } catch { /* parseLine handles other input */ }
    if (this.monitorInit && message?.type === "control_response" && message.response?.request_id === this.monitorInit) {
      if (this.monitorPolicyFailed) return;
      if (message.response.subtype !== "success") { this.failMonitorPolicy(); return; }
      if (this.monitorInitTimer) clearTimeout(this.monitorInitTimer);
      this.monitorInit = null;
      for (const queued of this.queuedMessages.splice(0)) this.write(queued);
      return;
    }
    const control = message?.type === "control_response" ? this.controls.get(message.response?.request_id) : undefined;
    if (control) {
      this.controls.delete(message.response.request_id);
      clearTimeout(control.timer);
      control.resolve(message.response.subtype === "success");
      return;
    }
    if (message?.type === "control_request" && message.request?.subtype === "hook_callback" && message.request.callback_id === BACKGROUND_WAKE_HOOK) {
      // A failure here lets claude run the prompt: nothing is ever dropped for it.
      let held = false;
      try { held = this.handlers.onBackgroundWake?.(message.request.input?.prompt) === true; } catch { held = false; }
      this.write({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: held ? { decision: "block", reason: HELD_WAKE_REASON } : {} } });
      return;
    }
    if (message?.type === "control_request" && message.request?.subtype === "hook_callback" && message.request.callback_id === AGENT_GUARD_HOOK) {
      this.write({ type: "control_response", response: { subtype: "success", request_id: message.request_id,
        response: agentGuardDecision(message.request.input, this.config.agentGuard ?? "Native subagents are off here.") } });
      return;
    }
    if (message?.type === "control_request" && message.request?.subtype === "hook_callback" && message.request.callback_id === SITE_TOOLS_GUARD_HOOK) {
      const guard = this.config.siteToolsGuard;
      this.write({ type: "control_response", response: { subtype: "success", request_id: message.request_id,
        response: guard ? siteToolsGuardDecision(message.request.input, { folder: guard.folder, cwd: this.config.cwd }) : {} } });
      return;
    }
    if (message?.type === "control_request" && message.request?.subtype === "hook_callback" && message.request.callback_id === BACKGROUND_CAP_HOOK) {
      this.write({ type: "control_response", response: { subtype: "success", request_id: message.request_id,
        response: backgroundCapDecision(message.request.input, this.handlers.lateBackground?.() === true) } });
      return;
    }
    if (message?.type === "control_request" && message.request?.subtype === "hook_callback" && message.request.callback_id === BOT_FILES_GREP_HOOK) {
      this.write({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: botFilesGrepDecision(message.request.input, this.config.cwd) } });
      return;
    }
    if (message?.type === "control_request" && message.request?.subtype === "mcp_message") { void this.appMcp(message); return; }
    this.trackForeground(message);
    for (const request of this.speed.observe(message, Date.now())) this.handlers.onItem({ kind: "request", request });
    for (const item of parseLine(line)) {
      if (item.kind === "unsupportedRequest") {
        // A request the app does not handle gets an error at once, so claude does not wait.
        this.write({ type: "control_response", response: { subtype: "error", request_id: item.requestId, error: "Not supported by Botling." } });
        continue;
      }
      // What the process runs with, not the setting now: a plugin-started worker or a harmless head never has it.
      if (item.kind === "permission" && item.safetyCheck && this.config.bypassPermissions && !this.config.harmless) this.handlers.onItem({ ...item, fullPermission: true });
      else this.handlers.onItem(item);
    }
  }

  /** One MCP request for the app's in-process server (`HeadConfig.appMcp`), answered on the control channel. */
  private async appMcp(message: any) {
    const app = this.config.harmless ? null : this.config.appMcp;
    const rpc = message.request.message ?? {};
    const answer = (mcp: Record<string, unknown>) => this.write({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { mcp_response: { jsonrpc: "2.0", ...mcp } } } });
    if (!app || message.request.server_name !== app.server) {
      this.write({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: "Unknown MCP server." } });
      return;
    }
    if (rpc.id === undefined || rpc.id === null) { answer({ result: {} }); return; } // a notification
    const id = rpc.id;
    switch (rpc.method) {
      case "initialize": answer({ id, result: { protocolVersion: typeof rpc.params?.protocolVersion === "string" ? rpc.params.protocolVersion : "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: app.server, version: "1" } } }); return;
      case "ping": answer({ id, result: {} }); return;
      case "tools/list": answer({ id, result: { tools: app.tools } }); return;
      case "tools/call": {
        const name = String(rpc.params?.name ?? "");
        const args = rpc.params?.arguments && typeof rpc.params.arguments === "object" && !Array.isArray(rpc.params.arguments) ? rpc.params.arguments as Record<string, unknown> : {};
        let text: string, isError = false;
        let preview: HtmlPreviewOutput | undefined;
        try {
          if (!app.tools.some((tool) => tool.name === name) || !this.handlers.onAppTool) throw new Error(`Unknown app tool ${name}.`);
          const result = await this.handlers.onAppTool(name, args);
          text = typeof result === "string" ? result : JSON.stringify(result);
          if (capabilitiesOf("claude").toolResultImages && result instanceof HtmlPreviewOutput) preview = result;
        } catch (error) { text = (error as Error).message; isError = true; }
        const image = preview ? [{ type: "image", mimeType: "image/png", data: preview.png.toString("base64") }] : [];
        answer({ id, result: { content: [{ type: "text", text }, ...image], ...(isError ? { isError: true } : {}) } });
        return;
      }
      default: answer({ id, error: { code: -32601, message: `Unsupported MCP method ${String(rpc.method)}.` } });
    }
  }

  /**
   * Its own Agent/Task and Bash calls (not a subagent's, not one in the background) from the call until its result, or the
   * turn's end. A shell command gets its task (`task_started`) a few seconds in; only from then can claude move it.
   */
  private trackForeground(message: ForegroundFrame | null | undefined) {
    if (message?.type === "result") { this.foregroundAgents.clear(); this.foregroundShells.clear(); return; }
    if (message?.type === "command_lifecycle" && message.state !== "queued") { this.unreadNow.delete(String(message.command_uuid).toLowerCase()); return; }
    if (message?.type === "system" && message.subtype === "task_started" && message.task_type === "local_bash" && message.is_backgrounded === false && message.tool_use_id !== undefined && this.foregroundShells.has(message.tool_use_id)) {
      if (!this.unreadNow.size) { this.foregroundShells.set(message.tool_use_id, true); return; }
      this.foregroundShells.delete(message.tool_use_id);
      this.background(message.tool_use_id);
      return;
    }
    if (!message || message.parent_tool_use_id) return;
    const content = message.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      const call = message.type === "assistant" ? ToolCallBlock.safeParse(block).data : undefined;
      if (call && block.input?.run_in_background !== true) {
        if (NATIVE_AGENT_TOOLS.includes(block.name)) this.foregroundAgents.add(call.id);
        else if (block.name === "Bash") this.foregroundShells.set(call.id, false);
      }
      const answered = message.type === "user" ? ToolAnswerBlock.safeParse(block).data : undefined;
      if (answered) {
        this.foregroundAgents.delete(answered.tool_use_id);
        this.foregroundShells.delete(answered.tool_use_id);
      }
    }
  }

  private write(value: unknown) {
    if (this.closed || !this.process) return;
    this.process.child.stdin.write(`${JSON.stringify(value)}\n`);
  }

  /**
   * A user message. `uuid` lets claude report its progress under that id. Pictures go in as base64
   * blocks so the model sees them (AgentProcess.swift's `write`); one claude does not take (another
   * type, over 4.5 MB, unreadable) is left to the path the text already names.
   *
   * `now`: words for the turn under way (`priority: "now"`): claude reads them in at once instead of after the step at
   * work. Its foreground subagents and shell commands go to the background first, so they keep working (else claude waits
   * for them). A command too new to be moved is moved when it can be, while the words are unread (`trackForeground`).
   */
  send(text: string, uuid: string, images: string[] = [], options: { now?: boolean } = {}) {
    if (this.monitorPolicyFailed) return;
    const blocks: Record<string, unknown>[] = [];
    for (const path of images) {
      const mediaType = imageMediaType(path);
      if (!mediaType) continue;
      let data: Buffer;
      try { data = readFileSync(path); } catch { continue; }
      if (data.length > 4_500_000) continue;
      blocks.push({ type: "image", source: { type: "base64", media_type: mediaType, data: data.toString("base64") } });
    }
    this.speed.boundary(null, Date.now());
    const content = blocks.length ? [{ type: "text", text }, ...blocks] : text;
    const message = { type: "user", message: { role: "user", content }, uuid: uuid.toLowerCase(), ...(options.now ? { priority: "now" } : {}) };
    const outgoing: unknown[] = [];
    if (options.now) {
      for (const toolUseId of this.foregroundAgents) outgoing.push(backgroundRequest(toolUseId));
      this.foregroundAgents.clear();
      for (const [toolUseId, movable] of this.foregroundShells) {
        if (!movable) continue;
        outgoing.push(backgroundRequest(toolUseId));
        this.foregroundShells.delete(toolUseId);
      }
      this.unreadNow.add(uuid.toLowerCase());
    }
    outgoing.push(message);
    for (const value of outgoing) if (this.monitorInit) this.queuedMessages.push(value); else this.write(value);
  }

  /**
   * Moves a running foreground tool call (a shell command, a subagent) to the background: it goes on, and claude reads
   * the words waiting for it. Nothing waits for the answer: claude refuses in a command's first seconds, or once it ended.
   */
  background(toolUseId: string) {
    if (this.monitorPolicyFailed) return;
    const request = backgroundRequest(toolUseId);
    if (this.monitorInit) this.queuedMessages.push(request); else this.write(request);
  }

  /** Answers a permission request: run it (with its input unchanged), or not (`message` says why to claude). */
  answer(requestId: string, allow: boolean, input: Record<string, unknown>, message?: string) {
    const decision = allow ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: message ?? "The user did not allow this." };
    this.write({ type: "control_response", response: { subtype: "success", request_id: requestId, response: decision } });
  }

  /** Lets these permission rules through from now on in the running session (`apply_flag_settings`, 1.x's `allow(rules:)`). */
  allow(rules: string[]) {
    this.write({ type: "control_request", request_id: `allow-${randomUUID()}`, request: { subtype: "apply_flag_settings", settings: { permissions: engineLayerOn(this.config) ? layerPermissions(this.config, rules) : { allow: rules }, ...(!this.config.harmless ? claudeAutoRiskSettings(this.config.autoMode, this.config.bypassPermissions) : {}) } } });
  }

  /** A control request whose answer the app waits for: true when claude answers success (false: error, no answer in time, or it exited). */
  private control(request: Record<string, unknown>, prefix: string, timeoutMs: number): Promise<boolean> {
    if (this.closed || !this.process || this.monitorPolicyFailed) return Promise.resolve(false);
    const requestId = `${prefix}-${randomUUID()}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.controls.delete(requestId); resolve(false); }, timeoutMs);
      timer.unref?.();
      this.controls.set(requestId, { resolve, timer });
      const message = { type: "control_request", request_id: requestId, request };
      // Before the monitor hook is registered nothing else goes in: it waits with the queued messages.
      if (this.monitorInit) this.queuedMessages.push(message); else this.write(message);
    });
  }

  private settleControls() {
    for (const { resolve, timer } of this.controls.values()) { clearTimeout(timer); resolve(false); }
    this.controls.clear();
  }

  /**
   * Its model (and effort, where that is on) from the next turn on, in this same process: `set_model`
   * (null: claude's default), `apply_flag_settings` `{effortLevel}`. False: not applied (refused, failed, no
   * answer in time, or the change is one it does not take in place); the bot restarts it instead.
   */
  async applySettings(target: HotSettings, timeoutMs = 5_000): Promise<boolean> {
    if (!this.canApplySettings(target)) return false;
    const change = settingsChange(target, this.config);
    if ("model" in change) {
      if (!await this.control(change.model ? { subtype: "set_model", model: change.model } : { subtype: "set_model" }, "set-model", timeoutMs)) return false;
      this.config.model = change.model;
    }
    if ("effort" in change) {
      if (!await this.control({ subtype: "apply_flag_settings", settings: { effortLevel: change.effort } }, "set-effort", timeoutMs)) return false;
      this.config.effort = change.effort;
    }
    return !this.closed;
  }

  /** Whether `applySettings` would try `target` (its model always; its effort only where that is on). */
  canApplySettings(target: HotSettings): boolean {
    return !this.closed && !!this.process && !this.monitorPolicyFailed && !("effort" in settingsChange(target, this.config) && !claudeHotEffortEnabled());
  }

  /** Stops the turn under way; claude ends it with an error result and the session goes on. */
  interrupt(): string {
    this.queuedMessages = [];
    this.unreadNow.clear();
    const requestId = `interrupt-${randomUUID()}`;
    this.write({ type: "control_request", request_id: requestId, request: { subtype: "interrupt" } });
    return requestId;
  }

  /** Closes stdin: claude finishes what it is doing, then exits (going to sleep). */
  finish() {
    if (this.monitorInitTimer) clearTimeout(this.monitorInitTimer);
    this.queuedMessages = [];
    this.expected = true;
    if (this.closed || !this.process) return;
    this.closed = true;
    this.process.child.stdin.end();
  }

  /** Ends the process and its whole tree now. */
  /** Whether its process tree is gone, checked now (no process: nothing to wait for; unknown: undefined). */
  gone(): boolean | undefined { return this.process ? this.process.gone?.() : true; }

  async terminate(graceMs = 1_500): Promise<TerminateResult> {
    if (this.monitorInitTimer) clearTimeout(this.monitorInitTimer);
    this.queuedMessages = [];
    this.expected = true;
    this.closed = true;
    if (!this.process) return { killed: [], forced: false };
    return this.process.terminate({ graceMs });
  }
}
