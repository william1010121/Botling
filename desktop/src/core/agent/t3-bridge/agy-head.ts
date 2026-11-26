// Antigravity Coordinator Head backed by t3-bridge (`T3BridgeRuntime` + `UnifiedMcpAggregator`),
// activated strictly behind `engineBackend.agy === "t3"`.
// Exposes the exact public interface of `AgyAcpHead` so Bot, BotHead, HeadEvents, TurnControl,
// BotGroup, and WorkerCore require zero protocol changes. Zero Effect or t3-providers imports.
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute } from "node:path";
import { readAgyQuota } from "../../agy-quota-api";
import { AgyTurnUsage, callTokens } from "../../agy-usage-db";
import { registerAntigravityQuotaReader } from "../../antigravity-quota";
import type { ProcessLedger } from "../../process/ledger";
import type { TerminateResult } from "../../process/tree";
import { agyWorkersBusy } from "../../prompt-arch/notes";
import { DEFAULT_SPEC_WRITERS, maySpecWrite } from "../../spec-guard";
import { AgyTurnClock, agyPromptRequest } from "../../token-speed";
import type { WorkerCoreFactory } from "../../worker-core";
import type { AgyConfig } from "../agy";
import {
  AGY_INSERT_NOTE,
  AGY_REPLY_REMINDER,
  AGY_RESTART_NOTE,
  AGY_WORKER_INSERT_NOTE,
  AgyAcpHead,
  agyInsertTiming,
  verifyAcpRuntime,
} from "../agy-acp";
import { agyWorkerRuntimeEnabled } from "../agy-capabilities";
import { verifyAgyFileHelper } from "../agy-mcp";
import { forgetAgyPermissions, registerAgyPermissions, updateAgyPermissions } from "../agy-permissions";
import { extractBotlingToolName, isAgy15Command, resolveAgyFileHelper } from "../agy-worker-policy";
import { AgyWorkers, agyWorkerHost } from "../agy-workers";
import type { CodexItem } from "../codex";
import type { HeadHandlers } from "../head";
import { agyHotSettingsEnabled, settingsChange, type HotSettings } from "../hot-settings";
import { UnifiedMcpAggregator, type RegisteredMcpSession } from "../mcp-aggregator";
import type { WorkerInfo, WorkerOwner, WorkerOwnerResult, WorkerSendResult } from "../workers";
import { AgyEventTranslator, extractFailureText, startedAgyTurnId, type T3ProviderEvent } from "./agy-events";
import {
  buildAgyBuiltInTools,
  buildAgyExternalServerSpecs,
  createAgyBuiltInToolHandler,
  createAgyPermissionDisposition,
  isAutoAllowedBotlingTool,
  prepareAgyProfile,
  stripAgy15ToolMeta,
  type AgyBuiltInToolRuntime,
} from "./agy-mcp-wiring";
import { T3AgyWorkerAdapter } from "./agy-worker";
import { T3BridgeRuntime, sanitizeProviderInstanceId, type T3AntigravitySession } from "./runtime";

export interface T3AgyHeadServices {
  readonly ensureMcpAggregator: () => Promise<UnifiedMcpAggregator>;
  readonly ensureT3Runtime: () => T3BridgeRuntime;
  readonly skipRuntimeVerification?: boolean;
  readonly disposeOwned?: () => Promise<void>;
}

const VALID_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh"];

/** Creates a self-contained lazy services container when `Bot` runs standalone without `Core`. */
export function createFallbackT3Services(ledger: ProcessLedger): T3AgyHeadServices {
  let agg: UnifiedMcpAggregator | null = null;
  let aggStart: Promise<UnifiedMcpAggregator> | null = null;
  let rt: T3BridgeRuntime | null = null;
  return {
    ensureMcpAggregator() {
      if (aggStart) return aggStart;
      const next = new UnifiedMcpAggregator({ ledger });
      agg = next;
      aggStart = next.start().then(() => next);
      return aggStart;
    },
    ensureT3Runtime() {
      return (rt ??= new T3BridgeRuntime());
    },
    async disposeOwned() {
      const r = rt; rt = null;
      const a = agg; agg = null; aggStart = null;
      await Promise.allSettled([r?.dispose(), a?.close()]);
    },
  };
}

/** Type guard recognizing both legacy `AgyAcpHead` and Botling 4 `T3AgyHead`. */
export function isAgyHead(head: unknown): head is AgyAcpHead | T3AgyHead {
  return head instanceof AgyAcpHead || head instanceof T3AgyHead;
}

