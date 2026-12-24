// Remote v1 (docs/remote-v1.md): the four actions a device may take, as the gateway hands them to botlingd, and their
// print: a hash of exactly what goes out (op, bot, line or turn, words or picks). The journal keeps the print beside the device's
// key before the action goes out, and botlingd's outbox keeps the command, so a restarted agent can tie an action it began
// to the outbox slot that carries it even when it stopped before writing that slot down (`RemoteGateway.reconcile`).
import { createHash } from "node:crypto";
import type { Command, UploadRef } from "../contract";

export type RemoteAction =
  /** `uploads`: botlingd's upload ids (the content's hash and the device, uploads.ts), so the print covers the bytes. */
  | { op: "chat.send"; botId: string; text: string; uploads?: UploadRef[]; to?: Extract<Command, { type: "chat.send" }>["to"] }
  | { op: "chat.choose"; botId: string; messageId: string; index: number }
  /** One list of ticked options per question, in order; `others`: the own words of a question that ticked none. */
  | { op: "chat.answer"; botId: string; messageId: string; picks: number[][]; others?: Array<string | null> }
  /** A choice answered in the user's own words instead of a button. */
  | { op: "chat.answer"; botId: string; messageId: string; text: string }
  | { op: "turn.stop"; botId: string; turnId: string };

/** What a print covers besides the op and the bot (kept as it was for the earlier actions: a journal outlives an update). */
function printed(action: RemoteAction): [string, unknown] {
  switch (action.op) {
    case "chat.send": {
      const to = action.to ? { to: action.to } : {};
      if (action.uploads?.length) return ["", { text: action.text, uploads: action.uploads.map((upload) => [upload.uploadId, upload.name]), ...to }];
      return ["", action.to ? { text: action.text, ...to } : action.text];
    }
    case "chat.choose": return [action.messageId, action.index];
    case "chat.answer": return [action.messageId, "text" in action ? { text: action.text } : action.others ? { picks: action.picks, others: action.others } : action.picks];
    case "turn.stop": return ["", action.turnId];
  }
}

export function actionPrint(action: RemoteAction): string {
  const [line, what] = printed(action);
  return createHash("sha256").update(JSON.stringify([action.op, action.botId, line, what])).digest("base64url");
}

/** The botlingd command for an action. */
export function commandOf(action: RemoteAction): Command {
  switch (action.op) {
    case "chat.send": return { type: "chat.send", botId: action.botId, text: action.text, ...(action.uploads?.length ? { uploads: action.uploads } : {}), ...(action.to ? { to: action.to } : {}) };
    case "chat.choose": return { type: "chat.choose", botId: action.botId, messageId: action.messageId, index: action.index };
    case "chat.answer": return "text" in action
      ? { type: "chat.answer", botId: action.botId, messageId: action.messageId, text: action.text }
      : { type: "chat.answer", botId: action.botId, messageId: action.messageId, text: "",
        picks: action.picks.map((options, i) => ({ options, ...(action.others?.[i] ? { other: action.others[i]! } : {}) })) };
    case "turn.stop": return { type: "turn.stop", botId: action.botId, turnId: action.turnId };
  }
}

/** The action an outbox command carries (null for anything this agent does not send). */
export function actionOf(cmd: Command): RemoteAction | null {
  switch (cmd.type) {
    case "chat.send": return { op: "chat.send", botId: cmd.botId, text: cmd.text, ...(cmd.uploads?.length ? { uploads: cmd.uploads } : {}), ...(cmd.to ? { to: cmd.to } : {}) };
    case "chat.choose": return { op: "chat.choose", botId: cmd.botId, messageId: cmd.messageId, index: cmd.index };
    case "chat.answer": {
      const base = { op: "chat.answer" as const, botId: cmd.botId, messageId: cmd.messageId };
      if (!cmd.picks) return { ...base, text: cmd.text };
      const others = cmd.picks.map((pick) => pick.other ?? null);
      return { ...base, picks: cmd.picks.map((pick) => [...pick.options]), ...(others.some((other) => other !== null) ? { others } : {}) };
    }
    case "turn.stop": return { op: "turn.stop", botId: cmd.botId, turnId: cmd.turnId };
    default: return null;
  }
}
