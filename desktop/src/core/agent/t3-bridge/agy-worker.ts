// Antigravity app-managed WorkerAdapter backed by t3-bridge (`T3BridgeRuntime` + `UnifiedMcpAggregator`).
// Drop-in replacement for `AgyAcpAdapter` when `engineBackend.agy === "t3"`, preserving WorkerCore,
// per-handoff model/effort persistence, specLocked runtime enforcement, hooks.json (0o600),
// exact-input approval verification, epoch bumps on run end/cancel, and session revocation on close.
// Zero Effect or t3-providers imports.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { NOTE_AGY_CARRIED } from "../../prompt-arch/notes";
import { composeAgyWorkerStandalone } from "../../prompt-arch/compose";
import { groupAlive, processStartTime } from "../../process/kill-tree";
import { DEFAULT_SPEC_WRITERS, maySpecWrite } from "../../spec-guard";
import type { AgyConfig } from "../agy";
import { AGY_WORKER_INSERT_NOTE, verifyAcpRuntime } from "../agy-acp";
import { verifyAgyFileHelper } from "../agy-mcp";
import { agyWorkerBypass, extractBotlingToolName, isAgy15Command, resolveAgyFileHelper } from "../agy-worker-policy";
import { agyWorkerModelEffort } from "../agy-workers";
import type { CodexItem } from "../codex";
import { canonicalJson, type RegisteredMcpSession, type UnifiedMcpAggregator } from "../mcp-aggregator";
import type { ProcessIdentity } from "../workers";
import type {
  HandoffRequest,
  RecoverResult,
  RunEnd,
  RunHandle,
  WorkerAdapter,
  WorkerEvent,
  WorkerLedgerRecord,
} from "../../worker-core";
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
import { sanitizeProviderInstanceId, type T3AntigravitySession, type T3BridgeRuntime } from "./runtime";

export interface T3AgyWorkerServices {
  readonly ensureMcpAggregator: () => Promise<UnifiedMcpAggregator>;
  readonly ensureT3Runtime: () => T3BridgeRuntime;
  readonly skipRuntimeVerification?: boolean;
}

const CLEANUP_INCOMPLETE = "Worker cleanup incomplete; task remains blocked.";
const CRASH_UNVERIFIED =
  "Worker crash cleanup has not been verified; process registration is missing or an owned group may survive. Cancellation and continuation remain blocked.";
const CARRIED_NOTE = NOTE_AGY_CARRIED;
const AGY_WORKER_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh"];

interface T3WorkerRun {
  readonly handle: RunHandle;
  readonly translator: AgyEventTranslator;
  readonly approvals: Map<string, Record<string, unknown>>;
  readonly approvalTitles: Map<string, string>;
  readonly offered: Map<string, string>;
  readonly inserts: Array<{ id: string; text: string }>;
  mcpSession?: RegisteredMcpSession;
  t3Session?: T3AntigravitySession;
  toolRuntime?: AgyBuiltInToolRuntime;
  activeTurnId?: string;
  sawText: boolean;
  ended: boolean;
  full: boolean;
  model: string | null;
  effort: string | null;
}

export class T3AgyWorkerAdapter implements WorkerAdapter {
  readonly kind = "agy-acp" as const;
  readonly engine = "agy" as const;
  readonly steersRunning = true;

  private runs = new Map<string, T3WorkerRun>();
  private carried = new Map<string, string[]>();
  private startTime: (pid: number) => string | null;
  private sink?: (item: CodexItem) => void;
  private lastEffort: string | null | undefined;
  private lastModel: string | null | undefined;
  notify?: (id: string, args: Record<string, unknown>) => unknown;

  constructor(
    private config: AgyConfig,
    private services: T3AgyWorkerServices,
    options: { processStartTime?(pid: number): string | null; item?(item: CodexItem): void } = {},
  ) {
    if (!config.acpHome) throw new Error("Worker profile required.");
    this.startTime = options.processStartTime ?? processStartTime;
    this.sink = options.item;
  }