interface QueuedTurn {
  text: string;
  uuid: string;
  images: string[];
  taskId?: string;
  taskRun?: number;
}

export class T3AgyHead {
  private workers?: AgyWorkers;
  private toolRuntime?: AgyBuiltInToolRuntime;
  private _mcpSession?: RegisteredMcpSession;
  private t3Session?: T3AntigravitySession;
  private bootPromise: Promise<void> | null = null;
  private translator: AgyEventTranslator;
  private queue: QueuedTurn[] = [];
  private sending = false;
  private ready = false;
  private stopped = false;
  private expected = false;
  private reported = false;
  private failure = "";
  private childPid = -1;
  private actualSessionId = "";
  private models: string[] = [];
  private turnOrdinal = 0;
  private activeProviderTurnId: string | null = null;
  private turnSettler: ((ok: boolean) => void) | null = null;
  private turnCancelled = false;
  private turnPermissionDenied = false;
  private dbUsage?: AgyTurnUsage;
  private releaseQuota?: () => void;
  private pendingLocalApprovals = new Map<string, (allow: boolean) => void>();
  private settingsPending?: Promise<boolean>;
  private inserts: Array<{ id: string; text: string }> = [];
  private insertOpen = false;
  private insertTimer?: ReturnType<typeof setTimeout>;
  private restarting?: { texts: string[]; result?: CodexItem };
  private reportTimer?: ReturnType<typeof setTimeout>;
  private exitedResolve!: () => void;
  readonly exited = new Promise<void>((resolve) => { this.exitedResolve = resolve; });
  running = false;

  constructor(
    readonly config: AgyConfig,
    private handlers: Omit<HeadHandlers, "onItem"> & { onItem(item: CodexItem): void },
    private services: T3AgyHeadServices,
    private wiring: { core?: WorkerCoreFactory; sink?(item: CodexItem): void } = {},
  ) {
    this.translator = new AgyEventTranslator({ worker: config.worker === true, suppressMirroredLocalTools: true });
  }

  get mcpSession(): RegisteredMcpSession | undefined { return this._mcpSession; }
  get completionDependencies() { return this.workers?.completionDependencies ?? []; }
  get pid(): number { return this.childPid; }

  private get fullPermissionActive(): boolean {
    return (
      this.config.bypassPermissions === true &&
      this.ready &&
      !this.stopped &&
      !this.turnCancelled &&
      !this.turnPermissionDenied &&
      !this.translator.hasOpenApprovals
    );
  }

  start(): void {
    try {
      this.startRuntime();
    } catch (error) {
      updateAgyPermissions(this, { state: "error", message: (error as Error).message });
      throw error;
    }
  }

  private startRuntime(): void {
    if (this.config.worker && !agyWorkerRuntimeEnabled()) {
      throw new Error("Antigravity app workers are disabled pending live lifecycle validation.");
    }
    const mode = this.config.bypassPermissions === true ? "yolo" : "default";
    registerAgyPermissions(
      this,
      {
        sessionId: this.config.sessionId,
        mode,
        state: "negotiating",
        message: "Starting Antigravity (t3-bridge); mode is not active yet.",
      },
      () => {
        this.stopped = true;
        this.bumpMcpEpochSafe();
        void this.terminate(500).catch(() =>
          updateAgyPermissions(this, {
            state: "error",
            message: "Permission revoked, but process cleanup failed. Stop the remaining process before continuing.",
          }),
        );
      },
    );

    if (!this.services.skipRuntimeVerification) {
      verifyAcpRuntime(this.config.command);
      verifyAgyFileHelper(resolveAgyFileHelper(this.config.command), this.config.cwd);
    }
    if (!this.config.acpHome || !isAbsolute(this.config.acpHome)) {
      throw new Error("ACP requires a private Botling profile.");
    }

    const home = this.config.acpHome;
    const specLocked = this.config.worker === true && !maySpecWrite(this.config.model, this.config.specWriters ?? DEFAULT_SPEC_WRITERS);
    const realCwd = prepareAgyProfile(home, this.config.cwd, {
      worker: this.config.worker === true,
      full: this.config.bypassPermissions === true,
      specLocked,
      skillRoots: this.config.skillRoots,
      is15: isAgy15Command(this.config.command),
    });

    if (!this.config.worker && agyWorkerRuntimeEnabled()) {
      const workerAdapter = new T3AgyWorkerAdapter(this.config, this.services, {
        item: this.wiring.sink ?? this.handlers.onItem,
      });
      this.workers = new AgyWorkers(
        this.config,
        this.wiring.sink ?? this.handlers.onItem,
        (taskId, text, taskRun) => {
          this.queue.push({ text, uuid: randomUUID(), images: [], taskId, taskRun });
          void this.drain();
        },
        () => { throw new Error("Legacy ACP worker factory is disabled under engineBackend.agy=t3."); },
        this.wiring.core,
        workerAdapter,
      );
    }

    this.running = true;
    this.bootPromise = this.bootstrap(realCwd, home, specLocked);
    void this.bootPromise.catch((error: unknown) => {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    });
  }

