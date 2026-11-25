// Claude's kit SDK transport, with Botling's existing native turn and approval bookkeeping.
import { randomUUID } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { resolveExecutable } from "../../process/executable";
import { endTree, processTreeAdapter, type ManagedProcess, type TerminateResult } from "../../process/tree";
import { ClaudeRequestTracker } from "../../token-speed";
import { maySpecWrite } from "../../spec-guard";
import { ruleMatches } from "../../permission-rules";
import { isUUID } from "../../store/records";
import {
  POLICY_INIT_TIMEOUT_MS, claudeLaunchSettings, claudePermissionMode, claudePermissionSettings, claudePreToolUseHooks,
  claudeToolPolicy, claudeUserContent, engineLayerOn, trackClaudeForegroundAgents,
  type HeadConfig, type HeadHandlers,
} from "../head";
import { claudeHotEffortEnabled, settingsChange, type HotSettings } from "../hot-settings";
import { safeExternalMcpForLaunch } from "../external-mcp";
import { canonicalJson, cleanSingleLine, isPlainObject, type RegisteredMcpSession, type RegisterSessionSpec, type ToolApprovalRequest, type UnifiedMcpAggregator } from "../mcp-aggregator";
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

interface PendingApproval {
  canonicalInput: string;
  settle(value: PermissionDecision): void;
}

interface ClaudeTransport {
  sessionId: string;
  resume: boolean;
  fork: boolean;
  input: Readable;
  query?: ClaudeSdkQuery;
  process?: ManagedProcess;
  setupComplete: boolean;
  printed: boolean;
  resumeConfirmed: boolean;
  resumeStarted: boolean;
  resumeMismatch?: boolean;
  missingResume?: "result" | "stderr";
  nativeApprovals: Set<string>;
  retired: boolean;
  interruptEnded?: () => void;
  termination?: TransportTermination;
}

interface TransportTermination {
  confirmed: Promise<void>;
  confirm: () => void;
  finished: boolean;
  attempt?: Promise<TerminateResult>;
  probe?: ReturnType<typeof setInterval>;
}

