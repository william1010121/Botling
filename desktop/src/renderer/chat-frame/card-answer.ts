// The one place the chat's card answer is sent (M7-07b, decision Q-M7-C5, plan-change C5). The chat draws the tool-approval cards (a question
// with buttons); pressing one is the user's own click inside the chat page, and the page posts an `answer` action. That is a request that
// needs the `approve` scope, and the chat is a plugin now (`botling.chat`, its web part is this frame): the shell sends the answer only
// when the plugin running is the code the FE build shipped, i.e. `approveRoute` says "direct" for its name and the hash the loader ran it
// under (shell/approve-route.ts: 06a's rule, checked again here at each answer, never cached). Any other source, a framed third party
// (plugin-frame-host.ts `requestApproval`), a changed hash, a plugin the host says is away, goes through the shell's own ApprovalSheet
// (ApprovalSheet.tsx) or is not sent: a chat answer has no command and folder the sheet could show, so for the chat the other route is a
// refusal. A card's command (`component.command` needing `component.approve`) is not an answer: it keeps going through the sheet whoever asks.
//
// A page the shell never started a loader for (Botling Web 2.x, a test): the host has said nothing about the plugin, and the answer goes as
// it always did (the same three states as regions.tsx `regionShown("main")`).
import type { Command } from "../../contract";
import { RequestFailed, type Client } from "../client";
import { DELIVERY_UNCONFIRMED } from "../delivery";
import { actionPicks } from "../answer-picks";
import { CHAT_PLUGIN, CHAT_UNAVAILABLE } from "../chat-names";
import { approveRoute } from "../shell/approve-route";
import { inPageHost, type InPageHost } from "../shell/inpage-host";

export type ChatAnswer = Extract<Command, { type: "chat.answer" }>;
export type AnswerRoute = "direct" | "refused";

/** The `chat.answer` for the chat page's `answer` action in chat `botId`; null when the action misses a field or says nothing. */
export function chatAnswerCommand(action: Record<string, unknown>, botId: string | null | undefined): ChatAnswer | null {
  if (!botId || typeof action.messageID !== "string" || typeof action.text !== "string") return null;
  // A component's answer may bring pictures (`{name, base64}`), kept as attachments by the core.
  const images = Array.isArray(action.images) ? (action.images as unknown[]).flatMap((entry) => {
    const image = entry as { name?: unknown; base64?: unknown };
    return typeof image?.name === "string" && typeof image.base64 === "string" && image.base64 ? [{ name: image.name.slice(0, 255) || "picture.png", base64: image.base64 }] : [];
  }).slice(0, 10) : [];
  // A question group's answers, one per question; the core writes the bot's message from them.
  const picks = actionPicks(action.picks);
  if (picks?.length) return { type: "chat.answer", botId, messageId: action.messageID, text: action.text, picks };
  if (!action.text.trim() && !images.length) return null;
  return { type: "chat.answer", botId, messageId: action.messageID, text: action.text, ...(images.length ? { images } : {}) };
}

/** What the shell does with the chat's answer now: send it ("direct") or not ("refused"). Fails closed on anything it cannot read. */
export function chatAnswerRoute(host: Pick<InPageHost, "loaded" | "unavailable" | "feManifest"> = inPageHost): AnswerRoute {
  try {
    const running = host.loaded().find((entry) => entry.name === CHAT_PLUGIN);
    if (running) return approveRoute(running, host.feManifest) === "direct" ? "direct" : "refused";
    return host.unavailable(CHAT_PLUGIN) ? "refused" : "direct";
  } catch {
    return "refused";
  }
}

/** The words the user typed into this answer, one per question of a group: what a card that was not sent gives back. */
export function typedWords(command: ChatAnswer | Extract<Command, { type: "chat.choose" }>): string[] {
  const words = command.type === "chat.answer" && command.picks ? command.picks.map((pick) => pick.other ?? "") : [command.text ?? ""];
  return words.some((word) => word.trim()) ? words : [];
}

/**
 * Sends a pick or an answer. `onLost` runs when it did not land (refused, failed, or not accepted), so the page can open the
 * card again. An unconfirmed delivery (the phone) may still arrive: it is not called lost.
 */
export function deliverCardAnswer(command: ChatAnswer | Extract<Command, { type: "chat.choose" }>,
  deps: { client: Pick<Client, "request">; onError: (failure: unknown) => void; onLost: () => void }): void {
  void deps.client.request(command).then(
    (result) => { if ((result as { accepted?: boolean } | undefined)?.accepted === false) deps.onLost(); },
    (failure: unknown) => {
      const wire = failure instanceof RequestFailed ? failure.error : null;
      if (wire?.message !== DELIVERY_UNCONFIRMED) deps.onLost();
      // A card gone by the time the pick arrives (answered elsewhere, or closed when its wait ended): nothing to tell you.
      if (!(command.type === "chat.choose" && wire?.code === "not_found")) deps.onError(failure);
    },
  );
}

/** Sends the answer when the route allows it; otherwise reports "Chat is unavailable." through `onError` and sends nothing. */
export function sendChatAnswer(command: ChatAnswer, deps: { client: Pick<Client, "request">; onError: (failure: unknown) => void; onLost: () => void;
  host?: Parameters<typeof chatAnswerRoute>[0] }): "sent" | "refused" {
  if (chatAnswerRoute(deps.host) !== "direct") {
    deps.onError(new Error(CHAT_UNAVAILABLE));
    deps.onLost();
    return "refused";
  }
  deliverCardAnswer(command, deps);
  return "sent";
}
