// How the chat looks: the Bubble style (avatar, byline, bubble; the default, the look the chat has always had) or the notes board
// (chat/07-notes-board.css: everything said after your line sits on one light board under it, each reply a note with a byline).
// The app sends the choice with the chat state (`chatStyle`, from the settings pref of the same name). The board's look is CSS under
// `body.chat-board`; its two DOM parts (the byline over a reply, messages.ts, and the turn classes, turns.ts) are drawn only for the board.
import type { ChatState } from "./types";

export type ChatStyle = NonNullable<ChatState["chatStyle"]>;

/** Anything but "board" is Bubble: an absent, null or unknown value (an older app, a removed "flat") keeps the usual look. */
export function chatStyleOf(value: unknown): ChatStyle {
  return value === "board" ? "board" : "bubble";
}

/** Puts the style on the page; returns whether it is the board. */
export function applyChatStyle(body: HTMLElement, value: unknown): boolean {
  const board = chatStyleOf(value) === "board";
  body.classList.toggle("chat-board", board);
  return board;
}
