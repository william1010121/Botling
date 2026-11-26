import { randomUUID } from "node:crypto";
import { z } from "zod";
import { isUUID } from "../../store/records";
import { canonicalJson, isPlainObject, type RegisteredMcpSession } from "../mcp-aggregator";
import { COMMAND_STATES, commandEnded, type CommandState, type StreamItem } from "../stream";
import type { T3ProvidersModule } from "./loader";
import type { ClaudeHostedTerminalDisposition } from "../../../../vendor/t3/t3-providers";

const RECEIPT = "__botling_sdk_receipt";
// Observed on Claude Code 2.1.330 with Agent SDK 0.3.321. The SDK types do not promise this key.
const NATIVE_TOOL_USE_ID = "claudecode/toolUseId";
const turnOutput = new Set(["assistant", "user", "stream_event", "result"]);
const denied = { isError: true, content: [{ type: "text", text: "Claude MCP call has no current turn authority." }] };
const listRequest = z.object({ method: z.literal("tools/list") });
const callRequest = z.object({
  method: z.literal("tools/call"),
  params: z.looseObject({ name: z.string(), arguments: z.record(z.string(), z.unknown()).optional() }),
});

export function claudeSdkMcpUserInput(args: Record<string, unknown>) {
  if (!Object.hasOwn(args, RECEIPT)) return args;
  const input = { ...args };
  delete input[RECEIPT];
  return input;
}

// Claude Worker projection only. Undefined means legacy, false means no attempt, null means a native wake.
export const claudeWorkerTerminal: unique symbol = Symbol("Claude Worker terminal");
export type ClaudeWorkerResult = Extract<StreamItem, { kind: "result" }> & {
  [claudeWorkerTerminal]?: string | null | false;
};

export const claudeWorkerCompletion: unique symbol = Symbol("Claude Worker completion");
export type ClaudeWorkerCommand = Extract<StreamItem, { kind: "command" }> & {
  [claudeWorkerCompletion]?: () => boolean;
};

interface Command {
  readonly id: string;
  readonly session: string;
  readonly abort: AbortController;
  readonly projected: Promise<void>;
  readonly project: () => void;
  prompt?: string;
  readonly used: Set<string>;
  readonly receipts: Map<string, { tool: string; toolUseId: string; args: string }>;
  readonly nativeApprovals: Map<string, { tool: string; toolUseId: string; used: boolean }>;
}

interface ResultCommand {
  readonly id: string;
  echoed: boolean;
  taken: boolean;
}

/** One query's authority. The raw CLI stream advances it before the SDK dispatches control callbacks. */
export class ClaudeSdkMcpTurns {
  private readonly offered = new Map<string, "offered" | "queued" | "started">();
  // A consumed UUID remains reserved until this query is revoked.
  private readonly lifecycle = new Map<string, { id: string; state: CommandState } | null>();
  private started?: string;
  // Completion and result can arrive in either order. This receipt does not grant tool authority.
  private resultCommand?: ResultCommand;
  private readonly results = new Map<string, ResultCommand | null | false | true>();
  private readonly prompts = new Set<string>();
  private verifiedSession?: string;
  private active?: Command;
  private revoked = false;

  constructor(
    private readonly requestedSession: string | undefined,
    private readonly onBoundary: () => void,
    private readonly verifyLifecycle = false,
    private readonly workerResults = false,
  ) {}

  get isRevoked() { return this.revoked; }

  offer(id: string) { if (!this.revoked) this.offered.set(id, "offered"); }

  allowsLifecycle(message: Record<string, unknown>) {
    const uuid = message.uuid;
    if (this.revoked || !isUUID(uuid) || !isUUID(message.command_uuid) ||
      !isUUID(message.session_id) || message.session_id.toLowerCase() !== this.requestedSession) return false;
    const event = this.lifecycle.get(uuid.toLowerCase());
    return !!event && event.id === message.command_uuid.toLowerCase() && event.state === message.state;
  }

