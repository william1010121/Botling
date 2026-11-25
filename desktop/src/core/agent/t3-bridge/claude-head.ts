// Claude's kit SDK transport, with Botling's existing native turn and approval bookkeeping.
import { randomUUID } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { resolveExecutable } from "../../process/executable";
import { processTreeAdapter, type ManagedProcess, type TerminateResult } from "../../process/tree";
import { ClaudeRequestTracker } from "../../token-speed";
import { maySpecWrite } from "../../spec-guard";
import { ruleMatches } from "../../permission-rules";
import {
  POLICY_INIT_TIMEOUT_MS, claudeLaunchSettings, claudePermissionMode, claudePermissionSettings, claudePreToolUseHooks,
  claudeToolPolicy, claudeUserContent, engineLayerOn, trackClaudeForegroundAgents,
  type HeadConfig, type HeadHandlers,
} from "../head";
import { claudeHotEffortEnabled, settingsChange, type HotSettings } from "../hot-settings";
import { safeExternalMcpForLaunch } from "../external-mcp";
import { cleanSingleLine, isPlainObject, type RegisteredMcpSession, type RegisterSessionSpec, type ToolApprovalRequest, type UnifiedMcpAggregator } from "../mcp-aggregator";
import { CLI_LINE_TOO_LONG, MAX_CLI_LINE_CHARS, claudeEnvironment } from "../runner";
import { commandEnded, parseClaudeMessage, permissionSummary, type StreamItem } from "../stream";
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
  private setupComplete = false;
  private resumeConfirmed = false;
  private missingResume: "result" | "stderr" | undefined;
  private process?: ManagedProcess;
  private query?: ClaudeSdkQuery;
  private readonly mcpViews = new Map<string, RegisteredMcpSession>();
  private interruptWork = Promise.resolve();
  private ready?: Promise<void>;
  private readonly stoppedSignal = new AbortController();
  private outgoing = Promise.resolve();
  private generation = 0;
  private readonly sentCommands = new Set<string>();
  private activeCommand?: { id: string; abort: AbortController };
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
    if (!this.config.harmless) await this.registerMcpViews();
    if (this.stopped || this.finishing) return;

    const query = this.query = this.openQuery(t3);
    // The SDK owns the control channel. Keep user messages out until the CLI
    // acknowledges the registered hooks and the loopback MCP endpoints.
    void this.consume(query).catch(() => {});
    await within(query.initializationResult(), POLICY_INIT_TIMEOUT_MS);
    if (this.stopped || this.finishing) return;
    await this.bindMcpViews(query);
    if (!this.stopped && !this.finishing) this.setupComplete = true;
  }

  private async registerMcpViews() {
    const aggregator = await this.services.ensureMcpAggregator();
    if (this.stopped || this.finishing) return;
    const config = this.config;
    const layered = engineLayerOn(config);
    const pluginMcp = layered ? config.pluginMcp : null;
    const app = config.appMcp;
    const common: Pick<RegisterSessionSpec, "scope" | "cwd" | "specLocked"> = {
      scope: config.lean ? "lean" : this.worker ? "worker" : "head",
      cwd: config.cwd,
      specLocked: () => !!config.specGuard && !maySpecWrite(config.model, config.specGuard.writers),
    };
    const register = async (name: string, spec: RegisterSessionSpec) => {
      const session = await aggregator.registerSession(spec);
      if (this.stopped || this.finishing) await session.revoke();
      else this.mcpViews.set(name, session);
    };
    const appServer = app?.server ?? "botling";
    await register(appServer, {
      ...common,
      builtInTools: app?.tools ?? [],
      checkApproval: request => this.approveMcpTool(appServer, request),
      onBuiltInToolCall: async (name, args, ctx) => {
        if (this.stopped || ctx.signal.aborted || !this.handlers.onAppTool) throw new Error("Claude app tool is unavailable.");
        return this.handlers.onAppTool(name, args);
      },
    });
    const upstreams = buildAgyExternalServerSpecs({
      cwd: config.cwd, pluginMcp,
      externalMcp: layered ? safeExternalMcpForLaunch(config.externalMcp, pluginMcp, appServer) : null,
    });
    for (const upstream of upstreams) {
      if (this.stopped || this.finishing) return;
      await register(upstream.name, {
        ...common,
        // Only the launch lists already filtered by Claude's plugin and per-bot trust policies reach this loop.
        externalServers: [{ ...upstream, allowInWorker: this.worker }],
        nativeToolNames: true,
        requireApprovalFor: (_tool, source) => source !== "builtin",
        checkApproval: request => this.approveMcpTool(upstream.name, request),
      });
    }
  }

  private async approveMcpTool(server: string, request: ToolApprovalRequest): Promise<"allow" | "deny"> {
    if (this.stopped) return "deny";
    const tool = `mcp__${server}__${request.toolName}`;
    const args = { ...request.args };
    const call = { tool, input: args };
    const matches = (entry: string) => ruleMatches(entry, call, this.config.cwd);
    const settings = claudeLaunchSettings(this.config).permissions;
    const rules = isPlainObject(settings) ? settings : {};
    const entriesFor = (kind: "allow" | "ask" | "deny"): unknown[] => {
      const entries = Object.hasOwn(rules, kind) ? rules[kind] : undefined;
      return Array.isArray(entries) ? entries : [];
    };
    const { allowed, disallowed } = claudeToolPolicy(this.config);
    if (disallowed.some(matches) || entriesFor("deny").some(entry => typeof entry === "string" && matches(entry))) return "deny";
    if (request.source === "builtin" || request.hasSingleUseGrant) return "allow";
    if (!entriesFor("ask").includes(tool) && (this.config.bypassPermissions || allowed.includes(tool) || entriesFor("allow").includes(tool))) return "allow";
    const decision = await this.ask(`claude-mcp-${randomUUID()}`, tool, args, { noAlways: true });
    return decision.allow && !this.stopped ? "allow" : "deny";
  }

  private async bindMcpViews(query: ClaudeSdkQuery) {
    if (!this.mcpViews.size) return;
    // Send new credentials on the control channel. argv and inherited env never carry them.
    const servers = Object.fromEntries([...this.mcpViews].map(([name, session]) => [name, {
      type: "http" as const, url: session.url, headers: { Authorization: `Bearer ${session.token}` },
    }]));
    const result = await within(query.setMcpServers(servers), POLICY_INIT_TIMEOUT_MS);
    if (Object.keys(result.errors).length) throw new Error("Claude MCP setup failed.");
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
          this.watchResumeDiagnostic(process.child.stderr);
          process.child.stdout = process.child.stdout.pipe(this.limitOutput());
          process.child.stdin.on("error", () => {});
          if (process.pid > 0) this.handlers.onProcessStarted?.(process.pid);
          return process.child;
        },
      },
    }));
  }

  /** Cap the byte stream before handing it to the SDK's NDJSON parser. */
  private limitOutput() {
    let pending = 0;
    return new Transform({
      transform: (chunk: Buffer, _encoding, done) => {
        let start = 0;
        while (start < chunk.length) {
          const newline = chunk.indexOf(0x0a, start);
          const end = newline < 0 ? chunk.length : newline;
          pending += end - start;
          if (pending > MAX_CLI_LINE_CHARS) {
            void this.close(CLI_LINE_TOO_LONG, 0).catch(() => {});
            return done();
          }
          if (newline < 0) break;
          pending = 0;
          start = newline + 1;
        }
        done(null, chunk);
      },
    });
  }

  private async consume(query: ClaudeSdkQuery) {
    try {
      for await (const message of query) {
        if (this.stopped) break;
        if (this.isMissingResumeResult(message)) {
          this.missingResume = "result";
          await this.fail();
          break;
        }
        this.printed = true;
        trackClaudeForegroundAgents(this.foregroundAgents, message);
        for (const request of this.speed.observe(message, Date.now())) this.handlers.onItem({ kind: "request", request });
        for (const item of parseClaudeMessage(message)) {
          this.trackCommand(item);
          this.handlers.onItem(item);
        }
      }
      if (!this.stopped) await this.close(this.finishing ? "" : "Claude SDK stream closed.");
    } catch {
      if (!this.stopped) await this.fail();
    }
  }

  private missingResumeDiagnostic() {
    return `No conversation found with session ID: ${this.config.sessionId}`;
  }

  private isMissingResumeResult(message: unknown) {
    if (!this.config.resume || this.resumeConfirmed || !isPlainObject(message)) return false;
    return message.type === "result" && message.subtype === "error_during_execution" && message.is_error === true
      && message.num_turns === 0 && message.session_id === this.config.sessionId
      && Array.isArray(message.errors) && message.errors.length === 1 && message.errors[0] === this.missingResumeDiagnostic();
  }

  private watchResumeDiagnostic(stderr: Readable) {
    // Stderr may contain secrets. Keep only a bounded line prefix and retain a match flag.
    if (!this.config.resume) { stderr.resume(); return; }
    const expected = this.missingResumeDiagnostic();
    let pending = "";
    const check = () => {
      if (!this.resumeConfirmed && pending.replace(/\r$/, "") === expected) this.missingResume ??= "stderr";
    };
    stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (this.resumeConfirmed || this.missingResume) return;
      for (const [index, line] of chunk.split("\n").entries()) {
        if (index) { check(); pending = ""; }
        pending = (pending + line).slice(0, expected.length + 2);
      }
    }).once("end", check);
  }

  private endActiveCommand() {
    const command = this.activeCommand;
    this.activeCommand = undefined;
    command?.abort.abort();
  }

  private trackCommand(item: StreamItem) {
    if (item.kind === "init") this.resumeConfirmed = true;
    if (item.kind === "result") this.endActiveCommand();
    if (item.kind !== "command") return;
    // Only a native start for a prompt we sent since the last interrupt opens approval authority.
    if (item.state === "started" && this.sentCommands.delete(item.id)) {
      this.resumeConfirmed = true;
      this.endActiveCommand();
      this.activeCommand = { id: item.id, abort: new AbortController() };
    } else if (commandEnded(item.state)) {
      this.sentCommands.delete(item.id);
      if (this.activeCommand?.id === item.id) this.endActiveCommand();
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
    const command = this.activeCommand;
    if (!command) return { behavior: "deny", message: "No active Claude command." };
    const signal = AbortSignal.any([command.abort.signal, request.signal]);
    const decision = await this.ask(request.requestId, tool, input, {
      ...(request.defaultToNo || request.suppressAlwaysAllowRule ? { noAlways: true } : {}),
      ...(request.defaultToNo && request.decisionReason ? { safetyCheck: cleanSingleLine(request.decisionReason, 1_000) } : {}),
    }, request.description, signal);
    // answer() can settle the card just before the command is invalidated in the same tick.
    return decision.allow && command === this.activeCommand && !signal.aborted && !this.stopped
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
      await this.interruptWork;
      if (!this.query || !current()) return;
      if (options.now && this.foregroundAgents.size) {
        const query = this.query;
        const moves = [...this.foregroundAgents].map(id => within(query.backgroundTasks(id), 2_000));
        this.foregroundAgents.clear();
        await Promise.allSettled(moves);
      }
      if (!current()) return;
      this.speed.boundary(null, Date.now());
      this.sentCommands.add(message.uuid);
      this.input.push(message);
    }).catch(() => this.fail());
  }

  answer(requestId: string, allow: boolean, _input: Record<string, unknown>, message?: string) {
    this.approvals.get(requestId)?.({ allow, message });
  }

  allow(rules: string[]) {
    void this.control(query => query.applyFlagSettings(claudePermissionSettings(this.config, rules)), 5_000)
      .then(applied => { if (applied) this.config.allowRules = rules; });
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
    const generation = ++this.generation;
    this.sentCommands.clear();
    this.endActiveCommand();
    const rotate = this.setupComplete && !this.stopped && this.mcpViews.size > 0;
    // Requests that reach HTTP after the interrupt must carry new credentials, even
    // when they did not send an explicit epoch header. In-flight calls are aborted too.
    if (rotate) {
      for (const session of this.mcpViews.values()) if (!session.revoked) session.bumpEpoch({ rotateToken: true });
    }
    this.interruptWork = this.interruptWork.then(async () => {
      if (!await this.control(query => query.interrupt(), 5_000)) {
        if (rotate && !this.stopped && !this.finishing) await this.fail();
        return;
      }
      if (rotate && !this.stopped && !this.finishing && generation === this.generation && this.query) {
        await this.bindMcpViews(this.query);
      }
    }).catch(() => this.fail());
    this.cancelApprovals();
    return `interrupt-${randomUUID()}`;
  }

  finish() {
    if (this.stopped || this.finishing) return;
    this.finishing = true;
    if (!this.setupComplete) { void this.close("").catch(() => {}); return; }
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
      this.sentCommands.clear();
      this.endActiveCommand();
      this.cancelApprovals();
      this.stoppedSignal.abort();
      this.input.push(null);
      try { this.query?.close(); } catch { /* still end the owned process tree and revoke MCP */ }
      const process = this.process;
      const [ended] = await Promise.allSettled([
        process?.terminate({ graceMs }),
        Promise.allSettled([...this.mcpViews.values()].map(session => session.revoke())).finally(() => this.services.disposeOwned?.()),
      ]);
      this.running = false;
      this.exitedResolve();
      const resumeMissing = !this.finishing && !this.resumeConfirmed
        && (this.missingResume === "result" || (this.missingResume === "stderr" && (process?.child.exitCode ?? 0) > 0));
      this.handlers.onExit({
        code: process?.child.exitCode ?? null, signal: process?.child.signalCode ?? null,
        stderr: resumeMissing ? "Claude could not find the saved conversation." : stderr, expected: this.finishing, silent: !this.printed,
        ...(resumeMissing ? { resumeMissing: true as const } : !this.setupComplete && !this.finishing ? { setupFailed: true as const } : {}),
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
