// The notes board on the page (a chat style, `chatStyle: "board"`; the default is Bubble, drawn as it always was): the list stays flat
// (every row a direct child of #messages, found by data-id), and `turns.ts` puts the board's classes on those children after each state.
// Your line stays in place (no sticky question row). The row-level cases (byline, markTurns, the stylesheet) are in
// desktop/test/unit/notes-board.test.ts; this file runs the whole page (main.ts) through `ccb.setState`.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sent } from "../src/bridge";
import { jumpTo } from "../src/messages";
import type { ChatState, MessageView } from "../src/types";

/** The page's size watchers, kept so a test can say "the list changed size". */
class Sizes {
  static all: Sizes[] = [];
  constructor(readonly callback: ResizeObserverCallback) { Sizes.all.push(this); }
  observe() {}
  unobserve() {}
  disconnect() {}
  fire() { this.callback([], this as unknown as ResizeObserver); }
}
globalThis.ResizeObserver = Sizes as unknown as typeof ResizeObserver;
// jsdom has no CSS.escape; finding a row by id (the quote jump) uses it.
(globalThis as { CSS?: unknown }).CSS ??= { escape: (value: string) => value };

const FACE = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
const message = (id: string, role: MessageView["role"], extra: Partial<MessageView> = {}): MessageView => ({
  id, role, text: `${role} ${id}`, stamp: null, avatar: null, choices: null, chosen: null, answer: null, open: false, display: null,
  attachments: null, replyTo: null, replyPreview: null, openable: false, ...extra,
});
let chat = 0;
const state = (messages: MessageView[], extra: Partial<ChatState> = {}): ChatState => ({
  botID: `board-${chat}`, botName: "Garden", messages, working: false, avatar: "", placeholder: "", replyingTo: null, pendingFiles: [], components: {}, chatStyle: "board", ...extra,
});

const list = () => document.getElementById("messages")!;
const child = (id: string) => list().querySelector<HTMLElement>(`[data-id="${id}"]`)!;
const classes = (id: string) => ["turn-head", "in-board", "board-first", "board-last", "board-tail"].filter((name) => child(id).classList.contains(name)).join(" ");
const turn = () => [
  message("u1", "user", { avatar: FACE }),
  message("b1", "bot", { avatar: FACE, sourceEngine: "claude", sourceAuthor: "Garden" }),
  message("b2", "bot", { avatar: FACE, sourceEngine: "codex", sourceAuthor: "Garden" }),
];

beforeAll(async () => {
  document.body.innerHTML = '<main id="scroller"><div id="messages"></div></main><div id="composer-slot"></div>';
  await import("../src/main");
});
beforeEach(() => { chat++; sent.length = 0; });

