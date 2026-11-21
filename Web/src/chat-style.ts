// How the chat looks (Botling 3's compact redesign): the Bubble style (avatar, byline, bubble; the default) or the Flat
// style (no avatar and no bubble: the reply is drawn straight on the page, as a terminal harness prints it). The app
// sends the choice with the chat state (`chatStyle`, from the settings pref of the same name); the style is CSS only
// (chat/05-compact.css, under `body.chat-flat`), so changing it redraws nothing.
import type { ChatState } from "./types";

export type ChatStyle = NonNullable<ChatState["chatStyle"]>;

/** Anything but "flat" is Bubble: an absent, null or unknown value (an older app) keeps the current look. */
export function chatStyleOf(value: unknown): ChatStyle {
  return value === "flat" ? "flat" : "bubble";
}

/** Puts the style on the page. */
export function applyChatStyle(body: HTMLElement, value: unknown): void {
  body.classList.toggle("chat-flat", chatStyleOf(value) === "flat");
}

/**
 * Marks the newest message's row `latest`: its read marks stay in sight when the others show theirs only on hover.
 * `id` null (an empty chat): none.
 */
export function markLatest(list: HTMLElement, id: string | null): void {
  for (const row of list.querySelectorAll<HTMLElement>(".row.latest")) if (row.dataset.id !== id) row.classList.remove("latest");
  if (id === null) return;
  for (const row of list.querySelectorAll<HTMLElement>(".row")) if (row.dataset.id === id) row.classList.add("latest");
}