  private async bootstrap(realCwd: string, home: string, specLocked: boolean): Promise<void> {
    const builtInTools = buildAgyBuiltInTools({
      worker: this.config.worker === true,
      hasDelegate: !!this.workers,
      hasNotify: this.config.worker === true && !!this.config.workerNotify,
    });

    const toolRuntime = createAgyBuiltInToolHandler({
      cwd: realCwd,
      protectedPath: home,
      command: this.config.command,
      addDirs: this.config.addDirs,
      worker: this.config.worker === true,
      isFullActive: () => this.fullPermissionActive,
      isSpecLocked: () => this.config.worker === true && !maySpecWrite(this.config.model, this.config.specWriters ?? DEFAULT_SPEC_WRITERS),
      delegate: this.workers ? (name, args) => this.workers!.tool(name, args) : undefined,
      notify: this.config.worker === true ? this.config.workerNotify : undefined,
      browser: this.config.browser
        ? (name, args) => this.config.browser!(name, args, this.config.worker === true ? "worker" : "coordinator")
        : undefined,
      routines: this.config.worker === true ? undefined : this.config.routines,
      processStarted: this.config.processStarted,
      onToolEvent: (item) => this.handlers.onItem(item),
      takeInserts: () => this.takeInserts(),
    });
    this.toolRuntime = toolRuntime;

    const aggregator = await this.services.ensureMcpAggregator();
    if (this.stopped) { await toolRuntime.dispose(); return; }

    const mcpSession = await aggregator.registerSession({
      sessionId: `agy-head-${randomUUID()}`,
      scope: this.config.worker ? "worker" : "head",
      cwd: realCwd,
      specLocked: () => this.config.worker === true && !maySpecWrite(this.config.model, this.config.specWriters ?? DEFAULT_SPEC_WRITERS),
      builtInTools,
      onBuiltInToolCall: toolRuntime.handler,
      externalServers: buildAgyExternalServerSpecs(this.config),
      requireApprovalFor: (toolName, source) => source !== "builtin" || !isAutoAllowedBotlingTool(toolName),
      checkApproval: async (req) => {
        if (this.stopped) return "deny";
        if (req.source === "builtin" && isAutoAllowedBotlingTool(req.toolName)) return "allow";
        if (req.hasSingleUseGrant || this.fullPermissionActive) return "allow";
        return (await this.requestLocalApproval(req.toolName, req.args)) ? "allow" : "deny";
      },
    });
    this._mcpSession = mcpSession;

    // CS-02: re-check stopped after awaiting MCP session registration.
    if (this.stopped) {
      await Promise.allSettled([mcpSession.revoke(), toolRuntime.dispose()]);
      return;
    }

    const proxiedNames = new Set(
      mcpSession.tools.filter((t) => !builtInTools.some((b) => b.name === t.name)).map((t) => t.name),
    );
    const permissionDisposition = createAgyPermissionDisposition({
      worker: this.config.worker === true,
      full: this.config.bypassPermissions === true,
      isFullActive: () => this.fullPermissionActive,
      isSpecLocked: () => specLocked,
      proxiedToolNames: () => proxiedNames,
    });

    const runtime = this.services.ensureT3Runtime();
    const threadId = `head-${this.config.sessionId || randomUUID()}`;
    const t3Session = await runtime.openAntigravitySession({
      instanceId: sanitizeProviderInstanceId(`agy-head-${this.config.sessionId || "main"}`),
      threadId,
      providerSessionId: `ps-head-${randomUUID()}`,
      cwd: realCwd,
      acpHome: home,
      command: this.config.command,
      addDirs: this.config.addDirs,
      model: this.config.model ?? null,
      effort: this.config.effort ?? null,
      resume: this.config.resume,
      ...(this.config.resume && this.config.sessionId ? { initialNativeThreadId: this.config.sessionId } : {}),
      bypassPermissions: this.config.bypassPermissions === true,
      worker: this.config.worker === true,
      specLocked,
      systemPrompt: this.config.systemPrompt,
      mcpSession: {
        serverName: "botling",
        endpoint: mcpSession.url,
        authorizationHeader: `Bearer ${mcpSession.token}`,
      },
      permissionDisposition,
      onProcessPid: (pid) => {
        this.childPid = pid;
        this.config.processStarted?.(pid);
      },
      onEvent: (ev) => this.handleProviderEvent(ev),
      onFatal: (err) => this.fail(err),
    });
    this.t3Session = t3Session;

    // CS-02: re-check stopped after awaiting session open.
    if (this.stopped) {
      await Promise.allSettled([t3Session.close(), mcpSession.revoke(), toolRuntime.dispose()]);
      return;
    }

    if (this.config.resume && this.config.sessionId && t3Session.nativeThreadId !== this.config.sessionId) {
      throw new Error("ACP returned an invalid conversation identity.");
    }

    this.actualSessionId = t3Session.nativeThreadId;
    this.config.sessionId = this.actualSessionId;
    this.models = [...t3Session.models];
    this.ready = true;
    this.dbUsage = new AgyTurnUsage(home, () => this.actualSessionId);
    if (!this.config.worker) {
      this.releaseQuota = registerAntigravityQuotaReader(dirname(dirname(home)), () => readAgyQuota(home));
    }
    updateAgyPermissions(this, {
      sessionId: this.actualSessionId,
      state: "ready",
      message: `${this.config.bypassPermissions === true ? "Full permission" : "Approval mode"} confirmed (t3-bridge).`,
    });
    this.handlers.onItem({
      kind: "init",
      sessionId: this.actualSessionId,
      ...(t3Session.startedModel ? { model: t3Session.startedModel } : {}),
    });
    void this.drain();
  }

