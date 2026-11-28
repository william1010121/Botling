import { ContractId } from "./editor-card";
import type { SourceChat } from "../../../Web/src/types";

export const isPreviewRequest = (id: unknown): id is string =>
  typeof id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);

/** A worker chat is displayed as botId/workerId, with the worker id also carried separately. */
function isSourceChat(value: unknown): value is SourceChat {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !Object.hasOwn(value, "botId") || !Object.hasOwn(value, "subagentId") || Object.keys(value).length !== 2) return false;
  const { botId, subagentId } = value as Record<string, unknown>;
  if (subagentId === null) return ContractId.safeParse(botId).success;
  if (typeof subagentId !== "string" || !subagentId || subagentId.length > 200 ||
      typeof botId !== "string" || !botId.endsWith("/" + subagentId)) return false;
  return ContractId.safeParse(botId.slice(0, -subagentId.length - 1)).success;
}

/** Legacy card commands omit both fields. A preview carries both, even on the iframe transport. */
export function validCardPreviewFields(action: Record<string, unknown>): boolean {
  const hasRequest = Object.hasOwn(action, "previewRequest");
  const hasSource = Object.hasOwn(action, "sourceChat");
  if (!hasRequest && !hasSource) return true;
  return hasRequest && hasSource && isPreviewRequest(action.previewRequest) && isSourceChat(action.sourceChat);
}
