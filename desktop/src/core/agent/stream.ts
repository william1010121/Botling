// Reading `claude --output-format stream-json` line by line, for the long-lived head: what each
// line means (text, a tool call and its result, a permission request, the end of a turn), as
// plain items. Ported from the Swift app's `StreamEvent` (activity titles, permission summaries).

import { estimateContentTokens, type RequestEvent } from "../token-speed";
import { claudeRateLimits, claudeUsage, type RateLimits, type TokenUsage } from "../usage";

import type { RunEnd, WaitingOn } from "../worker-core/events";
import type { SubagentRuntime, SubagentExecution, PreviousRunEnd } from "../subagents";
import { scheduleResult, type ScheduleResult } from "../session-schedules";
import { isConnectionLoss } from "../network-resume";
import { passingApiError } from "../api-retry";
import { z } from "zod";

/** A queued message's states on claude's stdout (`command_lifecycle`): the last four are its end. */
export const COMMAND_STATES = ["queued", "started", "completed", "cancelled", "discarded", "refused"] as const;
export type CommandState = (typeof COMMAND_STATES)[number];
/** The message is done with: it will get no turn (more) of its own. */
export const commandEnded = (state: CommandState): boolean => state !== "queued" && state !== "started";

export type StreamItem =
  | { kind: "scheduleResult"; id: string; result: ScheduleResult; parent: string | null }
  /** `model`: the model the conversation runs on, where the engine names it (Antigravity's ACP). */
  | { kind: "init"; sessionId: string; model?: string }
  /** A piece of the reply's text (`--include-partial-messages`). */
  | { kind: "delta"; text: string }
  /** A new text block started (after a tool call): the next text is a new paragraph. */
  | { kind: "textBlock" }
  /** A whole assistant message's text (used only when no deltas came). */
  | { kind: "assistantText"; text: string; apiError?: true }
  | { kind: "toolUse"; id: string; tool: string; title: string; detail: string; parent: string | null; input: Record<string, unknown> }
  /** What a tool call gave back; `parent`: a subagent's call. `launch`: an Agent call's structured result. */
  | { kind: "toolResult"; id: string; output: string; failed: boolean; parent: string | null; launch: Launch | null }
  /** Words a subagent said (its own assistant text). */
  | { kind: "subagentText"; parent: string; text: string }
  /** Words put into a worker's run under way (a steer): `from` is "owner" or "coordinator". */
  | { kind: "subagentUser"; parent: string; text: string; from: string }
  /** claude started a subagent (`task_started`, local_agent): it may run on in the background. */
  | { kind: "subagentStarted"; id: string; description: string; type: string | null; prompt: string; background: boolean; agentID?: string; group?: string; execution?: SubagentExecution; interruptedRun?: number; previousRunEnd?: PreviousRunEnd }
  | { kind: "subagentExecution"; id: string; execution: SubagentExecution }
  | { kind: "subagentRuntime"; id: string; runtime: SubagentRuntime; model?: string }
  | { kind: "subagentOutput"; id: string; counter: string; tokens: number }
  /**
   * A shell command went on in the background (`task_started`, `local_bash`, backgrounded; a Monitor running
   * a command is one too, told apart by its call's tool), or a Monitor on a socket or MCP server (`monitor_ws`,
   * `monitor_mcp`: `monitor` true). It ends with a `task_notification` (`subagentEnded` with this id).
   */
  | { kind: "backgroundStarted"; id: string; description: string; monitor: boolean }
  /** A shell command runs in the foreground under a task (`task_started`, after about 3 s): it can be moved to the background. */
  | { kind: "shellStarted"; id: string; taskId: string; description: string }
  /** A foreground command went on in the background (`task_updated`, which names only its task). */
  | { kind: "shellMoved"; taskId: string }
  /** claude retries the API with no answer from it (`api_retry` with no HTTP status): the network may be gone (1.x's `connectionTrouble`). */
  | { kind: "connectionTrouble" }
  /** claude gave up on the API with no answer from it (1.x's `connectionLost`); `parent`: a subagent's line. */
  | { kind: "connectionLost"; parent: string | null }
  /** A subagent ended (`task_notification`): its status and report. */
  | { kind: "subagentEnded"; id: string; status: string; summary: string | null }
  /** A notification that is not a report: the subagent waits on its own background work. */
  | { kind: "subagentWaiting"; id: string }
  /** A worker's run whose words are not delivered yet, and what they wait for (null: delivered). */
  | { kind: "subagentWaitingOn"; id: string; on: WaitingOn | null }
  /** A tool approval. Codex's workerId makes its lifetime independent of the coordinator turn. */
  /**
   * `safetyCheck`: why Claude Code's own safety check asks, even with permissions bypassed; `noAlways`: no always rule may cover it.
   * `fullPermission`: the asking process runs with permissions bypassed (ClaudeHead adds it to a safety check).
   */
  | { kind: "permission"; requestId: string; tool: string; summary: string; input: Record<string, unknown>; workerId?: string; safetyCheck?: string; noAlways?: boolean; fullPermission?: boolean }
  | { kind: "permissionCancelled"; requestId: string }
  /**
   * Auto mode's classifier blocked a call (1.x's `PermissionDenial`): the `permission_denied` frame
   * (`confirmed` false: it names the tool and reason) or the failed tool result that says it was a block.
   */
  | { kind: "permissionDenied"; toolUseId: string; tool: string | null; reason: string; confirmed: boolean }
  /** A control request the app does not handle: answer it with an error so claude does not wait. */
  | { kind: "unsupportedRequest"; requestId: string; subtype: string }
  | { kind: "controlResponse"; requestId: string }
  /** A message sent with a `uuid` (`command_lifecycle`): read into claude's queue, or its own turn starts. */
  | { kind: "command"; id: string; state: CommandState }
  /**
   * The turn ended. `how`: how the engine says it ended (worker-core classifyRun reads it); `failedTools`: failed tool
   * results in the turn, for engines that count them. `ok` stays for callers not on classifyRun yet.
   */
  | { kind: "result"; ok: boolean; text: string; error: string; subtype: string; how?: RunEnd["how"]; failedTools?: number;
      /** A failed turn's API error that passes (api-retry.ts: a Cloudflare block, an overload, a 5xx): worth trying again. */
      apiPassing?: boolean;
      /**
       * No turn ran for it: claude ends a task notification it read on `--resume` with an empty success before it starts
       * the message it was sent (2.1.358). It ends no run and no turn.
       */
      noTurn?: boolean }
  /** The session's cost so far (dollars; Codex: 0) and this turn's tokens (Phase 5c, 1.x's `.usage`). */
  | { kind: "usage"; totalCost: number; tokens: TokenUsage }
  /** One finished model request (the shared token-speed definition): scope null is the head turn, a string a subagent. */
  | { kind: "request"; request: RequestEvent }
  /** The subscription's limits as the CLI last reported them (`.rateLimits`, `.codexRateLimits`). */
  | { kind: "rateLimits"; engine: "claude" | "codex"; limits: RateLimits };