  prepare(request: HandoffRequest) {
    const engine = request.args.engine ?? "agy";
    if (engine !== "agy" && engine !== "codex") {
      throw new Error("Unsupported worker engine; Claude is forbidden.");
    }
    const rawModel = typeof request.args.model === "string" ? request.args.model.trim() : "";
    const rawEffort = typeof request.args.effort === "string" ? request.args.effort.trim() : "";
    if (rawEffort && !AGY_WORKER_EFFORTS.includes(rawEffort)) {
      throw new Error(`Unsupported Antigravity worker effort: ${rawEffort}. Choose low, medium, high, or xhigh.`);
    }
    const engineData: { model?: string; effort?: string } = {};
    if (rawModel) engineData.model = rawModel;
    if (rawEffort) engineData.effort = rawEffort;
    return { engine: engine as "agy" | "codex", ...(Object.keys(engineData).length ? { engineData } : {}) };
  }

  private handoffOverride(record?: Readonly<WorkerLedgerRecord>): { model: string | null; effort: string | null } {
    const data = record?.engineData;
    const model = typeof data?.model === "string" && data.model.trim() ? data.model.trim() : null;
    const effort = typeof data?.effort === "string" && AGY_WORKER_EFFORTS.includes(data.effort) ? data.effort : null;
    return { model, effort };
  }

  private workerPolicy(): string {
    const rules = this.config.rules?.();
    return this.config.workerInstructionsFor
      ? this.config.workerInstructionsFor({ rules })
      : composeAgyWorkerStandalone({ cwd: this.config.cwd, baseInstructions: this.config.workerInstructions, rules });
  }

  start(record: Readonly<WorkerLedgerRecord>, words: string, handle: RunHandle): void {
    const workerEngine = record.engine === "codex" ? "codex" : "agy";
    if (workerEngine !== "agy") {
      throw new Error("Unsupported cross-engine worker; Claude is forbidden.");
    }
    const base = agyWorkerModelEffort(this.config, workerEngine);
    const over = this.handoffOverride(record);
    const chosen = { model: over.model ?? base.model, effort: over.effort ?? base.effort };
    const full = agyWorkerBypass(this.config);
    const specLocked = !maySpecWrite(chosen.model, this.config.specWriters ?? DEFAULT_SPEC_WRITERS);

    if (!this.services.skipRuntimeVerification) {
      verifyAcpRuntime(this.config.command);
      verifyAgyFileHelper(resolveAgyFileHelper(this.config.command), this.config.cwd);
    }

    const workerHome = join(this.config.acpHome!, "workers", record.id);
    const realCwd = prepareAgyProfile(workerHome, this.config.cwd, {
      worker: true,
      full,
      specLocked,
      skillRoots: this.config.skillRoots,
      is15: isAgy15Command(this.config.command),
    });

    const translator = new AgyEventTranslator({ worker: true, suppressMirroredLocalTools: true });
    translator.beginTurn();

    const live: T3WorkerRun = {
      handle,
      translator,
      approvals: new Map(),
      approvalTitles: new Map(),
      offered: new Map(),
      inserts: [],
      sawText: false,
      ended: false,
      full,
      model: chosen.model,
      effort: chosen.effort,
    };
    this.runs.set(record.id, live);

    const carried = this.carried.get(record.id);
    this.carried.delete(record.id);
    const promptWords = carried?.length ? `${CARRIED_NOTE}\n${carried.join("\n\n")}\n\n${words}` : words;
    this.lastEffort = chosen.effort;
    this.lastModel = chosen.model;

    void this.launchRun(record, live, promptWords, realCwd, workerHome, chosen, full, specLocked);
  }