const INTERRUPT_DRAIN_MS = 750;
const TURN_OUTPUT = new Set(["assistant", "user", "stream_event", "result"]);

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
  private transport?: ClaudeTransport;
  private nativeSessionId?: string;
  private sentPrompt = false;
  private readonly mcpViews = new Map<string, RegisteredMcpSession>();
  private interruptWork = Promise.resolve();
  private ready?: Promise<void>;
  private closing?: Promise<void>;
  private readonly stoppedSignal = new AbortController();
  private outgoing = Promise.resolve();
  private generation = 0;
  private readonly sentCommands = new Set<string>();
  private activeCommand?: { id: string; abort: AbortController };
  private approvals = new Map<string, PendingApproval>();
  private foregroundAgents = new Set<string>();
  private speed = new ClaudeRequestTracker();
  private exitedResolve!: () => void;
  readonly exited = new Promise<void>(resolve => { this.exitedResolve = resolve; });

  constructor(
    readonly config: HeadConfig,
    private handlers: HeadHandlers,
    private services: ClaudeServices,
    private worker = false,
  ) {}

  get pid() { return this.transport?.process?.pid ?? -1; }
  gone(): boolean | undefined { return this.transport?.process?.gone?.() ?? !this.running; }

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
    await this.openTransport(t3);
  }

  private current(transport: ClaudeTransport) {
    return transport === this.transport && !transport.retired && !this.stopped;
  }

  private toolAuthority(transport: ClaudeTransport | undefined): transport is ClaudeTransport {
    return !!transport && this.current(transport) && transport.setupComplete && (!transport.resume || transport.resumeConfirmed);
  }

  private async openTransport(t3: T3ProvidersModule) {
    const resume = this.config.resume || this.sentPrompt || !!this.nativeSessionId;
    const transport: ClaudeTransport = {
      sessionId: this.nativeSessionId ?? this.config.sessionId,
      resume, fork: resume && !!this.config.forkSession && !this.nativeSessionId,
      input: new Readable({ objectMode: true, read() {} }),
      setupComplete: false, printed: false, resumeConfirmed: false, resumeStarted: false,
      nativeApprovals: new Set(), retired: false,
    };
    this.transport = transport;
    try {
      const query = transport.query = this.openQuery(t3, transport);
      // Keep prompts out until this CLI acknowledges its hooks and MCP registrations.
      void this.consume(transport, query);
      await within(query.initializationResult(), POLICY_INIT_TIMEOUT_MS);
      if (!this.current(transport)) return;
      await this.bindMcpViews(query);
      if (this.current(transport)) transport.setupComplete = true;
    } catch {
      if (this.current(transport)) await this.fail();
    }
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
        if (!this.toolAuthority(this.transport) || ctx.signal.aborted || !this.handlers.onAppTool) throw new Error("Claude app tool is unavailable.");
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
    const transport = this.transport;
    if (!this.toolAuthority(transport)) return "deny";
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
    const decision = await this.ask(tool, structuredClone(args), { noAlways: true });
    return decision.allow && this.toolAuthority(transport) ? "allow" : "deny";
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

  private openQuery(t3: T3ProvidersModule, transport: ClaudeTransport) {
    const config = this.config;
    const env = claudeEnvironment(config.env);
    const { allowed, disallowed } = claudeToolPolicy(config);
    const native = t3.makeClaudeQueryOptions({
      nativeThreadId: transport.sessionId,
      resume: transport.resume,
      cwd: config.cwd,
      modelSelection: { instanceId: t3.CLAUDE_DEFAULT_INSTANCE_ID, model: config.model || "default" },
      disableDefaultInstructions: true,
      sessionSystemPromptAppend: config.harmless ? undefined : config.systemPrompt,
      extraHooks: claudePreToolUseHooks(config).map(hook => ({
        ...hook,
        evaluate: async (input: unknown) => {
          try {
            if (!this.current(transport)) throw new Error("Claude query retired.");
            return hook.evaluate(input);
          }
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
      prompt: transport.input as AsyncIterable<ClaudeSdkUserMessage>,
      options: {
        cwd: config.cwd, env, pathToClaudeCodeExecutable: resolveExecutable(config.command, env),
        ...(transport.resume ? { resume: transport.sessionId } : { sessionId: transport.sessionId }),
        ...(transport.fork ? { forkSession: true } : {}),
        permissionMode: mode,
        ...(mode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
        ...(config.askPermission !== false ? {
          canUseTool: (tool: string, input: Record<string, unknown>, request: ClaudeSdkPermissionContext) =>
            this.canUseTool(transport, tool, input, request),
        } : {}),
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
          if (!this.current(transport) || this.finishing) throw new Error("Claude session closed during startup.");
          const { command, args, cwd, env, signal } = options;
          const process = transport.process = processTreeAdapter().spawn(command, [...(config.prefixArgs ?? []), ...args], { cwd, env });
          const stopTree = () => {
            if (!transport.termination) this.endTransport(transport, 0, false);
          };
          if (signal.aborted) stopTree();
          else signal.addEventListener("abort", stopTree, { once: true });
          process.child.once("close", () => signal.removeEventListener("abort", stopTree));
          this.watchResumeDiagnostic(transport, process.child.stderr);
          process.child.stdout = process.child.stdout.pipe(this.limitOutput(transport));
          process.child.stdin.on("error", () => {});
          if (process.pid > 0) this.handlers.onProcessStarted?.(process.pid);
          return process.child;
        },
      },
    }));
  }

  /** Cap the byte stream before handing it to the SDK's NDJSON parser. */
  private limitOutput(transport: ClaudeTransport) {
    let pending = 0;
    return new Transform({
      transform: (chunk: Buffer, _encoding, done) => {
        let start = 0;
        while (start < chunk.length) {
          const newline = chunk.indexOf(0x0a, start);
          const end = newline < 0 ? chunk.length : newline;
          pending += end - start;
          if (pending > MAX_CLI_LINE_CHARS) {
            if (this.current(transport)) void this.close(CLI_LINE_TOO_LONG, 0).catch(() => {});
            else transport.interruptEnded?.();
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

  private async consume(transport: ClaudeTransport, query: ClaudeSdkQuery) {
    try {
      for await (const message of query) {
        if (!this.current(transport)) {
          if (this.stopped) break;
          if (isPlainObject(message) && message.type === "result") transport.interruptEnded?.();
          continue;
        }
        if (this.isMissingResumeResult(transport, message)) {
          transport.missingResume = "result";
          await this.fail();
          break;
        }
        const resumeId = transport.resume && (!transport.fork || transport.resumeConfirmed)
          ? this.nativeSessionId ?? transport.sessionId : undefined;
        if (transport.resume && !this.matchesResume(transport, message, resumeId)) {
          transport.resumeMismatch = true;
          await this.close("Claude did not verify the resumed conversation.");
          break;
        }
        transport.printed = true;
        trackClaudeForegroundAgents(this.foregroundAgents, message);
        for (const request of this.speed.observe(message, Date.now())) this.handlers.onItem({ kind: "request", request });
        for (const item of parseClaudeMessage(message)) {
          if (!this.current(transport)) break;
          // The CLI may normalize UUID casing. Keep the ID that Botling stored for this resume.
          if (item.kind === "init" && resumeId) item.sessionId = resumeId;
          this.trackCommand(transport, item);
          this.handlers.onItem(item);
        }
      }
      if (this.current(transport)) await this.close(this.finishing ? "" : "Claude SDK stream closed.");
    } catch {
      if (this.current(transport)) await this.fail();
    } finally {
      transport.interruptEnded?.();
    }
  }

  private matchesResume(transport: ClaudeTransport, message: unknown, expectedId: string | undefined) {
    if (!isPlainObject(message)) return true;
    if (message.type === "system" && message.subtype === "init") {
      return isUUID(message.session_id) && (expectedId === undefined || message.session_id.toLowerCase() === expectedId.toLowerCase());
    }
    // Setup diagnostics and queue notifications may precede init. Turn output needs a confirmed resume.
    return transport.resumeConfirmed || typeof message.type !== "string" || !TURN_OUTPUT.has(message.type);
  }

  private missingResumeDiagnostic(transport: ClaudeTransport) {
    return `No conversation found with session ID: ${transport.sessionId}`;
  }

  private isMissingResumeResult(transport: ClaudeTransport, message: unknown) {
    if (!transport.resume || transport.resumeConfirmed || transport.resumeStarted || !isPlainObject(message)) return false;
    return message.type === "result" && message.subtype === "error_during_execution" && message.is_error === true
      && message.num_turns === 0 && message.session_id === transport.sessionId
      && Array.isArray(message.errors) && message.errors.length === 1 && message.errors[0] === this.missingResumeDiagnostic(transport);
  }

  private watchResumeDiagnostic(transport: ClaudeTransport, stderr: Readable) {
    // Stderr may contain secrets. Keep only a bounded line prefix and retain a match flag.
    if (!transport.resume) { stderr.resume(); return; }
    const expected = this.missingResumeDiagnostic(transport);
    let pending = "";
    const check = () => {
      if (!transport.resumeConfirmed && pending.replace(/\r$/, "") === expected) transport.missingResume ??= "stderr";
    };
    stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (transport.resumeConfirmed || transport.missingResume) return;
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

  private trackCommand(transport: ClaudeTransport, item: StreamItem) {
    if (item.kind === "init") {
      transport.resumeConfirmed = true;
      if (isUUID(item.sessionId)) this.nativeSessionId = item.sessionId;
    }
    if (item.kind === "result") {
      this.endActiveCommand();
      for (const session of this.mcpViews.values()) if (!session.revoked) session.bumpEpoch();
      this.cancelApprovals();
    }
    if (item.kind !== "command") return;
    // Only a native start for a prompt we sent since the last interrupt opens approval authority.
    if (item.state === "started" && this.sentCommands.delete(item.id)) {
      transport.resumeStarted = true;
      this.endActiveCommand();
      this.activeCommand = { id: item.id, abort: new AbortController() };
    } else if (commandEnded(item.state)) {
      this.sentCommands.delete(item.id);
      if (this.activeCommand?.id === item.id) this.endActiveCommand();
    }
  }

  private ask(tool: string, input: Record<string, unknown>,
    extra: Pick<Extract<StreamItem, { kind: "permission" }>, "noAlways" | "safetyCheck">, description?: string,
    signal = this.stoppedSignal.signal): Promise<PermissionDecision> {
    if (this.stopped || signal.aborted) return Promise.resolve({ allow: false });
    // The SDK may reuse its control request IDs. Each card gets its own one-time ID and input snapshot.
    const requestId = `claude-${randomUUID()}`;
    const canonicalInput = canonicalJson(input);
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
      this.approvals.set(requestId, { canonicalInput, settle });
      signal.addEventListener("abort", cancel, { once: true });
      this.handlers.onItem({ kind: "permission", requestId, tool, input, summary: permissionSummary(tool, input, description), ...extra });
    });
  }

  private async canUseTool(transport: ClaudeTransport, tool: string, input: Record<string, unknown>, request: ClaudeSdkPermissionContext) {
    const command = this.activeCommand;
    if (!command || !this.toolAuthority(transport) || transport.nativeApprovals.has(request.requestId)) {
      return { behavior: "deny", message: "No active Claude command for this approval." };
    }
    const signal = AbortSignal.any([command.abort.signal, request.signal]);
    transport.nativeApprovals.add(request.requestId);
    try {
      const approvedInput = structuredClone(input);
      const decision = await this.ask(tool, structuredClone(approvedInput), {
        ...(request.defaultToNo || request.suppressAlwaysAllowRule ? { noAlways: true } : {}),
        ...(request.defaultToNo && request.decisionReason ? { safetyCheck: cleanSingleLine(request.decisionReason, 1_000) } : {}),
      }, request.description, signal);
      // answer() can settle the card just before the command is invalidated in the same tick.
      return decision.allow && command === this.activeCommand && !signal.aborted && this.toolAuthority(transport)
        ? { behavior: "allow", updatedInput: approvedInput }
        : { behavior: "deny", message: decision.message ?? "The user did not allow this." };
    } finally {
      transport.nativeApprovals.delete(request.requestId);
    }
  }

  send(text: string, uuid: string, images: string[] = [], options: { now?: boolean } = {}) {
    const generation = this.generation;
    const message: ClaudeSdkUserMessage = {
      type: "user", message: { role: "user", content: claudeUserContent(text, images) },
      parent_tool_use_id: null, uuid: uuid.toLowerCase(), ...(options.now ? { priority: "now" } : {}),
    };
    const deliverable = () => {
      if (this.stopped || this.finishing) return false;
      if (generation === this.generation) return true;
      this.handlers.onItem({ kind: "command", id: message.uuid, state: "cancelled" });
      return false;
    };
    this.outgoing = this.outgoing.then(async () => {
      await this.ready;
      await this.interruptWork;
      if (!deliverable()) return;
      if (!this.transport) {
        if (this.sentPrompt && (this.config.harmless || this.config.persistSession === false)) {
          await this.close("Claude could not resume a conversation without session persistence.");
          return;
        }
        const t3 = await loadT3Providers();
        if (!deliverable()) return;
        await this.openTransport(t3);
      }
      if (!deliverable()) return;
      const transport = this.transport;
      if (!transport?.query || !transport.setupComplete || !this.current(transport)) return;
      if (options.now && this.foregroundAgents.size) {
        const query = transport.query;
        const moves = [...this.foregroundAgents].map(id => within(query.backgroundTasks(id), 2_000));
        this.foregroundAgents.clear();
        await Promise.allSettled(moves);
      }
      if (!deliverable() || !this.current(transport)) return;
      this.speed.boundary(null, Date.now());
      this.sentCommands.add(message.uuid);
      this.sentPrompt = true;
      transport.input.push(message);
    }).catch(() => this.fail());
  }

  answer(requestId: string, allow: boolean, input: Record<string, unknown>, message?: string) {
    const approval = this.approvals.get(requestId);
    if (!approval) return;
    let matches = false;
    try { matches = allow && canonicalJson(input) === approval.canonicalInput; } catch { /* refuse invalid input */ }
    approval.settle({ allow: matches, message });
  }

  allow(rules: string[]) {
    if (!this.transport || this.transport.retired) {
      this.config.allowRules = rules;
      return;
    }
    void this.control(query => query.applyFlagSettings(claudePermissionSettings(this.config, rules)), 5_000)
      .then(applied => { if (applied) this.config.allowRules = rules; });
  }

  canApplySettings(target: HotSettings) {
    return this.running && !this.stopped && !this.finishing && !("effort" in settingsChange(target, this.config) && !claudeHotEffortEnabled());
  }

  async applySettings(target: HotSettings, timeoutMs = 5_000) {
    await this.ready;
    await this.interruptWork;
    if (!this.canApplySettings(target)) return false;
    const change = settingsChange(target, this.config);
    if (!this.transport) {
      Object.assign(this.config, change);
      return true;
    }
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
      const transport = this.transport;
      if (!transport?.query || !this.current(transport) || this.finishing) return false;
      await within(run(transport.query), timeoutMs);
      return this.current(transport);
    } catch { return false; }
  }

  interrupt() {
    this.generation++;
    const transport = this.transport;
    if (transport && this.current(transport) && !this.finishing) {
      transport.retired = true;
      const cancelled = [...this.sentCommands];
      if (this.activeCommand) cancelled.push(this.activeCommand.id);
      this.sentCommands.clear();
      // Only a replacement query may receive these credentials.
      for (const session of this.mcpViews.values()) if (!session.revoked) session.bumpEpoch({ rotateToken: true });
      this.interruptWork = this.retire(transport, cancelled).catch(() => this.fail());
    }
    this.endActiveCommand();
    this.cancelApprovals();
    return `interrupt-${randomUUID()}`;
  }

  private async retire(transport: ClaudeTransport, cancelled: string[]) {
    // Give the old CLI a chance to record the interruption before ending its tree.
    const query = transport.query;
    if (query && transport.setupComplete) {
      const ended = new Promise<void>(resolve => { transport.interruptEnded = resolve; });
      const ack = Promise.resolve().then(() => query.interrupt());
      await within(cancelled.length ? Promise.all([ack, ended]) : ack, INTERRUPT_DRAIN_MS).catch(() => {});
    }
    transport.interruptEnded = undefined;
    if (this.stopped) return;
    await this.endTransport(transport, 0).confirmed;
    if (this.stopped || this.transport !== transport) return;
    this.transport = undefined;
    this.foregroundAgents.clear();
    this.speed = new ClaudeRequestTracker();
    for (const id of cancelled) this.handlers.onItem({ kind: "command", id, state: "cancelled" });
    this.handlers.onTransportRetired?.(transport.process?.pid ?? -1);
  }

  private endTransport(transport: ClaudeTransport, graceMs: number, closeQuery = true) {
    if (!transport.termination) {
      let confirm!: () => void;
      const confirmed = new Promise<void>(resolve => { confirm = resolve; });
      transport.termination = { confirmed, confirm, finished: false };
      transport.input.push(null);
      if (closeQuery) {
        try { transport.query?.close(); } catch { /* still end the owned process tree */ }
      }
    }
    const state = transport.termination;
    state.attempt ??= state.finished
      ? Promise.resolve({ killed: [], forced: false })
      : this.tryEndTransport(transport, state, graceMs);
    return { confirmed: state.confirmed, attempt: state.attempt };
  }

  private async tryEndTransport(transport: ClaudeTransport, state: TransportTermination, graceMs: number): Promise<TerminateResult> {
    const process = transport.process;
    const terminate = () => Promise.resolve().then(() => process?.terminate({ graceMs }) ?? { killed: [], forced: false });
    const gone = () => {
      try { return process ? process.gone?.() : true; }
      catch { return false; }
    };
    const confirm = () => {
      if (state.finished) return;
      state.finished = true;
      clearInterval(state.probe);
      state.confirm();
    };
    const attempt = terminate();
    const result = await attempt.catch(() => ({ killed: [], forced: false, alive: true }));
    if (await endTree({ terminate, gone }, graceMs, attempt)) confirm();
    if (state.finished) return { killed: result.killed, forced: result.forced };

    // A child can close before the last process in its group exits. Keep tracking the tree until it is gone.
    state.probe ??= setInterval(() => { if (gone() === true) confirm(); }, 250).unref();
    state.attempt = undefined;
    return { ...result, alive: true };
  }

  finish() {
    if (this.stopped || this.finishing) return;
    this.finishing = true;
    if (!this.transport?.setupComplete || this.transport.retired) { void this.close("").catch(() => {}); return; }
    this.transport.input.push(null);
  }

  private cancelApprovals() {
    for (const [id, approval] of this.approvals) {
      approval.settle({ allow: false });
      this.handlers.onItem({ kind: "permissionCancelled", requestId: id });
    }
  }

  private async fail(): Promise<void> {
    await this.close("Claude t3 startup or transport failed.").catch(() => {});
  }

  private async close(stderr: string, graceMs = 1_500): Promise<TerminateResult> {
    this.stopped = true;
    const transport = this.transport;
    const ending = transport && this.endTransport(transport, graceMs);
    this.closing ??= Promise.resolve().then(async () => {
      this.sentCommands.clear();
      this.endActiveCommand();
      this.cancelApprovals();
      this.stoppedSignal.abort();
      const process = transport?.process;
      await Promise.allSettled([
        ending?.confirmed,
        Promise.allSettled([...this.mcpViews.values()].map(session => session.revoke())).finally(() => this.services.disposeOwned?.()),
      ]);
      this.running = false;
      this.exitedResolve();
      const resumeMissing = !this.finishing && transport && !transport.retired && !transport.resumeConfirmed && !transport.resumeStarted && !transport.resumeMismatch
        && (transport.missingResume === "result" || (transport.missingResume === "stderr" && (process?.child.exitCode ?? 0) > 0));
      this.handlers.onExit({
        code: process?.child.exitCode ?? null, signal: process?.child.signalCode ?? null,
        stderr: resumeMissing ? "Claude could not find the saved conversation." : stderr, expected: this.finishing, silent: !transport?.printed,
        ...(transport?.retired ? { interruptedTransport: true as const } : {}),
        ...(resumeMissing ? { resumeMissing: true as const } : !transport?.setupComplete && !this.finishing ? { setupFailed: true as const } : {}),
      });
    });
    // A stop can report its signalling result while the head is still attached and waiting for exit.
    const result = await ending?.attempt ?? { killed: [], forced: false };
    if (result.alive) void this.closing.catch(() => {});
    else await this.closing;
    return result;
  }

  terminate(graceMs?: number) {
    this.finishing = true;
    return this.close("", graceMs);
  }
}