/** An Agent call's structured result (`LaunchResult`): its agentId, and whether it went on in the background. */
export interface Launch { agentId: string | null; background: boolean; outputFile?: string }

function launchOf(value: unknown): Launch | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  const text = (key: string) => (typeof object[key] === "string" && object[key] ? (object[key] as string) : null);
  const agentId = text("agentId");
  const background = object.status === "async_launched" || object.isAsync === true || text("backgroundTaskId") !== null;
  const outputFile = text("backgroundOutputPath") ?? text("outputFile") ?? text("output_file") ?? text("outputPath");
  return agentId || background || outputFile ? { agentId, background, ...(outputFile ? { outputFile } : {}) } : null;
}

/** `StreamEvent.isStillWaiting`: claude's words for a subagent that has not reported yet. */
const stillWaiting = (summary: string) => summary.endsWith("is waiting on its own background work");

const LONGEST = 4_000;
const cut = (text: string, limit = LONGEST) => (text.length > limit ? `${text.slice(0, limit)}…` : text);

/** "Run swift build", "Edit template.html" (StreamEvent.activity). */
export function activity(tool: string, input: Record<string, unknown>): string {
  const verbs: Record<string, string> = {
    Read: "Read", Write: "Write", Edit: "Edit", Bash: "Run", Glob: "Find files", Grep: "Search",
    WebSearch: "Search", WebFetch: "Open page", Task: "Delegate", Agent: "Delegate",
  };
  const verb = verbs[tool] ?? tool;
  let target: string | null = null;
  if (typeof input.file_path === "string") target = input.file_path.split(/[\\/]/).pop() ?? input.file_path;
  else {
    for (const key of ["command", "pattern", "query", "url", "description"]) {
      const value = input[key];
      if (typeof value === "string" && value) {
        const line = value.split(/\r?\n/)[0]!;
        target = line.length > 60 ? `${line.slice(0, 60)}…` : line;
        break;
      }
    }
  }
  return target ? `${verb} ${target}` : verb;
}

