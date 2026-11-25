// Claude's kit SDK transport, with Botling's existing native turn and approval bookkeeping.
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { resolveExecutable } from "../../process/executable";
import { processTreeAdapter, type ManagedProcess, type TerminateResult } from "../../process/tree";
import { ClaudeRequestTracker } from "../../token-speed";
import { maySpecWrite } from "../../spec-guard";
import {
  POLICY_INIT_TIMEOUT_MS, claudeLaunchSettings, claudePermissionMode, claudePermissionSettings, claudePreToolUseHooks,
  claudeToolPolicy, claudeUserContent, engineLayerOn, trackClaudeForegroundAgents,
  type HeadConfig, type HeadHandlers,
} from "../head";
import { claudeHotEffortEnabled, settingsChange, type HotSettings } from "../hot-settings";
import { safeExternalMcpForLaunch } from "../external-mcp";
import { cleanSingleLine, type RegisteredMcpSession, type UnifiedMcpAggregator } from "../mcp-aggregator";
import { claudeEnvironment } from "../runner";
import { parseClaudeMessage, permissionSummary, type StreamItem } from "../stream";
import { buildAgyExternalServerSpecs } from "./agy-mcp-wiring";
import { loadT3Providers, type T3ProvidersModule } from "./loader";
import type { ClaudeSdkPermissionContext, ClaudeSdkQuery, ClaudeSdkUserMessage } from "../../../../vendor/t3/t3-providers";

interface ClaudeServices {
  ensureMcpAggregator(): Promise<UnifiedMcpAggregator>;
  disposeOwned?(): Promise<void>;
}

interface PermissionDecision {
  allow: boolean;
  message?: string;
}

