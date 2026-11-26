// Pure translator mapping upstream ProviderAdapterV2Event streams (AntigravityAdapterV2 / AcpAdapterV2)
// into Botling's exact Head (`CodexItem` / `StreamItem`) and Worker (`WorkerEvent` / `RunEnd`) contracts.
// Zero Effect or t3-providers imports.
import { AGY_CONVERSATION_GONE } from "../agy-acp";
import { AGY_LOCAL_TOOLS } from "../agy-mcp";
import { extractBotlingToolName } from "../agy-worker-policy";
import { recordAgyWindow } from "../../agy-window";
import type { CodexItem } from "../codex";
import { cleanSingleLine, isPlainObject, redactSecrets } from "../mcp-aggregator/canonical";
import { noTokens, totalTokens, type TokenUsage } from "../../usage";
import { classifyRun, type RunEnd, type WorkerEvent } from "../../worker-core";

export interface T3TurnTokenUsage {
  readonly usageScope?: string;
  readonly usageStatus?: "complete" | "partial" | "unavailable" | string;
  readonly hasSubagents?: boolean;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly reasoningTokens?: number;
}

export interface T3ProviderEvent {
  readonly type: string;
  readonly driver?: string;
  readonly threadId?: string;
  readonly providerSession?: Record<string, unknown>;
  readonly providerThread?: {
    readonly id?: string;
    readonly nativeThreadRef?: { readonly nativeId?: string } | null;
    readonly contextUsage?: {
      readonly contextWindow?: number;
      readonly maxTokens?: number;
      readonly usedTokens?: number;
    } | null;
    readonly [key: string]: unknown;
  };
  readonly providerTurn?: {
    readonly id?: string;
    readonly providerThreadId?: string;
    readonly ordinal?: number;
    readonly status?: string;
    readonly turnTokenUsage?: T3TurnTokenUsage | null;
    readonly [key: string]: unknown;
  };
  readonly message?: {
    readonly id?: string;
    readonly role?: string;
    readonly text?: string;
    readonly streaming?: boolean;
    readonly [key: string]: unknown;
  };
  readonly turnItem?: Record<string, unknown>;
  readonly runtimeRequest?: {
    readonly id?: string;
    readonly kind?: string;
    readonly status?: string;
    readonly decision?: string;
    readonly [key: string]: unknown;
  };
  readonly status?: string;
  readonly reason?: string;
  readonly failure?: unknown;
  readonly [key: string]: unknown;
}

/** The adapter assigns the ID when it publishes the running turn. */
export function startedAgyTurnId(event: T3ProviderEvent, providerThreadId: unknown, ordinal: number): string | undefined {
  const turn = event.providerTurn;
  if (event.type === "provider_turn.updated" && turn?.status === "running"
    && typeof providerThreadId === "string" && turn.providerThreadId === providerThreadId
    && turn.ordinal === ordinal) {
    return turn.id;
  }
  return undefined;
}

export interface T3ApprovalMeta {
  readonly tool: string;
  readonly title: string;
  readonly prompt: string;
  readonly input: Record<string, unknown>;
}

export interface TrackedApproval {
  readonly requestId: string;
  readonly nativeId: string;
  readonly tool: string;
  readonly title: string;
  readonly input: Record<string, unknown>;
}

const SECRET_TEXT_RE =
  /\b(?:Bearer\s+\S+|Basic\s+\S+|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|AIza[A-Za-z0-9_-]{12,})\b/gi;
const LOCAL_TOOL_NAMES: ReadonlySet<string> = new Set(AGY_LOCAL_TOOLS.map((t) => t.name));

const nonNegInt = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;

const str = (value: unknown): string => (typeof value === "string" ? value : "");