  private async launchRun(
    record: Readonly<WorkerLedgerRecord>,
    live: T3WorkerRun,
    words: string,
    realCwd: string,
    workerHome: string,
    chosen: { model: string | null; effort: string | null },
    full: boolean,
    specLocked: boolean,
  ): Promise<void> {
    const current = () => this.runs.get(record.id) === live && !live.ended;
    const end = (runEnd: RunEnd) => {
      if (!current()) return;
      live.ended = true;
      live.approvals.clear();
      live.approvalTitles.clear();
      if (live.mcpSession && !live.mcpSession.revoked) {
        try { live.mcpSession.bumpEpoch(); } catch { /* already revoked */ }
      }
      if (live.offered.size) {
        this.carried.set(record.id, [...(this.carried.get(record.id) ?? []), ...live.offered.values()]);
        live.offered.clear();
      }
      live.inserts.length = 0;
      live.handle.emit({ type: "end", end: runEnd });
    };

    const fullActive = () =>
      current() && live.full && !live.translator.hasOpenApprovals && !live.translator.isTurnEnded;

    const notify = this.notify;
    const builtInTools = buildAgyBuiltInTools({ worker: true, hasDelegate: false, hasNotify: !!notify });
    const toolRuntime = createAgyBuiltInToolHandler({
      cwd: realCwd,
      protectedPath: workerHome,
      command: this.config.command,
      addDirs: this.config.addDirs,
      worker: true,
      isFullActive: fullActive,
      isSpecLocked: () => specLocked,
      notify: notify
        ? (args) => {
            if (!current()) throw new Error("This worker's run is not under way: say it in your final report instead.");
            return notify(record.id, args);
          }
        : undefined,
      browser: this.config.browser ? (name, args) => this.config.browser!(name, args, "worker") : undefined,
      processStarted: (pid) => {
        if (!current()) throw new Error("Stale worker process registration.");
        const started = this.startTime(pid);
        if (!started) throw new Error("Cannot record worker process identity.");
        this.config.processStarted?.(pid);
        live.handle.emit({ type: "process", pid, started });
      },
      onToolEvent: (item) => {
        if (!current()) return;
        if (item.kind === "textBlock") live.handle.emit({ type: "textBreak" });
        else if (item.kind === "toolUse") {
          live.handle.emit({ type: "toolUse", id: item.id, tool: item.tool, title: item.title, detail: item.detail, input: item.input });
        } else if (item.kind === "toolResult") {
          live.handle.emit({ type: "toolResult", id: item.id, output: item.output, failed: item.failed });
        }
      },
      takeInserts: () => {
        if (!current() || !live.inserts.length) return undefined;
        const taken = live.inserts.splice(0);
        for (const item of taken) live.offered.delete(item.id);
        return `${AGY_WORKER_INSERT_NOTE}\n${taken.map((i) => i.text).join("\n\n")}`;
      },
    });
    live.toolRuntime = toolRuntime;

    try {
      const aggregator = await this.services.ensureMcpAggregator();
      if (!current()) { await toolRuntime.dispose(); return; }

      const mcpSession = await aggregator.registerSession({
        sessionId: `agy-worker-${record.id}-${record.run}-${randomUUID().slice(0, 8)}`,
        scope: "worker",
        cwd: realCwd,
        specLocked: () => specLocked,
        builtInTools,
        onBuiltInToolCall: toolRuntime.handler,
        externalServers: buildAgyExternalServerSpecs(this.config),
        requireApprovalFor: (toolName, source) => source !== "builtin" || !isAutoAllowedBotlingTool(toolName),
        checkApproval: (req) =>
          (req.source === "builtin" && isAutoAllowedBotlingTool(req.toolName)) || req.hasSingleUseGrant || fullActive()
            ? "allow"
            : "deny",
      });
      live.mcpSession = mcpSession;

      // CS-02: re-check active after awaiting MCP session registration.
      if (!current()) {
        await mcpSession.revoke().catch(() => {});
        await toolRuntime.dispose().catch(() => {});
        return;
      }

      const proxiedNames = new Set(
        mcpSession.tools.filter((t) => !builtInTools.some((b) => b.name === t.name)).map((t) => t.name),
      );
      const permissionDisposition = createAgyPermissionDisposition({
        worker: true,
        full,
        isFullActive: fullActive,
        isSpecLocked: () => specLocked,
        proxiedToolNames: () => proxiedNames,
      });

      const runtime = this.services.ensureT3Runtime();
      const t3Session = await runtime.openAntigravitySession({
        instanceId: sanitizeProviderInstanceId(`agy-worker-${record.id}`),
        threadId: `worker-${record.id}-${record.run}`,
        providerSessionId: `ps-worker-${record.id}-${record.run}`,
        cwd: realCwd,
        acpHome: workerHome,
        command: this.config.command,
        addDirs: this.config.addDirs,
        model: chosen.model,
        effort: chosen.effort,
        resume: !!record.conversationId,
        ...(record.conversationId ? { initialNativeThreadId: record.conversationId } : {}),
        bypassPermissions: full,
        worker: true,
        specLocked,
        systemPrompt: this.workerPolicy(),
        mcpSession: {
          serverName: "botling",
          endpoint: mcpSession.url,
          authorizationHeader: `Bearer ${mcpSession.token}`,
        },
        permissionDisposition,
        onProcessPid: (pid) => {
          if (!current()) return;
          const started = this.startTime(pid);
          if (started) {
            this.config.processStarted?.(pid);
            live.handle.emit({ type: "process", pid, started });
          }
        },
        onEvent: (ev) => {
          if (!current()) return;
          this.handleProviderEvent(record, live, ev, end);
        },
        onFatal: (error) => {
          end({ how: "error", finalText: null, error: extractFailureText(error), detail: "fatal" });
        },
      });
      live.t3Session = t3Session;

      // CS-02: re-check active after awaiting session open.
      if (!current()) {
        await Promise.allSettled([t3Session.close(), mcpSession.revoke(), toolRuntime.dispose()]);
        return;
      }

      if (record.conversationId && record.conversationId !== t3Session.nativeThreadId) {
        end({ how: "error", finalText: null, error: "Worker changed its saved conversation identity.", detail: "init" });
        return;
      }

      const named = !record.conversationId;
      live.handle.emit({ type: "session", conversationId: t3Session.nativeThreadId });
      if (t3Session.startedModel && t3Session.startedModel !== live.model) {
        live.model = t3Session.startedModel;
        this.sink?.({
          kind: "subagentRuntime",
          id: record.id,
          runtime: { engine: "agy", reasoningEffort: live.effort },
          model: t3Session.startedModel,
        });
      }
      if (named) {
        this.sink?.({
          kind: "subagentExecution",
          id: record.id,
          execution: {
            run: record.run,
            ownerSessionId: this.config.sessionId || record.ownerSessionId || null,
            threadId: t3Session.nativeThreadId,
            turnId: null,
          },
        });
      }

      await t3Session.startTurn({
        text: words,
        messageId: randomUUID(),
        runOrdinal: record.run,
        providerTurnOrdinal: 1,
        model: chosen.model,
        effort: chosen.effort,
        bypassPermissions: full,
      });
    } catch (error) {
      end({ how: "error", finalText: null, error: extractFailureText(error), detail: "start" });
    }
  }