function within<T>(pending: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Claude control request timed out.")), ms);
    timer.unref();
    void pending.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export class T3ClaudeHead {
  running = false;
  private finishing = false;
  private stopped = false;
  private printed = false;
  private process?: ManagedProcess;
  private query?: ClaudeSdkQuery;
  private mcp?: RegisteredMcpSession;
  private ready?: Promise<void>;
  private readonly stoppedSignal = new AbortController();
  private outgoing = Promise.resolve();
  private generation = 0;
  private approvals = new Map<string, (value: PermissionDecision) => void>();
  private foregroundAgents = new Set<string>();
  private speed = new ClaudeRequestTracker();
  private input = new Readable({ objectMode: true, read() {} });
  private exitedResolve!: () => void;
  readonly exited = new Promise<void>(resolve => { this.exitedResolve = resolve; });

  constructor(
    readonly config: HeadConfig,
    private handlers: HeadHandlers,
    private services: ClaudeServices,
    private worker = false,
  ) {}

  get pid() { return this.process?.pid ?? -1; }
  gone(): boolean | undefined { return this.process ? this.process.gone?.() : !this.running; }

  start() {
    if (this.ready || this.stopped) return;
    this.running = true;
    this.ready = this.open().catch(() => this.fail());
  }

  private async open() {
    const t3 = await loadT3Providers();
    if (this.stopped || this.finishing) return;
    if (!this.config.harmless) {
      const aggregator = await this.services.ensureMcpAggregator();
      if (this.stopped || this.finishing) return;
      const app = this.config.appMcp;
      const layered = engineLayerOn(this.config);
      const pluginMcp = layered ? this.config.pluginMcp : null;
      const mcp = await aggregator.registerSession({
        scope: this.config.lean ? "lean" : this.worker ? "worker" : "head",
        cwd: this.config.cwd,
        specLocked: () => !!this.config.specGuard && !maySpecWrite(this.config.model, this.config.specGuard.writers),
        builtInTools: app?.tools ?? [],
        onBuiltInToolCall: async (name, args, ctx) => {
          if (this.stopped || ctx.signal.aborted || !this.handlers.onAppTool) throw new Error("Claude app tool is unavailable.");
          return this.handlers.onAppTool(name, args);
        },
        externalServers: buildAgyExternalServerSpecs({
          cwd: this.config.cwd, pluginMcp,
          externalMcp: layered ? safeExternalMcpForLaunch(this.config.externalMcp, pluginMcp, app?.server) : null,
        }),
        requireApprovalFor: (_name, source) => source !== "builtin",
        checkApproval: async (request) => {
          if (this.stopped) return "deny";
          if (request.source === "builtin" || request.hasSingleUseGrant || this.config.bypassPermissions) return "allow";
          const tool = `mcp__${app?.server ?? "botling"}__${request.toolName}`;
          const decision = await this.ask(`claude-mcp-${randomUUID()}`, tool, { ...request.args }, { noAlways: true });
          return decision.allow && !this.stopped ? "allow" : "deny";
        },
      });
      if (this.stopped || this.finishing) { await mcp.revoke(); return; }
      this.mcp = mcp;
    }

    const query = this.query = this.openQuery(t3);
    // The SDK owns the control channel. Keep user messages out until the CLI
    // acknowledges the registered hooks and the loopback MCP endpoint.
    void this.consume(query).catch(() => {});
    await within(query.initializationResult(), POLICY_INIT_TIMEOUT_MS);
    if (this.stopped || this.finishing) return;
    if (this.mcp) {
      const name = this.config.appMcp?.server ?? "botling";
      // SDK launch arguments are visible in ps. Supply the token over stdin.
      const result = await within(query.setMcpServers({
        [name]: { type: "http", url: this.mcp.url, headers: { Authorization: `Bearer ${this.mcp.token}` } },
      }), POLICY_INIT_TIMEOUT_MS);
      if (Object.keys(result.errors).length) throw new Error("Claude MCP setup failed.");
    }
  }

  private openQuery(t3: T3ProvidersModule) {
    const config = this.config;
    const env = claudeEnvironment(config.env);
    const { allowed, disallowed } = claudeToolPolicy(config);
    const native = t3.makeClaudeQueryOptions({
      nativeThreadId: config.sessionId,
      resume: config.resume,
      cwd: config.cwd,
      modelSelection: { instanceId: t3.CLAUDE_DEFAULT_INSTANCE_ID, model: config.model || "default" },
      disableDefaultInstructions: true,
      sessionSystemPromptAppend: config.harmless ? undefined : config.systemPrompt,
      extraHooks: claudePreToolUseHooks(config).map(hook => ({
        ...hook,
        async evaluate(input: unknown) {
          try { return hook.evaluate(input); }
          catch {
            return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Botling could not check its tool policy." } };
          }
        },
      })),
    });
    const mode = claudePermissionMode(config);
    const layered = engineLayerOn(config);
    const settings = claudeLaunchSettings(config);
    return t3.withoutClaudeCanUseToolShadowedWarning(() => t3.openClaudeSdkQuery({
      prompt: this.input as AsyncIterable<ClaudeSdkUserMessage>,
      options: {
        cwd: config.cwd, env, pathToClaudeCodeExecutable: resolveExecutable(config.command, env),
        ...(config.resume ? { resume: config.sessionId } : { sessionId: config.sessionId }),
        ...(config.resume && config.forkSession ? { forkSession: true } : {}),
        permissionMode: mode,
        ...(mode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
        ...(config.askPermission !== false ? { canUseTool: this.canUseTool.bind(this) } : {}),
        allowedTools: allowed, disallowedTools: disallowed,
        tools: config.harmless ? config.harmlessTools ?? [] : config.tools,
        includePartialMessages: true,
        persistSession: !config.harmless && config.persistSession !== false,
        ...(config.model ? { model: config.model } : {}),
        ...(config.effort ? { effort: config.effort } : {}),
        ...(Object.keys(settings).length ? { settings } : {}),
        hooks: native.hooks, systemPrompt: native.systemPrompt,
        settingSources: config.harmless ? [] : config.lean ? ["project"] : layered ? ["project", "local"] : ["user", "project", "local"],
        plugins: config.harmless || config.lean ? [] : (config.pluginDirs ?? []).map(path => ({ type: "local", path })),
        additionalDirectories: config.harmless ? [] : config.addDirs,
        strictMcpConfig: true,
        extraArgs: config.harmless ? { "safe-mode": null } : config.lean ? { "disable-slash-commands": null } : {},
        spawnClaudeCodeProcess: (options: { command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) => {
          if (this.stopped || this.finishing) throw new Error("Claude session closed during startup.");
          const { command, args, cwd, env, signal } = options;
          const process = this.process = processTreeAdapter().spawn(command, [...(config.prefixArgs ?? []), ...args], { cwd, env });
          const stopTree = () => { void process.terminate({ graceMs: 0 }).catch(() => {}); };
          if (signal.aborted) stopTree();
          else signal.addEventListener("abort", stopTree, { once: true });
          process.child.once("close", () => signal.removeEventListener("abort", stopTree));
          // Drain stderr without surfacing SDK or transport data (it may contain credentials).
          process.child.stderr.resume();
          process.child.stdin.on("error", () => {});
          if (process.pid > 0) this.handlers.onProcessStarted?.(process.pid);
          return process.child;
        },
      },
    }));
  }

  private async consume(query: ClaudeSdkQuery) {
    try {
      for await (const message of query) {
        if (this.stopped) break;
        this.printed = true;
        trackClaudeForegroundAgents(this.foregroundAgents, message);
        for (const request of this.speed.observe(message, Date.now())) this.handlers.onItem({ kind: "request", request });
        for (const item of parseClaudeMessage(message)) this.handlers.onItem(item);
      }
      if (!this.stopped) await this.close(this.finishing ? "" : "Claude SDK stream closed.");
    } catch {
      if (!this.stopped) await this.fail();
    }
  }

  private ask(requestId: string, tool: string, input: Record<string, unknown>,
    extra: Pick<Extract<StreamItem, { kind: "permission" }>, "noAlways" | "safetyCheck">, description?: string,
    signal = this.stoppedSignal.signal): Promise<PermissionDecision> {
    if (this.stopped || signal.aborted || this.approvals.has(requestId)) return Promise.resolve({ allow: false });
    return new Promise(resolve => {
      const settle = (value: PermissionDecision) => {
        this.approvals.delete(requestId);
        signal.removeEventListener("abort", cancel);
        resolve(value);
      };
      const cancel = () => {
        settle({ allow: false });
        this.handlers.onItem({ kind: "permissionCancelled", requestId });
      };
      this.approvals.set(requestId, settle);
      signal.addEventListener("abort", cancel, { once: true });
      this.handlers.onItem({ kind: "permission", requestId, tool, input, summary: permissionSummary(tool, input, description), ...extra });
    });
  }

  private async canUseTool(tool: string, input: Record<string, unknown>, request: ClaudeSdkPermissionContext) {
    // answer() can settle the card before an interrupt invalidates it in the same tick.
    const generation = this.generation;
    const decision = await this.ask(request.requestId, tool, input, {
      ...(request.defaultToNo || request.suppressAlwaysAllowRule ? { noAlways: true } : {}),
      ...(request.defaultToNo && request.decisionReason ? { safetyCheck: cleanSingleLine(request.decisionReason, 1_000) } : {}),
    }, request.description, request.signal);
    return decision.allow && generation === this.generation && !request.signal.aborted && !this.stopped
      ? { behavior: "allow", updatedInput: input }
      : { behavior: "deny", message: decision.message ?? "The user did not allow this." };
  }

  send(text: string, uuid: string, images: string[] = [], options: { now?: boolean } = {}) {
    const generation = this.generation;
    const message: ClaudeSdkUserMessage = {
      type: "user", message: { role: "user", content: claudeUserContent(text, images) },
      parent_tool_use_id: null, uuid: uuid.toLowerCase(), ...(options.now ? { priority: "now" } : {}),
    };
    const current = () => !this.stopped && !this.finishing && generation === this.generation;
    this.outgoing = this.outgoing.then(async () => {
      await this.ready;
      if (!this.query || !current()) return;
      if (options.now && this.foregroundAgents.size) {
        const query = this.query;
        const moves = [...this.foregroundAgents].map(id => within(query.backgroundTasks(id), 2_000));
        this.foregroundAgents.clear();
        await Promise.allSettled(moves);
      }
      if (!current()) return;
      this.speed.boundary(null, Date.now());
      this.input.push(message);
    }).catch(() => this.fail());
  }

  answer(requestId: string, allow: boolean, _input: Record<string, unknown>, message?: string) {
    this.approvals.get(requestId)?.({ allow, message });
  }

  allow(rules: string[]) {
    void this.control(query => query.applyFlagSettings(claudePermissionSettings(this.config, rules)), 5_000);
  }

  canApplySettings(target: HotSettings) {
    return this.running && !this.stopped && !this.finishing && !("effort" in settingsChange(target, this.config) && !claudeHotEffortEnabled());
  }

  async applySettings(target: HotSettings, timeoutMs = 5_000) {
    if (!this.canApplySettings(target)) return false;
    const change = settingsChange(target, this.config);
    if ("model" in change) {
      if (!await this.control(query => query.setModel(change.model ?? undefined), timeoutMs)) return false;
      this.config.model = change.model;
    }
    if ("effort" in change) {
      if (!await this.control(query => query.applyFlagSettings({ effortLevel: change.effort }), timeoutMs)) return false;
      this.config.effort = change.effort;
    }
    return !this.stopped;
  }

  private async control(run: (query: ClaudeSdkQuery) => Promise<unknown>, timeoutMs: number) {
    try {
      await this.ready;
      if (this.stopped || this.finishing || !this.query) return false;
      await within(run(this.query), timeoutMs);
      return !this.stopped;
    } catch { return false; }
  }

  interrupt() {
    this.generation++;
    if (this.mcp && !this.mcp.revoked) this.mcp.bumpEpoch();
    this.cancelApprovals();
    void this.control(query => query.interrupt(), 5_000);
    return `interrupt-${randomUUID()}`;
  }

  finish() {
    if (this.stopped || this.finishing) return;
    this.finishing = true;
    if (!this.query) { void this.close("").catch(() => {}); return; }
    this.input.push(null);
  }

  private cancelApprovals() {
    for (const [id, settle] of this.approvals) {
      settle({ allow: false });
      this.handlers.onItem({ kind: "permissionCancelled", requestId: id });
    }
  }

  private async fail(): Promise<void> {
    await this.close("Claude t3 startup or transport failed.").catch(() => {});
  }

  private closing?: Promise<TerminateResult>;
  private close(stderr: string, graceMs = 1_500): Promise<TerminateResult> {
    if (this.closing) return this.closing;
    this.stopped = true;
    this.closing = Promise.resolve().then(async () => {
      this.cancelApprovals();
      this.stoppedSignal.abort();
      this.input.push(null);
      try { this.query?.close(); } catch { /* still end the owned process tree and revoke MCP */ }
      const process = this.process;
      const [ended] = await Promise.allSettled([
        process?.terminate({ graceMs }),
        this.mcp?.revoke().finally(() => this.services.disposeOwned?.()) ?? this.services.disposeOwned?.(),
      ]);
      this.running = false;
      this.exitedResolve();
      this.handlers.onExit({
        code: process?.child.exitCode ?? null, signal: process?.child.signalCode ?? null,
        stderr, expected: this.finishing, silent: !this.printed,
      });
      if (ended.status === "rejected") throw ended.reason;
      return ended.value ?? { killed: [], forced: false };
    });
    return this.closing;
  }

  terminate(graceMs?: number) {
    this.finishing = true;
    if (this.closing && !this.running && this.process?.gone?.() === false) {
      return this.process.terminate({ graceMs });
    }
    return this.close("", graceMs);
  }
}