  /** Match the exact raw event once even if its command result already arrived before projection. */
  takeLifecycle(message: Record<string, unknown>) {
    const uuid = message.uuid;
    if (!isUUID(uuid) || !this.allowsLifecycle(message)) return false;
    this.lifecycle.set(uuid.toLowerCase(), null);
    return true;
  }

  private admitLifecycle(message: Record<string, unknown>, id: string) {
    const uuid = message.uuid;
    const state = message.state as CommandState;
    const phase = this.offered.get(id);
    if (!isUUID(uuid) || !phase ||
      !(COMMAND_STATES as readonly unknown[]).includes(state)) return false;
    const eventId = uuid.toLowerCase();
    if (this.lifecycle.has(eventId)) return false;
    if (state === "queued") {
      if (phase !== "offered") return false;
      this.offered.set(id, "queued");
    } else if (state === "started") {
      if (phase === "started") return false;
      if (this.started) this.offered.delete(this.started);
      this.started = id;
      this.offered.set(id, "started");
    } else if (state === "completed" && phase === "offered") {
      // A command absorbed into the running turn can complete from queued without a separate start.
      return false;
    }
    this.lifecycle.set(eventId, { id, state });
    return true;
  }

  /** Called for an admitted completion. Queued commands without a native start have no result receipt. */
  pendingWorkerTerminal(id: string) {
    const command = this.resultCommand;
    if (!this.verifiedSession || command?.id !== id) return;
    return () => this.resultCommand === command;
  }

  private observeResult(message: Record<string, unknown>) {
    if (!isUUID(message.uuid)) return;
    const id = message.uuid.toLowerCase();
    if (this.results.has(id)) return;
    const echo = Array.isArray(message.user_message_uuids) ? message.user_message_uuids
      : typeof message.user_message_uuid === "string" ? [message.user_message_uuid] : [];
    const command = this.resultCommand;
    if (command && message.resume_reason === undefined &&
      echo.some(value => isUUID(value) && value.toLowerCase() === command.id)) {
      this.results.set(id, command);
      if (!command.echoed) {
        command.echoed = true;
        // Raw output must revoke tool receipts before SDK callbacks. Kit still decides result ownership.
        this.end();
      }
    } else {
      this.results.set(id, command && !command.echoed ? false : null);
    }
  }

  admitsWorkerTerminal(terminal: ClaudeHostedTerminalDisposition) {
    if (this.revoked || !isUUID(terminal.resultUuid)) return false;
    const receipt = this.results.get(terminal.resultUuid.toLowerCase());
    if (terminal.kind === "wake") return receipt === null;
    return "promptUuids" in terminal && !!receipt && receipt !== true && !receipt.taken &&
      terminal.promptUuids.some(uuid => isUUID(uuid) && uuid.toLowerCase() === receipt.id);
  }

  allowsWorkerResult(uuid: unknown) {
    if (!this.workerResults || this.revoked) return true;
    if (!isUUID(uuid)) return false;
    const receipt = this.results.get(uuid.toLowerCase());
    return receipt !== undefined && receipt !== true;
  }

  takeWorkerResult(uuid: unknown, terminal: ClaudeHostedTerminalDisposition | undefined) {
    // Keep current-session diagnostics after revocation. They carry no report authority.
    if (this.revoked) return false;
    if (!isUUID(uuid)) return;
    const id = uuid.toLowerCase();
    const result = this.results.get(id);
    if (result === undefined || result === true) return;
    const admitted = terminal && terminal.resultUuid.toLowerCase() === id && this.admitsWorkerTerminal(terminal);
    this.results.set(id, true);
    if (!terminal || !admitted) return false;
    if (terminal.kind === "wake") return null;
    if (!result || terminal.kind === "steer-abort") return false;
    result.taken = true;
    if (this.resultCommand === result) this.resultCommand = undefined;
    return terminal.kind === "terminal" ? result.id : false;
  }

