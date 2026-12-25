// What an outbox item and a worker's steps come to, in the gateway's words (daemon-port.ts). No state.
import type { OutboxItem } from "../fe-link";
import { slotKey } from "../protocol";
import { actionOf, actionPrint } from "./action";
import type { DaemonFinal as Final, OutboxRecord } from "./daemon-types";

export const NO_UPLOADS = "This computer's Botling is too old to take pictures (update the app)";

export function recordOf(item: OutboxItem): OutboxRecord {
  const action = actionOf(item.cmd);
  return {
    slot: slotKey(item.slot), movedFrom: item.movedFrom ? slotKey(item.movedFrom) : null,
    print: action ? actionPrint(action) : null, outcome: item.outcome ? finalOf(item) : null, createdAt: item.createdAt, n: item.slot.n,
  };
}

export function finalOf(item: OutboxItem): Final {
  const outcome = item.outcome!;
  const answers = item.cmd.type === "chat.answer" || item.cmd.type === "chat.choose";
  if (outcome.kind === "applied") {
    // Words or a pick the core did not take (the question closed meanwhile): not done, so they are not lost.
    if (answers && (outcome.result as { accepted?: unknown } | undefined)?.accepted === false) {
      return { state: "failed", error: { code: "already_answered", message: "This question was already answered." } };
    }
    const result = outcome.result as { messageId?: unknown } | undefined;
    // chat.send's result names the reply line (server/intents/handlers.ts); the user's own line carries the slot.
    return { state: "done", ...(item.cmd.type === "chat.send" && typeof result?.messageId === "string" ? { replyId: result.messageId } : {}) };
  }
  // A stop for a turn that ended is refused `changed`: nothing is wrong, there was nothing left to stop.
  if (outcome.kind === "refused" && item.cmd.type === "turn.stop" && outcome.reason === "changed") return { state: "failed", error: { code: "finished", message: "That reply already finished." } };
  // Answered on the computer or by another device first.
  if (answers && outcome.kind === "refused" && outcome.reason === "changed" && outcome.detail?.endsWith("is closed")) return { state: "failed",
    error: { code: "already_answered", message: "This question was already answered." } };
  if (item.cmd.type === "chat.choose" && outcome.kind === "skipped") return { state: "failed",
    error: { code: "unavailable", message: "Botling did not answer in time; it will not be sent again. See the card in the chat." } };
  if (item.unsendable === NO_UPLOADS) return { state: "failed", error: { code: "uploads_unsupported", message: `${NO_UPLOADS}; nothing was sent.` } };
  if (outcome.kind === "refused") return { state: "failed", error: { code: "forbidden", message: (outcome.detail ?? `Refused (${outcome.reason}).`).slice(0, 400) } };
  return { state: "failed", error: { code: "unavailable", message: `Not done (${outcome.kind}).` } };
}

/** A worker's last step of its own: the newest step that is not the owner's words still queued for it (null: none). */
export function lastOwnStep(steps: ReadonlyArray<{ title: string; queued?: boolean }>): string | null {
  for (let i = steps.length - 1; i >= 0; i--) if (!steps[i]!.queued) return steps[i]!.title;
  return null;
}
