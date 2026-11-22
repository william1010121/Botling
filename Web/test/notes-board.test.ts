// The notes board on the page (a chat style, `chatStyle: "board"`; the default is Bubble, drawn as it always was). Each turn's rows are wrapped in
// one `.board` container (a height cap, scrolling inside it); your line stays outside it, in place, the right-hand bubble. Rows are found by
// data-id anywhere in the list, and `turns.ts` (`groupBoards`) is the one step that wraps and unwraps after each state. The row-level cases
// (byline, rows.ts, groupBoards, BoardFollow, the stylesheet) are in desktop/test/unit/notes-board.test.ts; this file runs the whole page
// (main.ts) through `ccb.setState`.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sent } from "../src/bridge";
import { DecorationLayer, type DecorationRenderer } from "../src/decorations";
import { jumpTo } from "../src/messages";
import { groupBoards } from "../src/turns";
import type { ChatState, DecorationView, MessageView } from "../src/types";

/** The page's size watchers, kept so a test can say "the list changed size". */
class Sizes {
  static all: Sizes[] = [];
  targets = new Set<Element>();
  constructor(readonly callback: ResizeObserverCallback) { Sizes.all.push(this); }
  observe(element: Element) { this.targets.add(element); }
  unobserve(element: Element) { this.targets.delete(element); }
  disconnect() { this.targets.clear(); }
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
const scroller = () => document.getElementById("scroller")!;
const child = (id: string) => list().querySelector<HTMLElement>(`[data-id="${id}"]`)!;
const boards = () => [...list().querySelectorAll<HTMLElement>(".board")];
/** The list as ids: your lines (and anything else in the list itself) by id, each board as [its rows]. */
const shape = () => [...list().children].filter((node) => !node.classList.contains("board-tab")).map((node) => {
  const name = (el: Element) => (el as HTMLElement).dataset.id ?? el.className.split(" ").filter((word) => word !== "row")[0] ?? "row";
  return node.classList.contains("board") ? `[${[...node.children].map(name).join(" ")}]` : name(node);
}).join(" ");
const turn = () => [
  message("u1", "user", { avatar: FACE }),
  message("b1", "bot", { avatar: FACE, sourceEngine: "claude", sourceAuthor: "Garden" }),
  message("b2", "bot", { avatar: FACE, sourceEngine: "codex", sourceAuthor: "Garden" }),
];
/** Every node a change took out of the list or put in it, and every attribute it changed (a move counts as both). */
const watchList = () => {
  const watch = new MutationObserver(() => {});
  watch.observe(list(), { childList: true, attributes: true, subtree: true });
  return { done: () => { const records = watch.takeRecords(); watch.disconnect(); return records; } };
};
const touchedIds = (records: MutationRecord[]) => [...new Set(records.flatMap((record) => [...record.addedNodes, ...record.removedNodes]).map((node) => (node as HTMLElement).dataset?.id ?? "?"))].sort();
/** The numbers a browser has for a scroller and jsdom does not (all zero). */
const box = (element: HTMLElement, height: number, shown: number) => {
  const sizes = { height, shown, top: 0, writes: [] as number[] };
  Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => sizes.height });
  Object.defineProperty(element, "clientHeight", { configurable: true, get: () => sizes.shown });
  Object.defineProperty(element, "scrollTop", { configurable: true, get: () => sizes.top, set: (value: number) => { sizes.writes.push(value); sizes.top = Math.max(0, Math.min(value, sizes.height - sizes.shown)); } });
  return sizes;
};

beforeAll(async () => {
  document.body.innerHTML = '<main id="scroller"><div id="messages"></div></main><div id="composer-slot"></div>';
  await import("../src/main");
});
beforeEach(() => { chat++; sent.length = 0; });

