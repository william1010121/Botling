// Remote v1 (docs/remote-v1.md): the three actions a device may take, as the gateway hands them to botlingd, and their
// print: a hash of exactly what goes out (op, bot, line, words or picks). The journal keeps the print beside the device's
// key before the action goes out, and botlingd's outbox keeps the command, so a restarted agent can tie an action it began
// to the outbox slot that carries it even when it stopped before writing that slot down (`RemoteGateway.reconcile`).
import { createHash } from "node:crypto";
import type { Command } from "../contract";

export type RemoteAction =
  | { op: "chat.send"; botId: string; text: string }
  | { op: "chat.choose"; botId: string; messageId: string; index: number }
  /** One list of ticked options per question, in order. */
  | { op: "chat.answer"; botId: string; messageId: string; picks: number[][] };

export function actionPrint(action: RemoteAction): string {
  const what = action.op === "chat.send" ? action.text : action.op === "chat.choose" ? action.index : action.picks;
  const messageId = action.op === "chat.send" ? "" : action.messageId;
  return createHash("sha256").update(JSON.stringify([action.op, action.botId, messageId, what])).digest("base64url");
}

/** The botlingd command for an action. */
export function commandOf(action: RemoteAction): Command {
  switch (action.op) {
    case "chat.send": return { type: "chat.send", botId: action.botId, text: action.text };
    case "chat.choose": return { type: "chat.choose", botId: action.botId, messageId: action.messageId, index: action.index };
    case "chat.answer": return { type: "chat.answer", botId: action.botId, messageId: action.messageId, text: "", picks: action.picks.map((options) => ({ options })) };
  }
}

/** The action an outbox command carries (null for anything this agent does not send). */
export function actionOf(cmd: Command): RemoteAction | null {
  switch (cmd.type) {
    case "chat.send": return { op: "chat.send", botId: cmd.botId, text: cmd.text };
    case "chat.choose": return { op: "chat.choose", botId: cmd.botId, messageId: cmd.messageId, index: cmd.index };
    case "chat.answer": return cmd.picks ? { op: "chat.answer", botId: cmd.botId, messageId: cmd.messageId, picks: cmd.picks.map((pick) => [...pick.options]) } : null;
    default: return null;
  }
}