function safeJson(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Maps upstream `turnTokenUsage` into Botling's `TokenUsage` (uncached input, output, cacheRead, cacheWrite). */
export function mapTurnUsage(usage: T3TurnTokenUsage | null | undefined): TokenUsage | null {
  if (!usage || usage.usageStatus === "unavailable") return null;
  const cacheRead = nonNegInt(usage.cachedInputTokens);
  const cacheWrite = nonNegInt(usage.cacheCreationTokens);
  const rawInput = nonNegInt(usage.inputTokens);
  const input = Math.max(0, rawInput - cacheRead - cacheWrite);
  const rawOutput = nonNegInt(usage.outputTokens);
  const reasoning = nonNegInt(usage.reasoningTokens);
  const output = Math.max(rawOutput, reasoning);
  return { input, output, cacheRead, cacheWrite };
}

function containsConversationGoneCode(value: unknown, depth = 0): boolean {
  if (depth > 4 || value == null) return false;
  if (typeof value === "string") return value.includes("-32002") || value.includes(AGY_CONVERSATION_GONE);
  if (typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  if (Number(obj.code) === -32002) return true;
  if (typeof obj.message === "string" && (obj.message.includes("-32002") || obj.message.includes(AGY_CONVERSATION_GONE))) {
    return true;
  }
  if (typeof obj.detail === "string" && (obj.detail.includes("-32002") || obj.detail.includes(AGY_CONVERSATION_GONE))) {
    return true;
  }
  return containsConversationGoneCode(obj.cause, depth + 1);
}

/** Extracts a single-line, secret-redacted error message, preserving AGY_CONVERSATION_GONE on ACP -32002. */
export function extractFailureText(failure: unknown, fallbackReason = ""): string {
  if (containsConversationGoneCode(failure) || containsConversationGoneCode(fallbackReason)) {
    return AGY_CONVERSATION_GONE;
  }
  let raw = "";
  if (typeof failure === "string") raw = failure;
  else if (failure instanceof Error) raw = failure.message;
  else if (isPlainObject(failure)) {
    raw = str(failure.message) || str(failure.detail) || str(failure.summary) || str(failure.class);
  }
  if (!raw) raw = fallbackReason;
  const redacted = redactSecrets(raw).replace(SECRET_TEXT_RE, "[redacted]");
  const cleaned = cleanSingleLine(redacted, 1_000);
  return cleaned || "Antigravity turn failed.";
}

function extractToolInfo(item: Record<string, unknown>): {
  id: string;
  tool: string;
  title: string;
  detail: string;
  input: Record<string, unknown>;
  output: string;
  failed: boolean;
  terminal: boolean;
} | null {
  const id = str(item.id);
  const type = str(item.type);
  const status = str(item.status);
  if (!id) return null;

  const terminal = status === "completed" || status === "failed" || status === "interrupted";
  const baseFailed = status === "failed" || status === "interrupted";

  switch (type) {
    case "dynamic_tool": {
      const toolName = str(item.toolName) || str(item.title) || "Antigravity tool";
      const title = str(item.title) || toolName;
      const input = isPlainObject(item.input) ? (item.input as Record<string, unknown>) : {};
      const output = safeJson(item.output ?? item.failure);
      return { id, tool: toolName, title, detail: safeJson(input), input, output, failed: baseFailed, terminal };
    }
    case "command_execution": {
      const command = str(item.input);
      const exitCode = typeof item.exitCode === "number" ? item.exitCode : null;
      const failed = baseFailed || item.outputIndicatesFailure === true || (exitCode !== null && exitCode !== 0);
      return {
        id,
        tool: "run_command",
        title: str(item.title) || "Run command",
        detail: command,
        input: { command },
        output: str(item.output) || safeJson(item.failure),
        failed,
        terminal,
      };
    }
    case "file_change": {
      const fileName = str(item.fileName);
      return {
        id,
        tool: "write_file",
        title: str(item.title) || fileName || "Edit file",
        detail: fileName,
        input: fileName ? { path: fileName } : {},
        output: str(item.diffStr) || safeJson(item.changes ?? item.failure),
        failed: baseFailed,
        terminal,
      };
    }
    case "file_search": {
      const pattern = str(item.pattern);
      return {
        id,
        tool: "find_file",
        title: str(item.title) || "Search files",
        detail: pattern,
        input: pattern ? { pattern } : {},
        output: safeJson(item.results ?? item.failure),
        failed: baseFailed,
        terminal,
      };
    }
    case "web_search": {
      const patterns = Array.isArray(item.patterns) ? item.patterns.map((p) => String(p)) : [];
      return {
        id,
        tool: "search_web",
        title: str(item.title) || "Web search",
        detail: patterns.join(", "),
        input: { patterns },
        output: safeJson(item.results ?? item.failure),
        failed: baseFailed,
        terminal,
      };
    }
    default:
      return null;
  }
}

export class AgyEventTranslator {
  private readonly worker: boolean;
  private readonly suppressMirroredLocalTools: boolean;
  private turnText = "";
  private seenMessageText = new Map<string, string>();
  private seenReasoning = new Set<string>();
  private startedTools = new Set<string>();
  private completedTools = new Set<string>();
  private mirroredLocalTools = new Set<string>();
  private failedTools = new Set<string>();
  private approvalMeta = new Map<string, T3ApprovalMeta>();
  private openApprovals = new Map<string, TrackedApproval>();
  private needTextBlock = false;
  private turnFailure: "permission_denied" | "cancelled" | "tool_failed" | undefined;
  private usageEmitted = false;
  private lastWorkerTokens: TokenUsage = noTokens();
  private turnEnded = false;
  private lastError = "";

  constructor(options: { readonly worker: boolean; readonly suppressMirroredLocalTools?: boolean }) {
    this.worker = options.worker;
    this.suppressMirroredLocalTools = options.suppressMirroredLocalTools === true;
  }

  beginTurn(): void {
    this.turnText = "";
    this.seenMessageText.clear();
    this.seenReasoning.clear();
    this.startedTools.clear();
    this.completedTools.clear();
    this.mirroredLocalTools.clear();
    this.failedTools.clear();
    this.approvalMeta.clear();
    this.openApprovals.clear();
    this.needTextBlock = false;
    this.turnFailure = undefined;
    this.usageEmitted = false;
    this.lastWorkerTokens = noTokens();
    this.turnEnded = false;
    this.lastError = "";
  }

  get text(): string { return this.turnText; }
  get hasOpenApprovals(): boolean { return this.openApprovals.size > 0; }
  get failedToolCount(): number { return this.failedTools.size; }
  get isTurnEnded(): boolean { return this.turnEnded; }
  get hasUsageEmitted(): boolean { return this.usageEmitted; }

  markPermissionDenied(): void {
    this.turnFailure = "permission_denied";
  }

  consumeApproval(nativeId: string): TrackedApproval | undefined {
    const found = this.openApprovals.get(nativeId);
    if (found) this.openApprovals.delete(nativeId);
    return found;
  }

  cancelOpenApprovalsForHead(): CodexItem[] {
    const items: CodexItem[] = [];
    for (const approval of this.openApprovals.values()) {
      items.push({ kind: "permissionCancelled", requestId: approval.requestId });
    }
    this.openApprovals.clear();
    return items;
  }

  cancelOpenApprovalsForWorker(): WorkerEvent[] {
    const events: WorkerEvent[] = [];
    for (const approval of this.openApprovals.values()) {
      events.push({ type: "permissionCancelled", nativeId: approval.nativeId });
    }
    this.openApprovals.clear();
    return events;
  }

  private diffAssistantText(messageId: string, fullText: string): string {
    const prev = this.seenMessageText.get(messageId) ?? "";
    if (!fullText || fullText === prev) return "";
    let delta: string;
    if (fullText.startsWith(prev)) {
      delta = fullText.slice(prev.length);
    } else if (fullText.length > prev.length) {
      delta = fullText.slice(prev.length);
    } else {
      return "";
    }
    this.seenMessageText.set(messageId, fullText);
    if (delta) this.turnText += delta;
    return delta;
  }

  private observeWindow(event: T3ProviderEvent): void {
    const pt = event.providerThread;
    if (!pt) return;
    const nativeId = str(pt.nativeThreadRef?.nativeId);
    const size = pt.contextUsage?.contextWindow ?? pt.contextUsage?.maxTokens;
    if (nativeId && typeof size === "number" && Number.isSafeInteger(size) && size > 0) {
      recordAgyWindow(nativeId, size);
    }
  }

  private computeEndHow(status: string): RunEnd["how"] {
    if (status === "interrupted" || status === "cancelled" || this.turnFailure === "cancelled") {
      return "cancelled";
    }
    if (status !== "completed") return "error";
    return this.turnFailure === "permission_denied" && !this.worker ? "error" : "normal";
  }

  translateForHead(event: T3ProviderEvent): CodexItem[] {
    if (event.type === "provider_thread.updated") {
      this.observeWindow(event);
      return [];
    }
    if (this.turnEnded) return [];

    const out: CodexItem[] = [];
    switch (event.type) {
      case "message.updated": {
        const msg = event.message;
        if (!msg || msg.role !== "assistant") return out;
        const id = str(msg.id) || "assistant";
        const delta = this.diffAssistantText(id, str(msg.text));
        if (delta) {
          if (this.needTextBlock) {
            out.push({ kind: "textBlock" });
            this.needTextBlock = false;
          }
          out.push({ kind: "delta", text: delta });
        }
        return out;
      }

      case "turn_item.updated": {
        const item = event.turnItem;
        if (!isPlainObject(item)) return out;
        const type = str(item.type);
        if (type === "assistant_message") {
          const id = str(item.messageId) || str(item.id) || "assistant";
          const delta = this.diffAssistantText(id, str(item.text));
          if (delta) {
            if (this.needTextBlock) {
              out.push({ kind: "textBlock" });
              this.needTextBlock = false;
            }
            out.push({ kind: "delta", text: delta });
          }
          return out;
        }
        if (type === "reasoning") {
          const id = str(item.id);
          const done = item.status === "completed" || item.streaming === false;
          const text = str(item.text).trim();
          if (id && done && text && !this.seenReasoning.has(id)) {
            this.seenReasoning.add(id);
            out.push({ kind: "stepText", text });
          }
          return out;
        }
        if (type === "approval_request") {
          const reqId = str(item.requestId);
          if (reqId) {
            this.approvalMeta.set(reqId, {
              tool: str(item.requestKind) || "Antigravity tool",
              title: str(item.title) || str(item.requestKind) || "Antigravity tool",
              prompt: str(item.prompt) || str(item.reason) || str(item.title),
              input: isPlainObject(item.input) ? (item.input as Record<string, unknown>) : {},
            });
          }
          return out;
        }
        if (type === "error") {
          this.lastError = extractFailureText(item.failure);
          return out;
        }
        const tool = extractToolInfo(item);
        if (!tool) return out;
        const botlingName = extractBotlingToolName(tool.tool, tool.title);
        if (this.suppressMirroredLocalTools && botlingName && LOCAL_TOOL_NAMES.has(botlingName)) {
          this.mirroredLocalTools.add(tool.id);
        }
        if (this.mirroredLocalTools.has(tool.id)) {
          if (tool.terminal && tool.failed) {
            this.turnFailure ??= "tool_failed";
            this.failedTools.add(tool.id);
          }
          return out;
        }
        if (!this.startedTools.has(tool.id)) {
          this.startedTools.add(tool.id);
          this.needTextBlock = true;
          out.push({ kind: "textBlock" });
          out.push({
            kind: "toolUse",
            id: tool.id,
            tool: tool.tool,
            title: tool.title,
            detail: tool.detail,
            input: tool.input,
            parent: null,
          });
        }
        if (tool.terminal && !this.completedTools.has(tool.id)) {
          this.completedTools.add(tool.id);
          if (tool.failed) {
            this.turnFailure ??= "tool_failed";
            this.failedTools.add(tool.id);
          }
          out.push({
            kind: "toolResult",
            id: tool.id,
            output: tool.output,
            failed: tool.failed,
            parent: null,
            launch: null,
          });
        }
        return out;
      }

      case "runtime_request.updated": {
        const req = event.runtimeRequest;
        const nativeId = str(req?.id);
        const status = str(req?.status);
        if (!nativeId) return out;
        const requestId = `t3:${nativeId}`;
        if (status === "pending") {
          if (this.openApprovals.has(nativeId)) return out;
          const meta = this.approvalMeta.get(nativeId);
          const tool = meta?.tool || str(req?.kind) || "Antigravity tool";
          const title = meta?.title || tool;
          const input = meta?.input ?? {};
          const summary = meta?.prompt || (Object.keys(input).length ? `${title}\n${safeJson(input)}` : title);
          this.openApprovals.set(nativeId, { requestId, nativeId, tool, title, input });
          out.push({ kind: "permission", requestId, tool, summary, input });
          return out;
        }
        if (status === "cancelled" || status === "expired") {
          if (this.openApprovals.delete(nativeId)) {
            out.push({ kind: "permissionCancelled", requestId });
          }
          return out;
        }
        if (status === "resolved") {
          this.openApprovals.delete(nativeId);
          if (req?.decision === "decline" || req?.decision === "cancel") {
            this.turnFailure = "permission_denied";
          }
        }
        return out;
      }

      case "provider_turn.updated": {
        if (this.usageEmitted) return out;
        const tokens = mapTurnUsage(event.providerTurn?.turnTokenUsage);
        if (tokens && totalTokens(tokens) > 0) {
          this.usageEmitted = true;
          out.push({ kind: "usage", totalCost: 0, tokens });
        }
        return out;
      }

      case "turn.terminal": {
        this.turnEnded = true;
        out.push(...this.cancelOpenApprovalsForHead());
        const status = str(event.status) || "failed";
        const how = this.computeEndHow(status);
        const error = how === "normal"
          ? ""
          : extractFailureText(event.failure, str(event.reason) || this.lastError || `Antigravity stopped: ${status}`);
        const failedTools = this.failedTools.size;
        const ok = classifyRun({
          end: { how, finalText: null, error, detail: status },
          reply: this.turnText,
          stoppedByApp: false,
          interruptedBy: null,
          requireReply: false,
          failedTools,
          engine: "agy",
        }).status === "done";
        out.push({
          kind: "result",
          ok,
          how,
          failedTools,
          text: this.turnText,
          error: ok ? "" : error,
          subtype: status,
        });
        return out;
      }

      default:
        return out;
    }
  }

  translateForWorker(event: T3ProviderEvent): WorkerEvent[] {
    if (event.type === "provider_thread.updated") {
      this.observeWindow(event);
      return [];
    }
    if (this.turnEnded) return [];

    const out: WorkerEvent[] = [];
    switch (event.type) {
      case "message.updated": {
        const msg = event.message;
        if (!msg || msg.role !== "assistant") return out;
        const id = str(msg.id) || "assistant";
        const delta = this.diffAssistantText(id, str(msg.text));
        if (delta) {
          if (this.needTextBlock) {
            out.push({ type: "textBreak" });
            this.needTextBlock = false;
          }
          out.push({ type: "textDelta", text: delta });
        }
        return out;
      }

      case "turn_item.updated": {
        const item = event.turnItem;
        if (!isPlainObject(item)) return out;
        const type = str(item.type);
        if (type === "assistant_message") {
          const id = str(item.messageId) || str(item.id) || "assistant";
          const delta = this.diffAssistantText(id, str(item.text));
          if (delta) {
            if (this.needTextBlock) {
              out.push({ type: "textBreak" });
              this.needTextBlock = false;
            }
            out.push({ type: "textDelta", text: delta });
          }
          return out;
        }
        if (type === "reasoning") {
          const id = str(item.id);
          const done = item.status === "completed" || item.streaming === false;
          const text = str(item.text).trim();
          if (id && done && text && !this.seenReasoning.has(id)) {
            this.seenReasoning.add(id);
            out.push({ type: "textWhole", text, phase: "commentary" });
          }
          return out;
        }
        if (type === "approval_request") {
          const reqId = str(item.requestId);
          if (reqId) {
            this.approvalMeta.set(reqId, {
              tool: str(item.requestKind) || "Antigravity tool",
              title: str(item.title) || str(item.requestKind) || "Antigravity tool",
              prompt: str(item.prompt) || str(item.reason) || str(item.title),
              input: isPlainObject(item.input) ? (item.input as Record<string, unknown>) : {},
            });
          }
          return out;
        }
        if (type === "error") {
          this.lastError = extractFailureText(item.failure);
          return out;
        }
        const tool = extractToolInfo(item);
        if (!tool) return out;
        const botlingName = extractBotlingToolName(tool.tool, tool.title);
        if (this.suppressMirroredLocalTools && botlingName && LOCAL_TOOL_NAMES.has(botlingName)) {
          this.mirroredLocalTools.add(tool.id);
        }
        if (this.mirroredLocalTools.has(tool.id)) {
          if (tool.terminal && tool.failed) {
            this.turnFailure ??= "tool_failed";
            this.failedTools.add(tool.id);
          }
          return out;
        }
        if (!this.startedTools.has(tool.id)) {
          this.startedTools.add(tool.id);
          this.needTextBlock = true;
          out.push({ type: "textBreak" });
          out.push({
            type: "toolUse",
            id: tool.id,
            tool: tool.tool,
            title: tool.title,
            detail: tool.detail,
            input: tool.input,
          });
        }
        if (tool.terminal && !this.completedTools.has(tool.id)) {
          this.completedTools.add(tool.id);
          if (tool.failed) {
            this.turnFailure ??= "tool_failed";
            this.failedTools.add(tool.id);
          }
          out.push({ type: "toolResult", id: tool.id, output: tool.output, failed: tool.failed });
        }
        return out;
      }

      case "runtime_request.updated": {
        const req = event.runtimeRequest;
        const nativeId = str(req?.id);
        const status = str(req?.status);
        if (!nativeId) return out;
        if (status === "pending") {
          if (this.openApprovals.has(nativeId)) return out;
          const meta = this.approvalMeta.get(nativeId);
          const tool = meta?.tool || str(req?.kind) || "Antigravity tool";
          const title = meta?.title || tool;
          const input = meta?.input ?? {};
          const summary = meta?.prompt || (Object.keys(input).length ? `${title}\n${safeJson(input)}` : title);
          this.openApprovals.set(nativeId, { requestId: `t3:${nativeId}`, nativeId, tool, title, input });
          out.push({ type: "permission", nativeId, tool, summary, input });
          return out;
        }
        if (status === "cancelled" || status === "expired") {
          if (this.openApprovals.delete(nativeId)) {
            out.push({ type: "permissionCancelled", nativeId });
          }
          return out;
        }
        if (status === "resolved") {
          this.openApprovals.delete(nativeId);
          if (req?.decision === "decline" || req?.decision === "cancel") {
            this.turnFailure = "permission_denied";
          }
        }
        return out;
      }

      case "provider_turn.updated": {
        const cumulative = mapTurnUsage(event.providerTurn?.turnTokenUsage);
        if (!cumulative) return out;
        // WorkerEvent invariant: ALWAYS emit positive deltas, NEVER cumulative totals.
        const delta: TokenUsage = {
          input: Math.max(0, cumulative.input - this.lastWorkerTokens.input),
          output: Math.max(0, cumulative.output - this.lastWorkerTokens.output),
          cacheRead: Math.max(0, cumulative.cacheRead - this.lastWorkerTokens.cacheRead),
          cacheWrite: Math.max(0, cumulative.cacheWrite - this.lastWorkerTokens.cacheWrite),
        };
        this.lastWorkerTokens = {
          input: Math.max(this.lastWorkerTokens.input, cumulative.input),
          output: Math.max(this.lastWorkerTokens.output, cumulative.output),
          cacheRead: Math.max(this.lastWorkerTokens.cacheRead, cumulative.cacheRead),
          cacheWrite: Math.max(this.lastWorkerTokens.cacheWrite, cumulative.cacheWrite),
        };
        if (totalTokens(delta) > 0) {
          this.usageEmitted = true;
          out.push({ type: "usage", tokens: delta, cost: 0 });
        }
        return out;
      }

      case "turn.terminal": {
        this.turnEnded = true;
        out.push(...this.cancelOpenApprovalsForWorker());
        const status = str(event.status) || "failed";
        const how = this.computeEndHow(status);
        const error = how === "normal"
          ? null
          : extractFailureText(event.failure, str(event.reason) || this.lastError || `Antigravity stopped: ${status}`);
        out.push({
          type: "end",
          end: { how, finalText: null, error, detail: status },
        });
        return out;
      }

      default:
        return out;
    }
  }
}