describe("the chat page draws each turn's rows in one board", () => {
  it("your lines are children of the list in place; the rows after each are in one `.board` under it; every row is found by data-id", () => {
    window.ccb.setState(state([...turn(), message("u2", "user", { avatar: FACE }), message("b3", "bot", { avatar: FACE })]));
    expect(shape()).toBe("u1 [b1 b2] u2 [b3]");
    expect(boards().every((board) => board.parentElement === list())).toBe(true);
    expect(["u1", "u2"].every((id) => child(id).parentElement === list())).toBe(true);
    expect(child("b2").querySelector(".engine-mark")?.getAttribute("title")).toBe("Codex");
    expect(list().querySelector(".turn-head, .in-board, .board-first, .board-last")).toBeNull();
  });

  it("a reply that comes before your next line goes into the same board and is the only thing that moves: the rows already drawn are the same elements, in the same board", () => {
    window.ccb.setState(state(turn()));
    const before = ["u1", "b1", "b2"].map(child);
    const board = boards()[0]!;
    const watch = watchList();
    window.ccb.setState(state([...turn(), message("w1", "bot", { avatar: FACE, sourceEngine: "claude", sourceAuthor: "worker-1" })]));
    expect(["u1", "b1", "b2"].map(child)).toEqual(before);
    expect(boards()).toEqual([board]);
    expect(shape()).toBe("u1 [b1 b2 w1]");
    expect(touchedIds(watch.done())).toEqual(["w1"]);
    // Your next line is a new head after the board; the earlier board closes where it is, and the answer after it is a board of its own.
    window.ccb.setState(state([...turn(), message("w1", "bot"), message("u2", "user", { avatar: FACE })]));
    expect(shape()).toBe("u1 [b1 b2 w1] u2");
    expect(boards()[0]).toBe(board);
    window.ccb.setState(state([...turn(), message("w1", "bot"), message("u2", "user", { avatar: FACE }), message("b4", "bot")]));
    expect(shape()).toBe("u1 [b1 b2 w1] u2 [b4]");
    expect(boards()[0]).toBe(board);
  });

  it("the same state again changes nothing in the list: no node moved or put in or taken out (a moved frame would load again)", () => {
    const messages = [...turn(), message("u2", "user", { avatar: FACE }), message("b3", "bot", { avatar: FACE })];
    window.ccb.setState(state(messages));
    const watch = watchList();
    window.ccb.setState(state(messages));
    window.ccb.setState(state([...messages]));
    // (The newest row's `latest` mark is written again with the same words: an attribute write, not a change of the rows.)
    expect(watch.done().filter((record) => record.type === "childList" || record.attributeName !== "class")).toHaveLength(0);
  });

  it("the typing bubble, while the bot works, is a row of the newest board; it goes when the bot stops, and the board stays", () => {
    window.ccb.setState(state(turn(), { working: true, avatar: FACE }));
    const typing = list().querySelector<HTMLElement>(".row.typing")!;
    expect(typing).not.toBeNull();
    expect(typing.parentElement).toBe(boards()[0]);
    expect(shape()).toBe("u1 [b1 b2 bot]");
    // Your line, answered by nothing yet: the working bubble is a board of its own under it.
    window.ccb.setState(state([...turn(), message("u2", "user")], { working: true, avatar: FACE }));
    expect(shape()).toBe("u1 [b1 b2] u2 [bot]");
    window.ccb.setState(state(turn(), { working: false }));
    expect(list().querySelector(".typing")).toBeNull();
    expect(shape()).toBe("u1 [b1 b2]");
  });

  it("the live rows (the working bubble, the waiting line, call-ins) keep their place in the board from one state to the next: none is taken out and put back", () => {
    const moved = (records: MutationRecord[], rows: HTMLElement[]) => records.some((record) => [...record.addedNodes, ...record.removedNodes].some((node) => rows.includes(node as HTMLElement)));
    const working = { working: true, avatar: FACE, callIns: [{ name: "Orchard", state: "queued" }, { name: "Garden", state: "answering" }] } as Partial<ChatState>;
    window.ccb.setState(state(turn(), working));
    const rows = [...list().querySelectorAll<HTMLElement>(".typing, .call-in-status")];
    expect(rows).toHaveLength(3);
    expect(shape()).toBe("u1 [b1 b2 bot call-in-status call-in-status]");
    const watch = watchList();
    window.ccb.setState(state(turn(), working));
    window.ccb.setState(state([...turn(), message("w1", "bot")], working));
    const records = watch.done();
    expect(moved(records, [...rows, boards()[0]!])).toBe(false);
    // A new reply goes before them: they stay last.
    expect(shape()).toBe("u1 [b1 b2 w1 bot call-in-status call-in-status]");
    // The waiting line, with the call-ins after it.
    window.ccb.setState(state(turn(), { waitingForWorkers: true, callIns: [{ name: "Orchard", state: "queued" }] } as Partial<ChatState>));
    const tail = [...list().querySelectorAll<HTMLElement>(".worker-waiting, .call-in-status")];
    expect(shape()).toBe("u1 [b1 b2 worker-waiting call-in-status]");
    const again = watchList();
    window.ccb.setState(state(turn(), { waitingForWorkers: true, callIns: [{ name: "Orchard", state: "queued" }] } as Partial<ChatState>));
    expect(moved(again.done(), tail)).toBe(false);
  });

  it("the worker-waiting line and a call-in line are rows of the newest board", () => {
    window.ccb.setState(state(turn(), { waitingForWorkers: true }));
    expect(shape()).toBe("u1 [b1 b2 worker-waiting]");
    window.ccb.setState(state(turn(), { callIns: [{ name: "Orchard", state: "queued" }] } as Partial<ChatState>));
    expect(shape()).toBe("u1 [b1 b2 call-in-status]");
  });

  it("a subagent's view has no question rows, so it has no board either: the rows are flat", () => {
    window.ccb.setState(state(turn()));
    expect(boards()).toHaveLength(1);
    window.ccb.setState(state(turn(), { botID: `sub-${chat}`, subagent: { id: "S", title: "check", owner: "Garden", status: "running", type: null } }));
    expect(list().querySelector(".board")).toBeNull();
    expect([...list().children].map((row) => (row as HTMLElement).dataset.id)).toEqual(["u1", "b1", "b2"]);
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

  it("the new-since divider and the quote jump find their rows by data-id as before, inside a board; the jump scrolls the row into view (the board and the page) and flashes it", () => {
    window.ccb.setState(state([...turn(), message("new-since:x", "divider", { text: "New while you were away" }), message("b9", "bot")]));
    expect(child("new-since:x").parentElement).toBe(boards()[0]);
    expect(child("new-since:x").querySelector(".label")?.textContent).toBe("New while you were away");
    child("b2").scrollIntoView = vi.fn();
    window.ccb.jumpTo(`board-${chat}`, "b2");
    expect(child("b2").scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
    expect(child("b2").classList.contains("flash")).toBe(true);
  });

  it("a row shown or folded away outside a state (a decoration's show press) is looked at again once the list changes size: a board with nothing shown takes no room", () => {
    const paints: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => paints.push(callback));
    try {
      window.ccb.setState(state(turn()));
      const board = boards()[0]!;
      const paint = () => { for (const watcher of Sizes.all) watcher.fire(); for (const run of paints.splice(0)) run(0); };
      child("b1").classList.add("decoration-folded");
      paint();
      expect(board.classList.contains("board-empty")).toBe(false);
      child("b2").classList.add("decoration-folded");
      paint();
      expect(board.classList.contains("board-empty")).toBe(true);
      // Shown again in place: the same board, back on the page.
      child("b1").classList.remove("decoration-folded");
      child("b2").classList.remove("decoration-folded");
      paint();
      expect(board.classList.contains("board-empty")).toBe(false);
      expect(boards()).toEqual([board]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("something a plugin put between your line and its board, or at the list's end, lands in the board once the list changes size", () => {
    const paints: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => paints.push(callback));
    try {
      window.ccb.setState(state([...turn(), message("u2", "user", { avatar: FACE }), message("b3", "bot")]));
      const extra = Object.assign(document.createElement("div"), { className: "decoration-extra" });
      child("u2").before(extra);
      for (const watcher of Sizes.all) watcher.fire();
      for (const run of paints.splice(0)) run(0);
      expect(shape()).toBe("u1 [b1 b2 decoration-extra] u2 [b3]");
    } finally { vi.unstubAllGlobals(); }
  });

  it("a board made on a frame outside a state (a plugin's element after your newest line, nothing answered yet) is followed at once: it and its row are watched for their size", () => {
    const paints: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => paints.push(callback));
    try {
      window.ccb.setState(state([...turn(), message("u2", "user", { avatar: FACE })]));
      expect(shape()).toBe("u1 [b1 b2] u2");
      const watched = (element: Element) => Sizes.all.some((watcher) => watcher.targets.has(element));
      expect(watched(boards()[0]!)).toBe(false);
      const extra = Object.assign(document.createElement("div"), { className: "decoration-extra" });
      list().append(extra);
      for (const watcher of Sizes.all) watcher.fire();
      for (const run of paints.splice(0)) run(0);
      expect(shape()).toBe("u1 [b1 b2] u2 [decoration-extra]");
      expect(watched(boards()[1]!)).toBe(true);
      expect(watched(extra)).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });

  it("an older window hides the typing row: it stays where it is in the board (hidden), and the board with rows shown is still a board", () => {
    const previous = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    try {
      const many = [message("u0", "user", { avatar: FACE }), ...Array.from({ length: 159 }, (_, i) => message(`m${i + 1}`, "bot"))];
      window.ccb.setState(state(many, { working: true, avatar: FACE }));
      const typing = list().querySelector<HTMLElement>(".row.typing")!;
      expect(typing.parentElement).toBe(boards().at(-1));
      jumpTo("m20");
      expect(typing.style.display).toBe("none");
      expect(typing.parentElement?.classList.contains("board")).toBe(true);
      expect(typing.parentElement?.classList.contains("board-empty")).toBe(false);
    } finally { HTMLElement.prototype.scrollIntoView = previous; }
  });
});

describe("the reading place of a chat left scrolled up is kept by unit", () => {
  it("a board that fills the view is the place: back in the chat, it is not at the bottom (no unit with an id of its own is in view)", () => {
    const page = box(scroller(), 3000, 600);
    const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    const original = HTMLElement.prototype.getBoundingClientRect;
    // The first unit (a board, since the window starts inside a turn) fills the 600px view; your line is below it.
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this === scroller()) return rect(0, 600);
      const at = [...list().children].filter((node) => !node.classList.contains("board-tab")).indexOf(this);
      return at < 0 ? rect(0, 0) : rect([0, 700, 900][at] ?? 1100, at === 0 ? 700 : 200);
    };
    try {
      const messages = [message("b1", "bot"), message("b2", "bot"), message("u2", "user"), message("b3", "bot")];
      const here = `place-a-${chat}`;
      window.ccb.setState(state(messages, { botID: here }));
      expect(shape()).toBe("[b1 b2] u2 [b3]");
      // Reading back on the page itself (not in a board): it stops following the bottom.
      scroller().dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
      window.ccb.setState(state(turn(), { botID: `place-b-${chat}` }));
      page.writes.length = 0;
      window.ccb.setState(state(messages, { botID: here }));
      expect(shape()).toBe("[b1 b2] u2 [b3]");
      // Opened where it was left, not at the bottom (the bottom would be a write of the whole height).
      expect(page.writes).not.toContain(3000);
    } finally { HTMLElement.prototype.getBoundingClientRect = original; }
  });
});

describe("an older page put in front keeps the place you read inside the top board", () => {
  it("the window starts inside a turn: the older rows join that board at its top, and the board scrolls so the row you read stays where it was", () => {
    const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    const original = HTMLElement.prototype.getBoundingClientRect;
    // The page: a 600px view; the first unit (the board) at its top, 640px tall; inside a board each row is 100px, under 12px of padding.
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this === scroller()) return rect(0, 600);
      const at = [...list().children].filter((node) => !node.classList.contains("board-tab")).indexOf(this);
      if (at >= 0) return rect(at === 0 ? 0 : 640 + at * 100, at === 0 ? 640 : 100);
      const board = this.parentElement;
      if (board?.classList.contains("board")) {
        const frame = board.getBoundingClientRect();
        return rect(frame.top + 12 + [...board.children].indexOf(this) * 100 - board.scrollTop, 100);
      }
      return rect(0, 0);
    };
    try {
      const long = [...Array.from({ length: 70 }, (_, i) => message(`m${i}`, "bot")), message("u1", "user"), message("z1", "bot")];
      window.ccb.setState(state(long));
      // The last 50 lines: the window starts at m22, inside the first turn.
      expect(shape()).toBe(`[${Array.from({ length: 48 }, (_, i) => `m${i + 22}`).join(" ")}] u1 [z1]`);
      const top = boards()[0]!;
      const inside = box(top, 10_000, 640);
      expect(inside.top).toBe(0);
      document.querySelector<HTMLButtonElement>(".history-more")!.click();
      // The same board, now with m0…m21 in front of m22, the row that was at its top.
      expect(boards()[0]).toBe(top);
      expect((top.firstElementChild as HTMLElement).dataset.id).toBe("m0");
      expect(top.children[22]).toBe(child("m22"));
      expect(inside.top).toBe(2200);
      expect(child("m22").getBoundingClientRect().top).toBe(12);
    } finally { HTMLElement.prototype.getBoundingClientRect = original; }
  });
});

describe("the chat style: Bubble is the default, Board is chosen", () => {
  const bubbleRows = () => [...list().children].map((row) => (row as HTMLElement).className);

  it("with no chatStyle (or an unknown one) the chat is Bubble: no body class, no board, no byline, the face beside the bubble; the list is flat, as it always was", () => {
    for (const style of [undefined, null, "flat" as never]) {
      window.ccb.setState(state(turn(), { chatStyle: style }));
      expect(document.body.classList.contains("chat-board"), String(style)).toBe(false);
      expect(list().querySelector(".board, .board-empty, .note, .note-by, .engine-mark")).toBeNull();
      expect([...list().children].map((row) => (row as HTMLElement).dataset.id)).toEqual(["u1", "b1", "b2"]);
      expect(child("b1").querySelector(":scope > .avatar")).not.toBeNull();
      expect(child("u1").querySelector("img")).toBeNull();
    }
  });

  it("choosing Board wraps the rows and puts the bylines on, and choosing Bubble again unwraps them: the rows keep their order and ids, nothing is left on them", () => {
    const ids = () => [...list().querySelectorAll(".row")].map((row) => (row as HTMLElement).dataset.id);
    window.ccb.setState(state(turn(), { chatStyle: null }));
    const plain = bubbleRows();
    window.ccb.setState(state(turn(), { chatStyle: "board" }));
    expect(document.body.classList.contains("chat-board")).toBe(true);
    expect(shape()).toBe("u1 [b1 b2]");
    expect(child("b1").querySelector(".note-by .engine-mark")).not.toBeNull();
    expect(ids()).toEqual(["u1", "b1", "b2"]);
    window.ccb.setState(state(turn(), { chatStyle: "bubble" }));
    expect(document.body.classList.contains("chat-board")).toBe(false);
    expect(bubbleRows()).toEqual(plain);
    expect(list().querySelector(".note-by, .note, .board, .board-empty")).toBeNull();
    expect(ids()).toEqual(["u1", "b1", "b2"]);
    // And back again: wrapped as before.
    window.ccb.setState(state(turn(), { chatStyle: "board" }));
    expect(shape()).toBe("u1 [b1 b2]");
  });

  it("the same message objects (an update that hands them back, patchState) are drawn again when the style changes; your line is kept", () => {
    const messages = turn();
    window.ccb.setState(state(messages, { chatStyle: null }));
    const line = child("u1");
    window.ccb.setState(state(messages, { chatStyle: "board" }));
    expect(child("b1").querySelector(".note-by")).not.toBeNull();
    // Your line draws nothing for the board: the same element stays.
    expect(child("u1")).toBe(line);
    expect(shape()).toBe("u1 [b1 b2]");
    window.ccb.setState(state(messages, { chatStyle: null }));
    expect(list().querySelector(".note-by, .note")).toBeNull();
    expect(child("u1")).toBe(line);
  });

  it("a re-mark queued in the board style that runs after Bubble was chosen wraps nothing", () => {
    const paints: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => paints.push(callback));
    try {
      window.ccb.setState(state(turn()));
      for (const watcher of Sizes.all) watcher.fire();
      window.ccb.setState(state(turn(), { chatStyle: null }));
      for (const paint of paints.splice(0)) paint(0);
      expect(list().querySelector(".board, .board-empty")).toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });

  it("a reply that arrives in the Bubble style is drawn without a byline, and in Board with one (in the board)", () => {
    window.ccb.setState(state(turn(), { chatStyle: null }));
    window.ccb.setState(state([...turn(), message("b3", "bot", { avatar: FACE, sourceEngine: "claude", sourceAuthor: "Garden" })], { chatStyle: null }));
    expect(child("b3").querySelector(".note-by")).toBeNull();
    window.ccb.setState(state([...turn(), message("b3", "bot", { avatar: FACE, sourceEngine: "claude", sourceAuthor: "Garden" })], { chatStyle: "board" }));
    expect(child("b3").querySelector(".note-by")).not.toBeNull();
    expect(child("b3").parentElement).toBe(boards()[0]);
  });
});

describe("the newest board follows its bottom on the page", () => {
  it("while a reply streams the newest board stays on its bottom; scrolled up inside it, it stays where you are; the next turn's board starts on its bottom again", () => {
    window.ccb.setState(state(turn()));
    const board = boards()[0]!;
    const sizes = box(board, 500, 300);
    window.ccb.setState(state([...turn(), message("w1", "bot")]));
    expect(boards()[0]).toBe(board);
    expect(board.scrollTop).toBe(200);
    sizes.height = 800;
    window.ccb.setState(state([...turn(), message("w1", "bot"), message("w2", "bot")]));
    expect(board.scrollTop).toBe(500);
    // Scrolled up inside it: left alone while the reply goes on.
    board.scrollTop = 100;
    board.dispatchEvent(new Event("scroll"));
    sizes.height = 1100;
    window.ccb.setState(state([...turn(), message("w1", "bot"), message("w2", "bot"), message("w3", "bot")]));
    expect(board.scrollTop).toBe(100);
    // Your next line, and its answer: that board is the newest and follows.
    window.ccb.setState(state([...turn(), message("w1", "bot"), message("w2", "bot"), message("w3", "bot"), message("u2", "user"), message("n1", "bot")]));
    const next = boards()[1]!;
    const nextSizes = box(next, 700, 300);
    window.ccb.setState(state([...turn(), message("w1", "bot"), message("w2", "bot"), message("w3", "bot"), message("u2", "user"), message("n1", "bot"), message("n2", "bot")]));
    expect(next.scrollTop).toBe(400);
    expect(nextSizes.top).toBe(400);
    expect(board.scrollTop).toBe(100);
  });

  it("a row's size changing (a card's frame, an image) while the board follows keeps it on the bottom, with no new state", () => {
    window.ccb.setState(state(turn()));
    const board = boards()[0]!;
    const sizes = box(board, 400, 300);
    window.ccb.setState(state([...turn(), message("w1", "bot")]));
    expect(board.scrollTop).toBe(100);
    sizes.height = 650;
    for (const watcher of Sizes.all) watcher.fire();
    expect(board.scrollTop).toBe(350);
  });

  it("the page's own follow is not touched: a wheel up over a board that can scroll up is the board's, the page keeps following the bottom; a wheel up anywhere else stops it", () => {
    window.ccb.setState(state(turn()));
    const page = box(scroller(), 3000, 600);
    const board = boards()[0]!;
    const inner = box(board, 900, 300);
    inner.top = 300;
    const turnedUp = () => child("b1").dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
    page.writes.length = 0;
    turnedUp();
    window.ccb.setState(state([...turn(), message("w1", "bot")]));
    expect(page.writes.length).toBeGreaterThan(0);
    // At the board's top the wheel is the page's: it reads back, and the next update leaves the page where it is.
    inner.top = 0;
    turnedUp();
    page.writes.length = 0;
    window.ccb.setState(state([...turn(), message("w1", "bot"), message("w2", "bot")]));
    expect(page.writes).toHaveLength(0);
  });
});

describe("decorations among a board's rows", () => {
  const rowsHtml = '<div class="row user" data-id="u"></div><div class="row bot" data-id="a"></div><div class="row bot" data-id="b"></div><div class="row bot" data-id="c"></div>'
    + '<div class="row user" data-id="u2"></div><div class="row bot" data-id="d"></div>';
  const byId = (id: string) => document.querySelector<HTMLElement>(`#deco [data-id="${id}"]`)!;
  const row = (id: string) => document.querySelector<HTMLElement>(`#deco [data-id="${id}"]`);
  const decoShape = () => {
    const root = document.getElementById("deco")!;
    const name = (el: Element) => (el as HTMLElement).dataset.id ?? `[${(el as HTMLElement).dataset.key}]`;
    return [...root.children].filter((node) => !node.classList.contains("board-tab")).map((node) => (node.classList.contains("board") ? `{${[...node.children].map(name).join(" ")}}` : name(node))).join(" ");
  };
  const decoState = (decorations: DecorationView[]): ChatState => state([], { botID: "deco", decorations });
  // (Draws its words only when they change: a draw that rewrote them every time would be a change the list did not need.)
  const drawer = (): DecorationRenderer => ({ draw: (root, decoration) => { if (root.textContent !== String(decoration.data)) root.textContent = String(decoration.data); } });
  const layer = () => {
    const out = new DecorationLayer();
    out.register("p", drawer());
    return out;
  };
  beforeEach(() => {
    document.getElementById("deco")?.remove();
    const root = document.createElement("div");
    root.id = "deco";
    root.innerHTML = rowsHtml;
    document.body.append(root);
    groupBoards(root);
  });
  const watch = () => {
    const observer = new MutationObserver(() => {});
    observer.observe(document.getElementById("deco")!, { childList: true, attributes: true, subtree: true });
    return () => { const records = observer.takeRecords(); observer.disconnect(); return records.length; };
  };

  it("a decoration after a row goes right after it, in its board; the next draw moves nothing, and the board keeps it", () => {
    const decorations = layer();
    expect(decoShape()).toBe("u {a b c} u2 {d}");
    decorations.update(decoState([{ plugin: "p", key: "k", after: "b", data: "Card" }]), row);
    expect(decoShape()).toBe("u {a b [k] c} u2 {d}");
    groupBoards(document.getElementById("deco")!);
    expect(decoShape()).toBe("u {a b [k] c} u2 {d}");
    const changes = watch();
    decorations.update(decoState([{ plugin: "p", key: "k", after: "b", data: "Card" }]), row);
    groupBoards(document.getElementById("deco")!);
    expect(changes()).toBe(0);
  });

  it("a decoration after the last row of a board stays in that board (not between the board and your next line)", () => {
    const decorations = layer();
    decorations.update(decoState([{ plugin: "p", key: "k", after: "c", data: "Card" }]), row);
    expect(decoShape()).toBe("u {a b c [k]} u2 {d}");
    const changes = watch();
    decorations.update(decoState([{ plugin: "p", key: "k", after: "c", data: "Card" }]), row);
    expect(changes()).toBe(0);
  });

  it("a folding decoration goes before the first of its lines, whatever order they are listed in, and folds them in the board; the next draw moves nothing", () => {
    const decorations = layer();
    decorations.update(decoState([{ plugin: "p", key: "k", fold: ["c", "b"], data: "Summary" }]), row);
    expect(decoShape()).toBe("u {a [k] b c} u2 {d}");
    expect(["a", "b", "c", "d"].filter((id) => byId(id).classList.contains("decoration-folded"))).toEqual(["b", "c"]);
    groupBoards(document.getElementById("deco")!);
    expect(decoShape()).toBe("u {a [k] b c} u2 {d}");
    const changes = watch();
    decorations.update(decoState([{ plugin: "p", key: "k", fold: ["c", "b"], data: "Summary" }]), row);
    groupBoards(document.getElementById("deco")!);
    expect(changes()).toBe(0);
  });

  it("a decoration folding lines of two boards goes before the first of them, and goes when the decoration does", () => {
    const decorations = layer();
    decorations.update(decoState([{ plugin: "p", key: "k", fold: ["d", "b"], data: "Summary" }]), row);
    expect(decoShape()).toBe("u {a [k] b c} u2 {d}");
    decorations.update(decoState([]), row);
    expect(decoShape()).toBe("u {a b c} u2 {d}");
    expect(document.querySelector(".decoration-folded")).toBeNull();
  });

  it("a decoration folding your own line goes before it, the board before takes it, and the next draw finds it in place (it is not put back)", () => {
    const decorations = layer();
    const folding = [{ plugin: "p", key: "k", fold: ["u2"], data: "Summary" }];
    decorations.update(decoState(folding), row);
    groupBoards(document.getElementById("deco")!);
    expect(decoShape()).toBe("u {a b c [k]} u2 {d}");
    const changes = watch();
    decorations.update(decoState(folding), row);
    groupBoards(document.getElementById("deco")!);
    expect(changes()).toBe(0);
  });

  it("a decoration after your own line goes after it, in the board that follows, and the next draw finds it in place", () => {
    const decorations = layer();
    const after = [{ plugin: "p", key: "k", after: "u2", data: "Card" }];
    decorations.update(decoState(after), row);
    groupBoards(document.getElementById("deco")!);
    expect(decoShape()).toBe("u {a b c} u2 {[k] d}");
    const changes = watch();
    decorations.update(decoState(after), row);
    groupBoards(document.getElementById("deco")!);
    expect(changes()).toBe(0);
  });

  it("a decoration on the first row of a board goes inside the board, before it: found in place on the next draw", () => {
    const decorations = layer();
    decorations.update(decoState([{ plugin: "p", key: "k", fold: ["a"], data: "Summary" }]), row);
    expect(decoShape()).toBe("u {[k] a b c} u2 {d}");
    const changes = watch();
    decorations.update(decoState([{ plugin: "p", key: "k", fold: ["a"], data: "Summary" }]), row);
    groupBoards(document.getElementById("deco")!);
    expect(changes()).toBe(0);
  });
});