/** What the user is asked to allow: what will actually run, in full (StreamEvent.permissionSummary). */
export function permissionSummary(tool: string, input: Record<string, unknown>, description?: string): string {
  if (typeof input.command === "string") {
    const command = input.command;
    return command.length > 2_000 ? `${command.slice(0, 2_000)}\n… (${command.length} characters in all)` : command;
  }
  for (const key of ["file_path", "notebook_path", "path", "url"]) {
    const value = input[key];
    if (typeof value === "string" && value) return value;
  }
  if (description) return description.length > 300 ? `${description.slice(0, 300)}…` : description;
  const json = JSON.stringify(input, Object.keys(input).sort());
  return json.length > 600 ? `${json.slice(0, 600)}…` : json;
}

function detail(tool: string, input: Record<string, unknown>): string {
  for (const key of ["command", "file_path", "pattern", "query", "url", "prompt", "description"]) {
    const value = input[key];
    if (typeof value === "string" && value) return cut(value);
  }
  return cut(JSON.stringify(input));
}

const CLASSIFIER_PREFIX = "Permission for this action was denied by the Claude Code auto mode classifier.";

/** The classifier's reason ("[Irreversible Local Destruction] …"), "" when it gives none, null when the text is not its block (`ClassifierDenialText`). */
export function classifierReason(text: string): string | null {
  const message = text.startsWith("Error: ") ? text.slice(7) : text;
  if (!message.startsWith(CLASSIFIER_PREFIX)) return null;
  let rest = message.slice(CLASSIFIER_PREFIX.length).trimStart();
  if (!rest.startsWith("Reason: ")) return "";
  rest = rest.slice(8);
  const end = [rest.indexOf(" If you have other tasks"), rest.indexOf("\n")].filter((i) => i >= 0);
  if (end.length) rest = rest.slice(0, Math.min(...end));
  rest = rest.trim();
  return rest.endsWith(".") ? rest.slice(0, -1) : rest;
}

/**
 * A failed tool result that is the classifier's block (`StreamEvent.classifierDenial`): claude says so in
 * `tool_result_meta` (`non_execution_kind` "automode-blocked") on the bot's own results; a subagent's
 * carry no kind, and older claude no meta: only the words tell then.
 */
function classifierDenial(id: string, output: string, parent: string | null, meta: unknown): StreamItem | null {
  const reason = classifierReason(output);
  if (parent === null && Array.isArray(meta)) {
    const kind = meta.find((entry) => entry && typeof entry === "object" && entry.id === id)?.non_execution_kind;
    return kind === "automode-blocked" ? { kind: "permissionDenied", toolUseId: id, tool: null, reason: reason ?? "", confirmed: true } : null;
  }
  return reason === null ? null : { kind: "permissionDenied", toolUseId: id, tool: null, reason, confirmed: true };
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part === "object" && (part as { type?: string }).type === "text" ? String((part as { text?: unknown }).text ?? "") : "")).join("");
  }
  return "";
}

const ShellTask = z.object({ tool_use_id: z.string(), task_id: z.string() });
const MovedTask = ShellTask.pick({ task_id: true });

