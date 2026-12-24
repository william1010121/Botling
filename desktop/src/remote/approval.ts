// Remote v1 (docs/remote-v1.md): a tool approval card as a paired device sees it and answers it. Read from the chat line
// botlingd serves (core/bot/questions.ts writes it: `permissionText`, then the reason). A card that cannot be shown whole
// has no view, so the page offers no button for it: what is allowed is always what was read. Which cards are whole is
// decided by tool (`holdsAll`): most tools' summaries name only a part of their input.
import { createHash } from "node:crypto";
import type { MessageView } from "../contract";
import type { RemoteApproval } from "./wire";

/** The longest card text a device gets buttons for (the card goes twice in a line: its text and this view). */
export const APPROVAL_MAX_CHARS = 8_000;

/**
 * What shortens a command before it reaches the card: core/agent/stream.ts `permissionSummary`, server/effects/fit.ts
 * (`FIT`, which may also follow the fence). Not only at the end: a moved worker's card has words after its summary
 * (core/server/agents.ts).
 */
const FIT = /… \(\d+ more characters are not shown here/;
const CUT = [/…(?=$| \(worker ")/, /… \(\d+ characters in all\)/, FIT];
/** Whether something shortened this text before it got here. */
export const cut = (text: string): boolean => CUT.some((mark) => mark.test(text));
/** What codex's reviewer names a call it gives no command of (core/agent/codex-session-rpc.ts `reviewed`). */
const UNNAMED = /^(a call|command|execve|writeStdin|networkAccess|mcpToolCall|requestPermissions)$/;
/** The line before the tool's name: who asks (`Bot.permissionText`, `showReviewRefusal`, `showDenial`). */
const LEAD = /^(?:Wants to use |(?:(Worker|Subagent) “([^\n]*)”: a|A)uto mode blocked )$/;

/**
 * Whether the card holds all that would run. An Edit's or Write's card names the file only, and another tool's may be its
 * description, one of its fields or JSON with the nested values left out: those are answered on the computer.
 */
function holdsAll(tool: string, blocked: boolean, command: string): boolean {
  // A blocked call nothing is known of is shown as its tool's name.
  if (!command.trim() || command === tool) return false;
  switch (tool) {
    case "Bash": return !blocked || !UNNAMED.test(command);
    case "Read": case "WebFetch": case "Monitored command": return true;
    // Antigravity: a title, then the call's whole input as one line of JSON.
    case "execute": return isInput(command.slice(command.lastIndexOf("\n") + 1));
    default: return false;
  }
}

function isInput(json: string): boolean {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length > 0;
  } catch { return false; }
}

/** Waiting for an answer. */
export function approvalOpen(line: MessageView): boolean {
  return !!line.approval && !!line.choices?.length && (line.chosen ?? null) === null && !line.answer && !line.ignoredAt && !line.queued;
}

/** The card of a tool approval line; null when it is not one, or it is not whole or not of a shape this reads. */
export function approvalCard(line: MessageView): RemoteApproval | null {
  const { approval, choices, text } = line;
  if (!approval || !choices?.length || text.length > APPROVAL_MAX_CHARS) return null;
  if (!choices.every((choice) => choice.action !== null)) return null;
  const head = /^([^\n]*)`([^`\n]*)`:\n\n(~{3,})\n/.exec(text);
  const lead = head ? LEAD.exec(head[1]!) : null;
  if (!head || !lead) return null;
  // The fence is longer than any run of tildes in what would run, so its first return closes it.
  const rest = text.slice(head[0].length);
  const fence = `\n${head[3]!}`;
  const end = rest.indexOf(fence);
  if (end < 0) return null;
  const command = rest.slice(0, end);
  const after = rest.slice(end + fence.length);
  if (after && !after.startsWith("\n\n")) return null;
  const blocked = head[1] !== "Wants to use ";
  if (CUT.some((mark) => mark.test(command)) || FIT.test(after) || !holdsAll(head[2]!, blocked, command)) return null;
  return {
    hash: createHash("sha256").update(JSON.stringify([text, choices.map((choice) => [choice.label, choice.detail, choice.action])])).digest("base64url"),
    tool: head[2]!,
    asker: lead[1] ? { kind: lead[1] === "Worker" ? "worker" : "subagent", name: lead[2]! } : null,
    blocked,
    command,
    note: after.trim(),
    buttons: choices.map((choice) => ({ label: choice.label, detail: choice.detail, action: choice.action! })),
  };
}