  private requestLocalApproval(toolName: string, args: Readonly<Record<string, unknown>>): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    const requestId = `agy-mcp:${randomUUID()}`;
    return new Promise((resolveApproval) => {
      this.pendingLocalApprovals.set(requestId, resolveApproval);
      this.handlers.onItem({
        kind: "permission",
        requestId,
        tool: toolName,
        summary: `botling_${toolName}\n${JSON.stringify(args)}`,
        input: { ...args },
      });
    });
  }

  private cancelLocalApprovals(): void {
    for (const [requestId, resolveApproval] of this.pendingLocalApprovals) {
      this.pendingLocalApprovals.delete(requestId);
      this.handlers.onItem({ kind: "permissionCancelled", requestId });
      resolveApproval(false);
    }
  }

  private bumpMcpEpochSafe(): void {
    if (this._mcpSession && !this._mcpSession.revoked) {
      try { this._mcpSession.bumpEpoch(); } catch { /* already revoked */ }
    }
  }

  send(text: string, uuid: string, images: string[] = [], _options?: { now?: boolean }): void {
    if (this.stopped || !this.running) throw new Error("ACP not running.");
    if (/^\s*\/(logout|usage)\b/i.test(text)) {
      throw new Error("ACP account slash commands are not available through Botling.");
    }
    const sent = this.config.worker ? text : `${AGY_REPLY_REMINDER}\n\n${text}`;
    this.queue.unshift({ text: sent, uuid, images });
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.sending || this.stopped) return;
    if (this.settingsPending) await this.settingsPending;
    if (this.bootPromise) {
      try { await this.bootPromise; } catch { return; }
    }
    if (this.sending || this.stopped || !this.ready || !this.t3Session) return;
    const request = this.queue[0];
    if (!request) return;
    if (request.taskId && this.config.canStartReport && !this.config.canStartReport()) {
      clearTimeout(this.reportTimer);
      this.reportTimer = setTimeout(() => { this.reportTimer = undefined; void this.drain(); }, 100);
      return;
    }
    clearTimeout(this.reportTimer);
    this.reportTimer = undefined;
    this.queue.shift();
    if (request.taskId && (request.taskRun === undefined || !this.workers?.beginReport(request.taskId, request.taskRun))) {
      void this.drain();
      return;
    }

    this.sending = true;
    if (request.taskId) this.handlers.onItem({ kind: "backgroundTurn", taskId: request.taskId });
    const atWork = this.stillAtWorkNote(request.taskId);
    this.inserts = [];
    this.insertOpen = true;
    try {
      let sent = atWork ? `${atWork}\n\n${request.text}` : request.text;
      let completed = await this.executeSingleTurn(sent, request.uuid, request.images);
      while (this.restarting && !this.stopped && this.t3Session) {
        const { texts, result } = this.restarting;
        this.restarting = undefined;
        const words = `${this.insertNote()}\n${texts.join("\n\n")}`;
        sent = !result || result.kind !== "result" || result.how === "cancelled"
          ? `${AGY_RESTART_NOTE}\n\n${sent}\n\n${words}`
          : words;
        this.insertOpen = true;
        this.handlers.onItem({ kind: "textBlock" });
        completed = await this.executeSingleTurn(sent, randomUUID(), []);
      }
      if (request.taskId && request.taskRun !== undefined) {
        this.workers?.finishReport(request.taskId, request.taskRun, completed);
      }
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    } finally {
      this.closeInserts();
      this.cancelLocalApprovals();
      this.bumpMcpEpochSafe();
      this.sending = false;
      this.handlers.onItem({
        kind: "managedPending",
        pending: !!this.workers?.hostedLive.length || this.queue.some((q) => !!q.taskId),
      });
      void this.drain();
    }
  }

  private async executeSingleTurn(text: string, uuid: string, images: string[]): Promise<boolean> {
    if (!this.t3Session || this.stopped) throw new Error("ACP cancelled before task submission.");
    this.turnCancelled = false;
    this.turnPermissionDenied = false;
    this.translator.beginTurn();
    this.turnOrdinal += 1;
    const ordinal = this.turnOrdinal;

    updateAgyPermissions(this, {
      state: "active",
      message: `${this.config.bypassPermissions === true ? "Full permission" : "Approval mode"} active for this turn.`,
    });
    this.handlers.onItem({ kind: "command", id: uuid, state: "started" });
    this.dbUsage?.mark();
    const promptStart = Date.now();
    const clock = new AgyTurnClock(promptStart);

    const turnDone = new Promise<boolean>((resolveTurn) => {
      this.turnSettler = resolveTurn;
    });

    try {
      await this.t3Session.startTurn({
        text,
        messageId: uuid,
        runOrdinal: ordinal,
        providerTurnOrdinal: ordinal,
        model: this.config.model ?? null,
        effort: this.config.effort ?? null,
        images,
        bypassPermissions: this.config.bypassPermissions === true,
      });
      const ok = await turnDone;
      const promptEnd = Date.now();
      const recordedCalls = this.dbUsage?.take() ?? [];
      const recorded = callTokens(recordedCalls);
      if (recorded && !this.translator.hasUsageEmitted) {
        this.handlers.onItem({ kind: "usage", totalCost: 0, tokens: recorded });
      }
      if (recorded) {
        const req = agyPromptRequest(
          uuid,
          { outputTokens: recorded.output },
          promptStart,
          promptEnd,
          !this.turnCancelled,
          clock.finish(promptEnd),
        );
        if (req) this.handlers.onItem({ kind: "request", request: req });
      }
      return ok;
    } finally {
      this.activeProviderTurnId = null;
      this.turnSettler = null;
      if (!this.stopped) {
        updateAgyPermissions(this, {
          state: "ready",
          message: `${this.config.bypassPermissions === true ? "Full permission" : "Approval mode"} confirmed; no active turn.`,
        });
      }
    }
  }

  private handleProviderEvent(event: T3ProviderEvent): void {
    if (this.stopped) return;
    if (this.turnSettler) {
      const turnId = startedAgyTurnId(event, this.t3Session?.providerThread.id, this.turnOrdinal);
      if (turnId) this.activeProviderTurnId = turnId;
    }
    const items = this.translator.translateForHead(event);
    for (const item of items) {
      if (item.kind === "result") {
        if (this.restarting) {
          this.restarting.result = item;
          this.turnSettler?.(false);
          continue;
        }
        this.closeInserts();
        this.handlers.onItem(item);
        this.turnSettler?.(item.ok);
        continue;
      }
      this.handlers.onItem(item);
    }
  }

  private stillAtWorkNote(reportingTask?: string): string {
    if (this.config.worker || !this.workers) return "";
    const busy = this.workers.list().filter((w) => w.state === "running" && !w.owner && w.id !== reportingTask);
    if (!busy.length) return "";
    const names = busy.map((w) => `"${w.name}" (task_id ${w.id})`).join(", ");
    return agyWorkersBusy(busy.length, names);
  }

  offerInsert(id: string, text: string): boolean {
    if (!this.insertOpen || this.stopped || !text.trim()) return false;
    this.inserts.push({ id, text });
    if (!this.insertTimer) this.armInsertTimer(agyInsertTiming.waitMs);
    return true;
  }

  private armInsertTimer(ms: number): void {
    clearTimeout(this.insertTimer);
    this.insertTimer = setTimeout(() => { this.insertTimer = undefined; this.insertStalled(); }, ms);
  }

  private insertStalled(): void {
    if (!this.insertOpen || this.stopped || !this.inserts.length || this.restarting || !this.t3Session) return;
    if (this.toolRuntime?.busy() || this.translator.hasOpenApprovals || this.pendingLocalApprovals.size > 0) {
      this.armInsertTimer(agyInsertTiming.recheckMs);
      return;
    }
    const taken = this.inserts.splice(0);
    this.restarting = { texts: taken.map((insert) => insert.text) };
    for (const { id } of taken) this.handlers.onItem({ kind: "inserted", id });
    if (this.activeProviderTurnId) {
      void this.t3Session.interruptTurn(this.activeProviderTurnId).catch(() => {});
    }
  }

  private insertNote(): string {
    return this.config.worker ? AGY_WORKER_INSERT_NOTE : AGY_INSERT_NOTE;
  }

  withdrawInsert(id: string): boolean {
    const before = this.inserts.length;
    this.inserts = this.inserts.filter((insert) => insert.id !== id);
    return this.inserts.length !== before;
  }

  private closeInserts(): void {
    this.insertOpen = false;
    this.inserts = [];
    this.restarting = undefined;
    clearTimeout(this.insertTimer);
    this.insertTimer = undefined;
  }

  private takeInserts(): string | undefined {
    if (!this.insertOpen || this.stopped || !this.inserts.length) return undefined;
    const taken = this.inserts.splice(0);
    clearTimeout(this.insertTimer);
    this.insertTimer = undefined;
    for (const { id } of taken) this.handlers.onItem({ kind: "inserted", id });
    return `${this.insertNote()}\n${taken.map((insert) => insert.text).join("\n\n")}`;
  }

  answer(id: string, allow: boolean, input: Record<string, unknown>, message?: string): void {
    if (id.startsWith("worker:")) {
      this.workers?.answer(id, allow, input, message);
      return;
    }
    if (id.startsWith("agy-mcp:")) {
      const resolveApproval = this.pendingLocalApprovals.get(id);
      if (resolveApproval) {
        this.pendingLocalApprovals.delete(id);
        resolveApproval(allow && !this.stopped);
      }
      return;
    }
    const nativeId = id.startsWith("t3:") ? id.slice(3) : id;
    const tracked = this.translator.consumeApproval(nativeId);
    if (!tracked || this.stopped) return;
    if (allow) {
      const botlingName = extractBotlingToolName(tracked.title, tracked.tool);
      if (botlingName && this._mcpSession && !this._mcpSession.revoked) {
        const toolDef = this._mcpSession.tools.find((t) => t.name === botlingName);
        try {
          const cleaned = stripAgy15ToolMeta(toolDef, tracked.input);
          this._mcpSession.grantOnce(botlingName, cleaned);
        } catch {
          // Malformed arguments fail closed.
        }
      }
      void this.t3Session?.respondToRuntimeRequest(nativeId, "accept").catch(() => {});
    } else {
      this.turnPermissionDenied = true;
      this.translator.markPermissionDenied();
      this.bumpMcpEpochSafe();
      void this.t3Session?.respondToRuntimeRequest(nativeId, "decline").catch(() => {});
    }
  }

  allow(_rules: string[]): never {
    throw new Error("ACP accepts single-action approval only; persistent allow rules are unavailable.");
  }

  interrupt(): string {
    this.closeInserts();
    clearTimeout(this.reportTimer);
    this.reportTimer = undefined;
    this.queue = this.queue.filter((q) => !!q.taskId);
    this.turnCancelled = true;
    for (const item of this.translator.cancelOpenApprovalsForHead()) {
      this.handlers.onItem(item);
    }
    this.cancelLocalApprovals();
    this.bumpMcpEpochSafe();
    void this.toolRuntime?.cancelAll();
    if (this.activeProviderTurnId && this.t3Session) {
      void this.t3Session.interruptTurn(this.activeProviderTurnId).catch(() => {});
    }
    if (!this.ready) void this.terminate(500);
    return randomUUID();
  }

  canApplySettings(target: HotSettings): boolean {
    if (!agyHotSettingsEnabled() || this.stopped || this.sending || !this.ready || this.settingsPending || !this.t3Session) {
      return false;
    }
    const change = settingsChange(target, this.config);
    if ("model" in change && (!change.model || (this.models.length > 0 && !this.models.includes(change.model)))) {
      return false;
    }
    if ("effort" in change && (!change.effort || !VALID_EFFORTS.includes(change.effort))) {
      return false;
    }
    return true;
  }

  applySettings(target: HotSettings): Promise<boolean> {
    if (!this.canApplySettings(target)) return Promise.resolve(false);
    const change = settingsChange(target, this.config);
    const nextModel = "model" in change ? (change.model ?? null) : (this.config.model ?? null);
    const nextEffort = "effort" in change ? (change.effort ?? null) : (this.config.effort ?? null);
    const apply = async () => {
      const ok = this.t3Session?.applyModelSelection
        ? await this.t3Session.applyModelSelection({ model: nextModel, effort: nextEffort })
        : true;
      if (!ok || this.stopped) return false;
      this.config.model = nextModel;
      this.config.effort = nextEffort;
      return true;
    };
    const pending = (this.settingsPending = apply()
      .catch(() => false)
      .finally(() => { if (this.settingsPending === pending) this.settingsPending = undefined; }));
    return pending;
  }

  async cancelWorker(id: string): Promise<boolean> {
    return (await this.workers?.cancelTask(id)) ?? false;
  }

  readonly workerHost = agyWorkerHost(() => this.workers);
  readonly workerHostKind = "agy-acp" as const;
  readonly steersRunning = false;
  listWorkers(): WorkerInfo[] { return this.workerHost.listWorkers(); }
  sendToWorker(id: string, text: string): WorkerSendResult | Promise<WorkerSendResult> { return this.workerHost.sendToWorker(id, text); }
  stopWorker(id: string): Promise<boolean> { return this.workerHost.stopWorker(id); }
  setWorkerOwner(id: string, owner: WorkerOwner | null): WorkerOwnerResult { return this.workerHost.setWorkerOwner(id, owner); }

  finish(): void { void this.terminate(500); }
  gone(): boolean | undefined { return !this.running; }

  private fail(error: Error): void {
    if (this.reported) return;
    this.failure = extractFailureText(error);
    this.stopped = true;
    this.ready = false;
    this.turnSettler?.(false);
    void this.finalizeExit(1, null);
  }

  private async finalizeExit(code: number | null, signal: NodeJS.Signals | null): Promise<TerminateResult> {
    if (this.reported) return { killed: [], forced: false };
    this.reported = true;
    this.running = false;
    this.ready = false;
    this.stopped = true;
    this.closeInserts();
    clearTimeout(this.reportTimer);
    this.reportTimer = undefined;
    this.queue = [];
    for (const item of this.translator.cancelOpenApprovalsForHead()) {
      this.handlers.onItem(item);
    }
    this.cancelLocalApprovals();
    this.turnSettler?.(false);
    this.releaseQuota?.();
    this.releaseQuota = undefined;

    const cleanup = await Promise.allSettled([
      this.workers?.close(),
      this.t3Session?.close(),
      this._mcpSession?.revoke(),
      this.toolRuntime?.dispose(),
      this.services.disposeOwned?.(),
    ]);
    this.t3Session = undefined;
    if (cleanup.some((r) => r.status === "rejected")) {
      this.failure ||= "ACP cleanup incomplete.";
    }
    if (this.failure) updateAgyPermissions(this, { state: "error", message: this.failure });
    else forgetAgyPermissions(this);

    this.exitedResolve();
    this.handlers.onExit({ code, signal, stderr: this.failure, expected: this.expected, silent: true });
    return { killed: this.childPid > 0 ? [this.childPid] : [], forced: false };
  }

  async terminate(_graceMs = 1500): Promise<TerminateResult> {
    this.expected = true;
    this.stopped = true;
    const res = await this.finalizeExit(0, null);
    if (this.failure && !this.expected) throw new Error(this.failure);
    return res;
  }
}