/** The items one stream-json line stands for (none for a line that is not JSON). */
export function parseLine(line: string): StreamItem[] {
  let message: any;
  try {
    message = JSON.parse(line);
  } catch {
    return []; // A warning on stdout: ignored, as the Swift side does.
  }
  if (!message || typeof message !== "object") return [];
  switch (message.type) {
    case "system":
      if (message.subtype === "init") return typeof message.session_id === "string" ? [{ kind: "init", sessionId: message.session_id }] : [];
      if (message.subtype === "task_started") {
        // Background shell commands and Monitors start tasks too; only agents are subagents.
        const type = typeof message.task_type === "string" ? message.task_type : null;
        const description = typeof message.description === "string" ? message.description : "";
        if (type === "local_bash" && message.is_backgrounded === true && typeof message.tool_use_id === "string") {
          return [{ kind: "backgroundStarted", id: message.tool_use_id, description, monitor: false }];
        }
        const shell = type === "local_bash" && message.is_backgrounded === false ? ShellTask.safeParse(message).data : undefined;
        if (shell) return [{ kind: "shellStarted", id: shell.tool_use_id, taskId: shell.task_id, description }];
        // A Monitor on a socket or an MCP server (not claude's own ambient sockets).
        if ((type === "monitor_ws" || type === "monitor_mcp") && message.ambient !== true && typeof message.tool_use_id === "string") {
          return [{ kind: "backgroundStarted", id: message.tool_use_id, description, monitor: true }];
        }
        if (typeof message.tool_use_id !== "string" || !(type === "local_agent" || (type === null && message.subagent_type != null))) return [];
        return [{
          kind: "subagentStarted", id: message.tool_use_id,
          description: typeof message.description === "string" ? message.description : "",
          type: typeof message.subagent_type === "string" ? message.subagent_type : null,
          prompt: typeof message.prompt === "string" ? message.prompt : "",
          background: message.is_backgrounded === true,
          ...(typeof message.task_id === "string" ? {agentID:message.task_id} : {}),
        }];
      }
      if (message.subtype === "task_updated") {
        const moved = message.patch?.is_backgrounded === true ? MovedTask.safeParse(message).data : undefined;
        return moved ? [{ kind: "shellMoved", taskId: moved.task_id }] : [];
      }
      if (message.subtype === "permission_denied") {
        // Only the classifier's; deny rules, modes and safety checks stand. The tool result after it says whether it was a block.
        if (message.decision_reason_type !== "classifier" || typeof message.tool_use_id !== "string" || typeof message.tool_name !== "string") return [];
        const given = typeof message.decision_reason === "string" ? message.decision_reason.trim() : "";
        const reason = given || (classifierReason(typeof message.message === "string" ? message.message : "") ?? "");
        return [{ kind: "permissionDenied", toolUseId: message.tool_use_id, tool: message.tool_name, reason, confirmed: false }];
      }
      if (message.subtype === "api_retry") {
        // An HTTP status means the API answered (overloaded, rate limit): not the network.
        if (message.error_status !== undefined && message.error_status !== null) return [];
        const error = message.error;
        return error === undefined || error === null || error === "unknown" || error === "connection_error" ? [{ kind: "connectionTrouble" }] : [];
      }
      if (message.subtype === "task_notification") {
        const id = typeof message.tool_use_id === "string" ? message.tool_use_id : typeof message.task_id === "string" ? message.task_id : null;
        if (!id) return [];
        const status = typeof message.status === "string" ? message.status : "completed";
        const report = typeof message.handback_report?.text === "string" && message.handback_report.text ? message.handback_report.text : null;
        const summary = report ?? (typeof message.summary === "string" ? message.summary : null);
        if (status === "completed" && message.handback == null && summary !== null && stillWaiting(summary)) return [{ kind: "subagentWaiting", id }];
        return [{ kind: "subagentEnded", id, status, summary }];
      }
      return [];
    case "stream_event": {
      // Partial chunks of the main conversation only; a subagent's words are not the reply.
      if (message.parent_tool_use_id) return [];
      const event = message.event;
      if (event?.type === "content_block_delta" && event.delta?.type === "text_delta") {
        const text = String(event.delta.text ?? "");
        return text ? [{ kind: "delta", text }] : [];
      }
      if (event?.type === "content_block_start" && event.content_block?.type === "text") return [{ kind: "textBlock" }];
      return [];
    }
    case "assistant": {
      const parent = typeof message.parent_tool_use_id === "string" ? message.parent_tool_use_id : null;
      const content: any[] = Array.isArray(message.message?.content) ? message.message.content : [];
      const items: StreamItem[] = isConnectionLoss(message) ? [{ kind: "connectionLost", parent }] : [];
      if (parent) {
        const model = message.message?.model;
        if (typeof model === "string" && model && !model.startsWith("<")) items.push({ kind: "subagentRuntime", id: parent, runtime: { engine: "claude" }, model });
        const reported = message.message?.usage?.output_tokens;
        // The line's own count is stale (from when its block began); the content's size is the floor.
        const tokens = typeof reported === "number" && Number.isSafeInteger(reported) && reported >= 0 ? Math.max(reported, estimateContentTokens(content)) : reported;
        const id = message.message?.id;
        if (typeof id === "string" && id && typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0) {
          items.push({ kind: "subagentOutput", id: parent, counter: `message:${id}`, tokens });
        }
      }
      for (const block of content) {
        if (block?.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
          const input = block.input && typeof block.input === "object" ? block.input : {};
          items.push({ kind: "toolUse", id: block.id, tool: block.name, title: activity(block.name, input), detail: detail(block.name, input), parent, input });
        }
      }
      const text = content.filter((part) => part?.type === "text").map((part) => String(part.text ?? "")).join("");
      // claude's words for an API error that passes are no reply: the app says it its own way (api-retry.ts).
      const apiError = message.is_api_error_message === true;
      if (apiError && passingApiError(typeof message.api_error_status === "number" ? message.api_error_status : null, text)) return items;
      if (text && !parent) items.push(apiError ? { kind: "assistantText", text, apiError } : { kind: "assistantText", text });
      if (text.trim() && parent) items.push({ kind: "subagentText", parent, text });
      return items;
    }
    case "user": {
      const parent = typeof message.parent_tool_use_id === "string" ? message.parent_tool_use_id : null;
      const content: any[] = Array.isArray(message.message?.content) ? message.message.content : [];
      return content
        .filter((part) => part?.type === "tool_result" && typeof part.tool_use_id === "string")
        .flatMap((part): StreamItem[] => {
          const failed = part.is_error === true;
          const output = resultText(part.content);
          const items: StreamItem[] = [{ kind: "toolResult" as const, id: part.tool_use_id, output: cut(output), failed, parent, launch: failed ? null : launchOf(message.tool_use_result) }];
          const schedule = !failed ? scheduleResult(message.tool_use_result) : null;
          if (schedule) items.unshift({ kind: "scheduleResult", id: part.tool_use_id, result: schedule, parent });
          const denial = failed ? classifierDenial(part.tool_use_id, output, parent, message.tool_result_meta) : null;
          if (denial) items.push(denial);
          return items;
        });
    }
    case "control_request": {
      const requestId = message.request_id;
      const request = message.request;
      if (typeof requestId !== "string" || !request) return [];
      if (request.subtype === "can_use_tool" && typeof request.tool_name === "string") {
        const input = request.input && typeof request.input === "object" ? request.input : {};
        const safety = request.decision_reason_type === "safetyCheck" ? String(request.decision_reason ?? "").slice(0, 1_000) : "";
        return [{ kind: "permission", requestId, tool: request.tool_name, summary: permissionSummary(request.tool_name, input, request.description), input,
          ...(safety ? { safetyCheck: safety } : {}), ...(request.suppress_always_allow_rule === true ? { noAlways: true } : {}) }];
      }
      return [{ kind: "unsupportedRequest", requestId, subtype: String(request.subtype ?? "") }];
    }
    case "command_lifecycle": {
      // A message sent with a `uuid`: queued when claude reads it, started when its turn begins (StreamEvent.swift), then one
      // end. A message claude takes into the turn under way ("absorbed_mid_turn") may get no "started", only its end, which
      // comes before that turn's result (claude 2.1.318's command_lifecycle).
      const id = typeof message.command_uuid === "string" ? message.command_uuid.toLowerCase() : null;
      const state = (COMMAND_STATES as readonly unknown[]).includes(message.state) ? message.state as CommandState : null;
      return id && state ? [{ kind: "command", id, state }] : [];
    }
    case "control_cancel_request":
      return typeof message.request_id === "string" ? [{ kind: "permissionCancelled", requestId: message.request_id }] : [];
    case "control_response": {
      const requestId = message.response?.request_id;
      return typeof requestId === "string" ? [{ kind: "controlResponse", requestId }] : [];
    }
    case "rate_limit_event": {
      const limits = claudeRateLimits(message);
      return limits ? [{ kind: "rateLimits", engine: "claude", limits }] : [];
    }
    case "result": {
      const usage = claudeUsage(message);
      const failed = message.is_error === true || (typeof message.subtype === "string" && message.subtype !== "success");
      const text = typeof message.result === "string" ? message.result : "";
      const error = failed ? String(message.result ?? message.subtype ?? "The agent reported an error.").slice(0, 2_000) : "";
      const passing = failed && passingApiError(typeof message.api_error_status === "number" ? message.api_error_status : null, error);
      const noTurn = !failed && !text && message.num_turns === 0 && message.origin?.kind === "task-notification";
      return [...(usage ? [{ kind: "usage" as const, ...usage }] : []), {
        kind: "result" as const, ok: !failed, how: failed ? "error" as const : "normal" as const, text, subtype: String(message.subtype ?? ""),
        error, ...(passing ? { apiPassing: true } : {}), ...(noTurn ? { noTurn: true } : {}),
      }];
    }
    default:
      return [];
  }
}

// The head's reply text moved to the shared worker core with the workers' own text blocks (worker-core/text.ts).
export { ReplyText } from "../worker-core/text";
