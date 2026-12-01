import type { Command, WireError } from "../../contract";
import type { WorkflowReplyError } from "../../contract/workflow";

type WorkflowCommand = Extract<Command, { type: `workflow.${string}` }>;

export function workflowChatDecision(
  command: Command | undefined,
  chat: { botId: string } | null | undefined,
  inSubagent: boolean,
): "chatChanged" | "unavailable" | "allow" {
  if (!command) return "unavailable";
  if (!chat || inSubagent) return "chatChanged";
  return "botId" in command && command.botId === chat.botId ? "allow" : "chatChanged";
}

export function workflowErrorReason(type: WorkflowCommand["type"], code?: WireError["code"]): WorkflowReplyError {
  if (code === "core_unavailable") return "disconnected";
  if (code === "not_found" && type === "workflow.action") return "reviewUnavailable";
  return "unavailable";
}