  private handleProviderEvent(
    _record: Readonly<WorkerLedgerRecord>,
    live: T3WorkerRun,
    event: T3ProviderEvent,
    end: (runEnd: RunEnd) => void,
  ): void {
    const turnId = startedAgyTurnId(event, live.t3Session?.providerThread.id, 1);
    if (turnId) live.activeTurnId = turnId;
    const events = live.translator.translateForWorker(event);
    for (const ev of events) {
      if (ev.type === "textDelta" || ev.type === "textWhole") {
        live.sawText = true;
        live.handle.emit(ev);
      } else if (ev.type === "permission") {
        live.approvals.set(ev.nativeId, structuredClone(ev.input));
        live.approvalTitles.set(ev.nativeId, ev.tool);
        live.handle.emit(ev);
      } else if (ev.type === "permissionCancelled") {
        live.approvals.delete(ev.nativeId);
        live.approvalTitles.delete(ev.nativeId);
        live.handle.emit(ev);
      } else if (ev.type === "end") {
        end(ev.end);
      } else {
        live.handle.emit(ev);
      }
    }
  }

  steer(record: Readonly<WorkerLedgerRecord>, words: string): boolean {
    const live = this.runs.get(record.id);
    if (!live || live.ended || !words.trim()) return false;
    const id = randomUUID();
    live.offered.set(id, words);
    live.inserts.push({ id, text: words });
    return true;
  }

  canSteer(id: string): boolean {
    const live = this.runs.get(id);
    return !!live && !live.ended;
  }

  asks(id: string, run: number, nativeId: string, input: Record<string, unknown>): boolean {
    const live = this.runs.get(id);
    const original = live?.approvals.get(nativeId);
    return !!live && !!original && !live.ended && live.handle.run === run && canonicalJson(original) === canonicalJson(input);
  }