  observe(message: unknown) {
    if (this.revoked || !isPlainObject(message) || typeof message.type !== "string") return;
    if (message.type === "control_request") {
      this.observeNativeApproval(message);
      return;
    }
    const init = message.type === "system" && message.subtype === "init";
    const lifecycle = message.type === "command_lifecycle";
    const output = turnOutput.has(message.type);
    if (!init && !lifecycle && !output) return;
    const session = isUUID(message.session_id) ? message.session_id.toLowerCase() : undefined;
    const expected = this.verifiedSession ?? this.requestedSession;
    if (!session || (expected && expected !== session) || (output && !this.verifiedSession)) {
      this.revoke();
      return;
    }
    if (init) {
      if (this.active && this.active.session !== session) {
        this.revoke();
        return;
      }
      this.verifiedSession = session;
    }
    if (message.type === "result") {
      if (this.workerResults) this.observeResult(message);
      else this.end();
    }
    if (!lifecycle || !isUUID(message.command_uuid)) return;
    const id = message.command_uuid.toLowerCase();
    if (this.verifyLifecycle && !this.admitLifecycle(message, id)) return;
    if (message.state === "started") {
      this.end();
      if (this.verifyLifecycle || this.offered.delete(id)) {
        if (this.workerResults) this.resultCommand = { id, echoed: false, taken: false };
        let project!: () => void;
        const projected = new Promise<void>(resolve => { project = resolve; });
        this.active = {
          id, session, abort: new AbortController(), project, projected,
          used: new Set(), receipts: new Map(), nativeApprovals: new Map(),
        };
      }
    } else if ((COMMAND_STATES as readonly unknown[]).includes(message.state) && commandEnded(message.state as CommandState)) {
      this.offered.delete(id);
      if (message.state === "cancelled" && this.resultCommand?.id === id) this.resultCommand = undefined;
      if (this.active?.id === id) this.end();
    }
  }

  /** UserPromptSubmit runs before the CLI's init on a fresh query. Bind only; do not grant a call. */
  bindPrompt(input: unknown) {
    const command = this.active;
    if (!command || !isPlainObject(input) || input.hook_event_name !== "UserPromptSubmit" ||
        !this.sameSession(input.session_id, command) || !isUUID(input.prompt_id)) return {};
    if (input.source !== undefined && input.source !== "sdk" && input.source !== "user") {
      this.end();
      return {};
    }
    const prompt = input.prompt_id.toLowerCase();
    if (command.prompt === prompt) return {};
    if (command.prompt || this.prompts.has(prompt)) {
      this.end();
      return {};
    }
    this.prompts.add(prompt);
    command.prompt = prompt;
    return {};
  }

  command() {
    const current = this.active;
    return current?.prompt && this.verifiedSession === current.session && !current.abort.signal.aborted
      ? current : undefined;
  }

  commandProjected(id: string) {
    if (this.active?.id === id) this.active.project();
  }

  private observeNativeApproval(message: Record<string, unknown>) {
    const command = this.command();
    const id = message.request_id;
    const request = message.request;
    if (!command || typeof id !== "string" || !id || !isPlainObject(request) ||
        request.subtype !== "can_use_tool" || typeof request.tool_name !== "string" ||
        typeof request.tool_use_id !== "string" || !request.tool_use_id || command.nativeApprovals.has(id)) return;
    command.nativeApprovals.set(id, { tool: request.tool_name, toolUseId: request.tool_use_id, used: false });
  }

  takeNativeApproval(id: string, tool: string, toolUseId: string | undefined) {
    const command = this.command();
    const request = command?.nativeApprovals.get(id);
    if (!request || request.used || request.tool !== tool || request.toolUseId !== toolUseId) return undefined;
    request.used = true;
    return command;
  }