describe("the chat page draws the board from the flat list", () => {
  it("every row is still a direct child of #messages, found by data-id; the question row and the board are classes on them", () => {
    window.ccb.setState(state([...turn(), message("u2", "user", { avatar: FACE }), message("b3", "bot", { avatar: FACE })]));
    expect([...list().children].map((row) => (row as HTMLElement).dataset.id)).toEqual(["u1", "b1", "b2", "u2", "b3"]);
    expect(["u1", "b1", "b2", "u2", "b3"].map(classes)).toEqual(["turn-head", "in-board board-first", "in-board board-last", "turn-head", "in-board board-first board-last"]);
    expect(child("b2").querySelector(".engine-mark")?.getAttribute("title")).toBe("Codex");
  });

  it("a reply that comes before your next line goes on the same board; the rows already drawn are the same elements", () => {
    window.ccb.setState(state(turn()));
    const before = ["u1", "b1", "b2"].map(child);
    window.ccb.setState(state([...turn(), message("w1", "bot", { avatar: FACE, sourceEngine: "claude", sourceAuthor: "worker-1" })]));
    expect(["u1", "b1", "b2"].map(child)).toEqual(before);
    expect(["u1", "b1", "b2", "w1"].map(classes)).toEqual(["turn-head", "in-board board-first", "in-board", "in-board board-last"]);
    // Your next line starts a new question row; the earlier board closes where it is.
    window.ccb.setState(state([...turn(), message("w1", "bot"), message("u2", "user", { avatar: FACE })]));
    expect(["u1", "w1", "u2"].map(classes)).toEqual(["turn-head", "in-board board-last", "turn-head"]);
    window.ccb.setState(state([...turn(), message("w1", "bot"), message("u2", "user", { avatar: FACE }), message("b4", "bot")]));
    expect(classes("b4")).toBe("in-board board-first board-last");
    expect(classes("w1")).toBe("in-board board-last");
  });

  it("the typing bubble, while the bot works, is on the newest board; the board's last note is the last one again when it stops", () => {
    window.ccb.setState(state(turn(), { working: true, avatar: FACE }));
    const typing = list().querySelector<HTMLElement>(".row.typing")!;
    expect(typing).not.toBeNull();
    expect(typing.classList.contains("in-board")).toBe(true);
    expect(typing.classList.contains("board-last")).toBe(true);
    expect(child("b2").classList.contains("board-last")).toBe(false);
    window.ccb.setState(state(turn(), { working: false }));
    expect(classes("b2")).toBe("in-board board-last");
  });

  it("a subagent's view has no question rows, so it has no board either", () => {
    window.ccb.setState(state(turn()));
    expect(child("b1").classList.contains("in-board")).toBe(true);
    window.ccb.setState(state(turn(), { botID: `sub-${chat}`, subagent: { id: "S", title: "check", owner: "Garden", status: "running", type: null } }));
    expect(list().querySelector(".turn-head, .in-board")).toBeNull();
  });

  it("your line is the plain bubble in its place in the list: no face, no name, nothing pinned or stuck, whatever the scroll", () => {
    window.ccb.setState(state([...turn(), message("u2", "user", { avatar: FACE }), message("b3", "bot")]));
    for (const id of ["u1", "u2"]) {
      expect(child(id).querySelector(".ask-face, .ask-name, img"), id).toBeNull();
      expect(child(id).classList.contains("pinned"), id).toBe(false);
    }
    list().parentElement!.dispatchEvent(new Event("scroll"));
    expect(list().querySelector(".pinned")).toBeNull();
    // A rename changes nothing on your line any more.
    const line = child("u1");
    window.ccb.setState(state([...turn(), message("u2", "user"), message("b3", "bot")], { botName: "Orchard" }));
    expect(child("u1")).toBe(line);
  });

  it("the new-since divider and the quote jump find their rows by data-id as before", () => {
    window.ccb.setState(state([...turn(), message("new-since:x", "divider", { text: "New while you were away" }), message("b9", "bot")]));
    expect(child("new-since:x").classList.contains("in-board")).toBe(true);
    expect(child("new-since:x").querySelector(".label")?.textContent).toBe("New while you were away");
    child("b2").scrollIntoView = vi.fn();
    window.ccb.jumpTo(`board-${chat}`, "b2");
    expect(child("b2").scrollIntoView).toHaveBeenCalled();
    expect(child("b2").classList.contains("flash")).toBe(true);
  });

  it("a row shown or folded away outside a state (a decoration's show press) is marked again once the list changes size", () => {
    const paints: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => paints.push(callback));
    try {
      window.ccb.setState(state(turn()));
      // Folded away with no new state: nothing changes until the page sees the size change.
      child("b1").classList.add("decoration-folded");
      for (const watcher of Sizes.all) watcher.fire();
      for (const paint of paints.splice(0)) paint(0);
      expect(["b1", "b2"].map(classes)).toEqual(["", "in-board board-first board-last"]);
      // Shown again in place: back on the board, with its corner.
      child("b1").classList.remove("decoration-folded");
      for (const watcher of Sizes.all) watcher.fire();
      for (const paint of paints.splice(0)) paint(0);
      expect(["b1", "b2"].map(classes)).toEqual(["in-board board-first", "in-board board-last"]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("an older window hides the typing row: the board's last corner goes on the last row shown, not on the hidden typing row", () => {
    const previous = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    try {
      const many = [message("u0", "user", { avatar: FACE }), ...Array.from({ length: 159 }, (_, i) => message(`m${i + 1}`, "bot"))];
      window.ccb.setState(state(many, { working: true, avatar: FACE }));
      const typing = list().querySelector<HTMLElement>(".row.typing")!;
      expect(typing.classList.contains("board-last")).toBe(true);
      jumpTo("m20");
      expect(typing.style.display).toBe("none");
      expect(typing.classList.contains("board-last")).toBe(false);
      const shown = [...list().children].filter((row) => (row as HTMLElement).style.display !== "none");
      expect(shown.at(-1)!.classList.contains("board-last")).toBe(true);
    } finally { HTMLElement.prototype.scrollIntoView = previous; }
  });
});

describe("the chat style: Bubble is the default, Board is chosen", () => {
  const bubbleRows = () => [...list().children].map((row) => (row as HTMLElement).className);

  it("with no chatStyle (or an unknown one) the chat is Bubble: no body class, no turn classes, no byline, the face beside the bubble", () => {
    for (const style of [undefined, null, "flat" as never]) {
      window.ccb.setState(state(turn(), { chatStyle: style }));
      expect(document.body.classList.contains("chat-board"), String(style)).toBe(false);
      expect(list().querySelector(".turn-head, .in-board, .board-first, .board-last, .note, .note-by, .engine-mark")).toBeNull();
      expect(child("b1").querySelector(":scope > .avatar")).not.toBeNull();
      expect(child("u1").querySelector("img")).toBeNull();
    }
  });

  it("choosing Board puts the board and the bylines on, and choosing Bubble again takes them off: the rows keep their order and ids", () => {
    const ids = () => [...list().children].map((row) => (row as HTMLElement).dataset.id);
    window.ccb.setState(state(turn(), { chatStyle: null }));
    const plain = bubbleRows();
    window.ccb.setState(state(turn(), { chatStyle: "board" }));
    expect(document.body.classList.contains("chat-board")).toBe(true);
    expect(["u1", "b1", "b2"].map(classes)).toEqual(["turn-head", "in-board board-first", "in-board board-last"]);
    expect(child("b1").querySelector(".note-by .engine-mark")).not.toBeNull();
    expect(ids()).toEqual(["u1", "b1", "b2"]);
    window.ccb.setState(state(turn(), { chatStyle: "bubble" }));
    expect(document.body.classList.contains("chat-board")).toBe(false);
    expect(bubbleRows()).toEqual(plain);
    expect(list().querySelector(".note-by, .note")).toBeNull();
    expect(ids()).toEqual(["u1", "b1", "b2"]);
  });

  it("the same message objects (an update that hands them back, patchState) are drawn again when the style changes; your line is kept", () => {
    const messages = turn();
    window.ccb.setState(state(messages, { chatStyle: null }));
    const line = child("u1");
    window.ccb.setState(state(messages, { chatStyle: "board" }));
    expect(child("b1").querySelector(".note-by")).not.toBeNull();
    // Your line draws nothing for the board: the same element stays.
    expect(child("u1")).toBe(line);
    window.ccb.setState(state(messages, { chatStyle: null }));
    expect(list().querySelector(".note-by, .note")).toBeNull();
    expect(child("u1")).toBe(line);
  });

  it("a re-mark queued in the board style that runs after Bubble was chosen puts no turn class back", () => {
    const paints: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => paints.push(callback));
    try {
      window.ccb.setState(state(turn()));
      for (const watcher of Sizes.all) watcher.fire();
      window.ccb.setState(state(turn(), { chatStyle: null }));
      for (const paint of paints.splice(0)) paint(0);
      expect(list().querySelector(".turn-head, .in-board, .board-first, .board-last")).toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });

  it("a reply that arrives in the Bubble style is drawn without a byline, and in Board with one", () => {
    window.ccb.setState(state(turn(), { chatStyle: null }));
    window.ccb.setState(state([...turn(), message("b3", "bot", { avatar: FACE, sourceEngine: "claude", sourceAuthor: "Garden" })], { chatStyle: null }));
    expect(child("b3").querySelector(".note-by")).toBeNull();
    window.ccb.setState(state([...turn(), message("b3", "bot", { avatar: FACE, sourceEngine: "claude", sourceAuthor: "Garden" })], { chatStyle: "board" }));
    expect(child("b3").querySelector(".note-by")).not.toBeNull();
  });
});