  answer(record: Readonly<WorkerLedgerRecord>, nativeId: string, allow: boolean, input: Record<string, unknown>): void {
    const live = this.runs.get(record.id);
    const original = live?.approvals.get(nativeId);
    if (!live || !original || live.ended) return;
    live.approvals.delete(nativeId);
    const title = live.approvalTitles.get(nativeId) ?? "";
    live.approvalTitles.delete(nativeId);
    const tracked = live.translator.consumeApproval(nativeId);
    const approved = allow && canonicalJson(original) === canonicalJson(input);

    if (approved) {
      const botlingName = extractBotlingToolName(tracked?.title ?? title, tracked?.tool ?? "");
      if (botlingName && live.mcpSession && !live.mcpSession.revoked) {
        const toolDef = live.mcpSession.tools.find((t) => t.name === botlingName);
        try {
          const cleaned = stripAgy15ToolMeta(toolDef, original);
          live.mcpSession.grantOnce(botlingName, cleaned);
        } catch {
          // Malformed arguments fail closed; MCP call will not match a grant.
        }
      }
      void live.t3Session?.respondToRuntimeRequest(nativeId, "accept").catch(() => {});
    } else {
      live.translator.markPermissionDenied();
      if (live.mcpSession && !live.mcpSession.revoked) {
        try { live.mcpSession.bumpEpoch(); } catch { /* revoked */ }
      }
      void live.t3Session?.respondToRuntimeRequest(nativeId, "decline").catch(() => {});
    }
  }

  async stop(record: Readonly<WorkerLedgerRecord>): Promise<{ cleaned: boolean }> {
    const live = this.runs.get(record.id);
    if (live) {
      live.ended = true;
      live.approvals.clear();
      live.approvalTitles.clear();
      if (live.mcpSession && !live.mcpSession.revoked) {
        try { live.mcpSession.bumpEpoch(); } catch { /* revoked */ }
      }
      if (live.activeTurnId) {
        await live.t3Session?.interruptTurn(live.activeTurnId, { requestRuntimeRestart: true }).catch(() => {});
      }
    }
    return { cleaned: await this.teardown(record) };
  }

  async cleanup(record: Readonly<WorkerLedgerRecord>): Promise<{ cleaned: boolean }> {
    return { cleaned: await this.teardown(record) };
  }

  private async teardown(record: Readonly<WorkerLedgerRecord>): Promise<boolean> {
    const live = this.runs.get(record.id);
    if (live) {
      const results = await Promise.allSettled([
        live.t3Session?.close(),
        live.mcpSession?.revoke(),
        live.toolRuntime?.dispose(),
      ]);
      if (results.some((r) => r.status === "rejected")) return false;
      live.t3Session = undefined;
      live.mcpSession = undefined;
      live.toolRuntime = undefined;
    }
    if (record.processes.length && !this.gone(record.processes)) return false;
    return true;
  }

  recover(record: Readonly<WorkerLedgerRecord>): RecoverResult | Promise<RecoverResult> {
    const blocked = (): RecoverResult => ({
      state: "blocked",
      reason: record.cleanup === "failed" ? CLEANUP_INCOMPLETE : CRASH_UNVERIFIED,
    });
    if (this.runs.get(record.id)?.t3Session) {
      return this.teardown(record).then((cleaned) => (cleaned ? { state: "clean" } : blocked()));
    }
    return this.gone(record.processes) ? { state: "clean" } : blocked();
  }

  private gone(processes: readonly ProcessIdentity[]): boolean {
    if (!processes.length) return false;
    return processes.every(({ pid, started }) => {
      const current = this.startTime(pid);
      if (current) return current !== started;
      return !groupAlive(pid);
    });
  }

  holds(id: string): boolean {
    const live = this.runs.get(id);
    return !!live?.t3Session && live.ended;
  }

  runtime(record?: Readonly<WorkerLedgerRecord>) {
    const live = record && this.runs.get(record.id);
    if (live) return { reasoningEffort: live.effort, model: live.model };
    const over = this.handoffOverride(record);
    const fallback = this.lastEffort !== undefined
      ? { model: this.lastModel ?? null, effort: this.lastEffort }
      : agyWorkerModelEffort(this.config, record?.engine === "codex" ? "codex" : "agy");
    return { reasoningEffort: over.effort ?? fallback.effort, model: over.model ?? fallback.model };
  }

  async close(): Promise<void> {
    const results = await Promise.allSettled(
      [...this.runs.values()].map(async (live) => {
        live.ended = true;
        live.approvals.clear();
        live.approvalTitles.clear();
        await Promise.all([
          live.t3Session?.close(),
          live.mcpSession?.revoke(),
          live.toolRuntime?.dispose(),
        ]);
        live.t3Session = undefined;
        live.mcpSession = undefined;
        live.toolRuntime = undefined;
      }),
    );
    if (results.some((r) => r.status === "rejected")) throw new Error(CLEANUP_INCOMPLETE);
  }
}