  issue(tool: string, input: unknown, hookUseId: unknown) {
    const reject = { hookSpecificOutput: {
      hookEventName: "PreToolUse", permissionDecision: "deny",
      permissionDecisionReason: "Botling could not bind this MCP call to a verified Claude prompt.",
    } };
    const command = this.command();
    if (!command || !isPlainObject(input) || input.hook_event_name !== "PreToolUse" ||
        input.tool_name !== tool || !this.sameSession(input.session_id, command) ||
        !isUUID(input.prompt_id) || input.prompt_id.toLowerCase() !== command.prompt ||
        Object.hasOwn(input, "agent_id") ||
        typeof hookUseId !== "string" || hookUseId.length === 0 || input.tool_use_id !== hookUseId ||
        !isPlainObject(input.tool_input) || Object.hasOwn(input.tool_input, RECEIPT) ||
        command.used.has(hookUseId)) return reject;
    const receipt = randomUUID();
    command.used.add(hookUseId);
    command.receipts.set(receipt, { tool, toolUseId: hookUseId, args: canonicalJson(input.tool_input) });
    return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...input.tool_input, [RECEIPT]: receipt } } };
  }

  consume(tool: string, args: Record<string, unknown>, extra: unknown) {
    const command = this.command();
    if (!command || !Object.hasOwn(args, RECEIPT) || !isPlainObject(extra) ||
        !isPlainObject(extra._meta) || !Object.hasOwn(extra._meta, NATIVE_TOOL_USE_ID) ||
        !(extra.signal instanceof AbortSignal) || extra.signal.aborted) return undefined;
    const { [RECEIPT]: receipt, ...input } = args;
    const nativeId = extra._meta[NATIVE_TOOL_USE_ID];
    if (!isUUID(receipt) || typeof nativeId !== "string") return undefined;
    const issued = command.receipts.get(receipt);
    if (!issued || issued.tool !== tool || issued.toolUseId !== nativeId || issued.args !== canonicalJson(input)) return undefined;
    command.receipts.delete(receipt);
    return { command, input, signal: AbortSignal.any([command.abort.signal, extra.signal]) };
  }

  revoke() {
    this.revoked = true;
    this.offered.clear();
    this.lifecycle.clear();
    this.results.clear();
    this.resultCommand = undefined;
    this.prompts.clear();
    this.end();
  }

  private sameSession(session: unknown, command: Command) {
    return isUUID(session) && session.toLowerCase() === command.session;
  }

  private end() {
    const command = this.active;
    this.active = undefined;
    if (!command) return;
    command.receipts.clear();
    command.nativeApprovals.clear();
    command.abort.abort();
    command.project();
    this.onBoundary();
  }
}

export function claudeSdkMcpServers(
  t3: T3ProvidersModule,
  views: Map<string, RegisteredMcpSession>,
  turns: ClaudeSdkMcpTurns,
  current: () => boolean,
) {
  const hooks = [];
  const servers = new Map<string, ReturnType<T3ProvidersModule["createClaudeSdkMcpServer"]>>();
  for (const [server, view] of views) {
    const config = t3.createClaudeSdkMcpServer({ name: server });
    const mcp = config.instance.server;
    const toolNames = new Set(view.tools.map(tool => tool.name));
    mcp.registerCapabilities({ tools: { listChanged: false } });
    mcp.setRequestHandler(listRequest, () => ({ tools: view.revoked ? [] : view.tools }));
    mcp.setRequestHandler(callRequest, async (request, extra) => {
      try {
        const parsed = callRequest.parse(request);
        const { name, arguments: args } = parsed.params;
        if (!current() || view.revoked || !toolNames.has(name) || !args) return denied;
        const call = turns.consume(`mcp__${server}__${name}`, args, extra);
        if (!call || call.signal.aborted) return denied;
        // Local-only views share the aggregator's scope, approvals, spec checks and upstream trust.
        const result = await view.callTool(name, call.input, view.epoch, call.signal);
        if (!current() || turns.command() !== call.command || call.signal.aborted) return denied;
        return result ?? denied;
      } catch { return denied; }
    });
    for (const tool of view.tools) {
      const name = `mcp__${server}__${tool.name}`;
      hooks.push({
        matcher: `^${name.replace(/[.*+?^$${}()|[\]\\]/g, "\\$&")}$`,
        hooks: [async (input: unknown, toolUseId: unknown) => current() ? turns.issue(name, input, toolUseId) : {}],
      });
    }
    servers.set(server, config);
  }
  return { servers: Object.fromEntries(servers), hooks };
}
