// @vitest-environment jsdom
// A board's summary (user, 2026-11-22: 「統整改成對每一塊板各做一次。每塊板各有自己一句摘要，板本身是完整、單純的板…白板右上角邊界上面。那邊可以切換」).
// The page side of it, in the notes board style: a plugin's decoration can be the summary of the board it sits in (`boardSummary` on its
// renderer). A past board with a ready summary shows the summary and folds its rows; the newest shows its rows (the board as it is, the 70vh cap
// and its own scroll untouched); a switch on the board's top-left edge (`.board-tab`, a list child before its board) goes between the two, and the
// choice is kept by summary. A summary that is not ready, the Bubble style, a subagent's view and a renderer with no `boardSummary` are as before.
// jsdom only: no window, no focus taken. The plugin's own cases (what its card draws, when its program part summarizes) are in
// builtin-plugins/botling.catchup/test.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readChatCss } from "../../../Web/test/helpers/chat-css";
import { DecorationLayer, type DecorationRenderer, type PlacedContext } from "../../../Web/src/decorations";
import { boardMode, setBoardMode } from "../../../Web/src/board-summary";
import { dictionaries, setLanguage, t } from "../../../Web/src/i18n";
import { firstRow, lastRow, nextRow, prevRow, rowsOf, unitId } from "../../../Web/src/rows";
import { groupBoards } from "../../../Web/src/turns";
import type { ChatState, DecorationView, MessageView } from "../../../Web/src/types";

globalThis.CSS ??= { escape: (value: string) => value } as unknown as typeof CSS;

/** u a b c | u2 d: the first board (a b c) is past, the second (d) is the newest. */
const IDS = ["u", "a", "b", "c", "u2", "d"];
const view = (id: string): MessageView => ({
  id, role: id.startsWith("u") ? "user" : "bot", text: id, stamp: null, avatar: null, choices: null, chosen: null, answer: null, open: false,
  attachments: null, replyTo: null, replyPreview: null, openable: false,
});
let bot = "";
let count = 0;
let list: HTMLElement;
let layer: DecorationLayer;
let ready: boolean | undefined;
let asked: number;
let contexts: PlacedContext[];
let current: DecorationView[];
let currentExtra: Partial<ChatState>;

const row = (id: string) => list.querySelector<HTMLElement>(`[data-id="${id}"]`);
const summary = (key = "k1") => list.querySelector<HTMLElement>(`.decoration-extra[data-key="${key}"]`);
const tab = () => list.querySelector<HTMLElement>(":scope > .board-tab");
const button = () => tab()?.querySelector<HTMLButtonElement>("button") ?? null;
const folded = () => IDS.filter((id) => row(id)?.classList.contains("decoration-folded"));
const boardOf = (id: string) => row(id)!.closest<HTMLElement>(".board")!;
const past = (key = "k1"): DecorationView => ({ plugin: "p", key, fold: ["a", "b", "c"], data: "Summary of a b c" });
const newest = (key = "k2"): DecorationView => ({ plugin: "p", key, fold: ["d"], data: "Summary of d" });

const state = (decorations: DecorationView[], extra: Partial<ChatState> = {}): ChatState => ({
  botID: bot, botName: "Garden", messages: IDS.map(view), working: false, avatar: "", placeholder: "", replyingTo: null, pendingFiles: [], components: {},
  chatStyle: "board", decorations, ...extra,
});
/** What the page does after a state: the decorations are placed, then the rows are sorted into boards (and the switches made). */
const refresh = (decorations: DecorationView[] = current, extra: Partial<ChatState> = currentExtra) => {
  current = decorations;
  currentExtra = extra;
  layer.update(state(decorations, extra), row);
  groupBoards(list, true);
};
const rowsHtml = IDS.map((id) => `<div class="row ${id.startsWith("u") ? "user" : "bot"}" data-id="${id}"></div>`).join("");

/** A fresh list and layer (the page just opened), whose renderer says `answer` for `boardSummary` (null: it has none). */
function build(answer: boolean | null = true) {
  document.getElementById("deco")?.remove();
  list = document.createElement("div");
  list.id = "deco";
  list.innerHTML = rowsHtml;
  document.body.append(list);
  ready = answer ?? undefined;
  asked = 0;
  contexts = [];
  current = [];
  currentExtra = {};
  layer = new DecorationLayer();
  const renderer: DecorationRenderer = {
    draw: (root, decoration, context) => {
      contexts.push(context);
      if (root.textContent !== String(decoration.data)) root.textContent = String(decoration.data);
    },
  };
  if (answer !== null) renderer.boardSummary = () => { asked++; return ready; };
  layer.register("p", renderer);
  // The page redraws the decorations and sorts the boards again when the switch is pressed (main.ts); the test does the same.
  list.addEventListener("ccb-board-mode", () => refresh());
  groupBoards(list, true);
}

beforeEach(() => {
  count++;
  bot = `board-summary-${count}`;
  setLanguage("en");
  build();
});

describe("a ready summary of a past board", () => {
  it("shows the summary and folds the board's rows; a switch sits right before the board, on its top-right edge", () => {
    refresh([past()]);
    expect(folded()).toEqual(["a", "b", "c"]);
    expect(summary()!.hidden).toBe(false);
    expect(summary()!.dataset.boardMode).toBe("summary");
    expect(boardOf("a").contains(summary()!)).toBe(true);
    expect(tab()).not.toBeNull();
    expect(tab()!.nextElementSibling).toBe(boardOf("a"));
    // The newest board has none of it: nothing summarizes it.
    expect(list.querySelectorAll(".board-tab")).toHaveLength(1);
  });

  it("the switch is an icon with a tooltip and a label (no letters on it), and says what it will do: show the whole board", () => {
    refresh([past()]);
    const press = button()!;
    expect(press.querySelector("svg")).not.toBeNull();
    expect(press.textContent!.trim()).toBe("");
    expect(press.getAttribute("aria-label")).toBe(t("board.showFull"));
    expect(press.title).toBe(t("board.showFull"));
    expect(press.dataset.mode).toBe("summary");
    expect(press.type).toBe("button");
  });

  it("its icon changes with what pressing will show: lines (the whole board) from the summary, a sparkle (the summary) from the board", () => {
    refresh([past()]);
    const lines = button()!.querySelector("path")!.getAttribute("d");
    button()!.click();
    const sparkle = button()!.querySelector("path")!.getAttribute("d");
    expect(lines).toMatch(/^M2\.5 4h11/);
    expect(sparkle).not.toBe(lines);
    expect(button()!.querySelectorAll("svg")).toHaveLength(1);
  });

  it("its words are in both languages and differ from each other", () => {
    for (const lang of ["en", "zh-Hant"] as const) {
      for (const key of ["board.showFull", "board.showSummary"] as const) expect(dictionaries[lang][key], `${lang} ${key}`).toBeTruthy();
    }
    expect(dictionaries.en["board.showFull"]).not.toBe(dictionaries.en["board.showSummary"]);
    expect(dictionaries["zh-Hant"]["board.showFull"]).not.toBe(dictionaries["zh-Hant"]["board.showSummary"]);
  });

  it("pressing the switch shows the board as it is (rows back, summary away), pressing again the summary; the switch says the other thing each time", () => {
    refresh([past()]);
    button()!.click();
    expect(folded()).toEqual([]);
    expect(summary()!.hidden).toBe(true);
    expect(summary()!.dataset.boardMode).toBe("original");
    expect(button()!.dataset.mode).toBe("original");
    expect(button()!.getAttribute("aria-label")).toBe(t("board.showSummary"));
    expect(button()!.title).toBe(t("board.showSummary"));
    button()!.click();
    expect(folded()).toEqual(["a", "b", "c"]);
    expect(summary()!.hidden).toBe(false);
    expect(button()!.dataset.mode).toBe("summary");
    expect(button()!.getAttribute("aria-label")).toBe(t("board.showFull"));
  });

  it("the choice stays through the next states (a reply streaming, an older page put in front) and through a chat opened again", () => {
    refresh([past()]);
    button()!.click();
    refresh([past()], { working: true });
    refresh([past()], { messages: [...IDS.map(view), view("e")] });
    expect(folded()).toEqual([]);
    expect(button()!.dataset.mode).toBe("original");
    // Back in the chat: a new list and layer, the same chat and the same summary.
    build();
    refresh([past()]);
    expect(folded()).toEqual([]);
    expect(summary()!.hidden).toBe(true);
    expect(button()!.dataset.mode).toBe("original");
  });

  it("the choice is the summary's own: another summary, or another chat, starts from the default", () => {
    refresh([past()]);
    button()!.click();
    expect(folded()).toEqual([]);
    refresh([past("other")]);
    expect(folded()).toEqual(["a", "b", "c"]);
    bot = `${bot}-elsewhere`;
    refresh([past()]);
    expect(folded()).toEqual(["a", "b", "c"]);
  });

  it("a line of the summary's sources shown on its own (the viewer's jump) shows the board as it is", () => {
    refresh([past()]);
    expect(folded()).toEqual(["a", "b", "c"]);
    // No groupBoards here: the reveal itself tells the page (the `ccb-board-mode` event) to sort the boards again, so the switch says so at once.
    contexts.at(-1)!.reveal("b");
    expect(folded()).toEqual([]);
    expect(button()!.dataset.mode).toBe("original");
    expect(button()!.getAttribute("aria-label")).toBe(t("board.showSummary"));
  });
});

describe("the newest board", () => {
  it("shows its rows by default (the board as it is), with the summary kept away; the switch is there to show the summary", () => {
    refresh([newest()]);
    expect(folded()).toEqual([]);
    expect(summary("k2")!.hidden).toBe(true);
    expect(summary("k2")!.dataset.boardMode).toBe("original");
    expect(tab()!.nextElementSibling).toBe(boardOf("d"));
    expect(button()!.dataset.mode).toBe("original");
    expect(button()!.getAttribute("aria-label")).toBe(t("board.showSummary"));
    button()!.click();
    expect(folded()).toEqual(["d"]);
    expect(summary("k2")!.hidden).toBe(false);
  });

  it("a board that was the newest is past once your next line comes: it turns to its summary", () => {
    const before = { messages: ["u", "a", "b", "c"].map(view) };
    refresh([past()], before);
    expect(folded()).toEqual([]);
    refresh([past()], {});
    expect(folded()).toEqual(["a", "b", "c"]);
  });

  it("a choice made while it was the newest stays (the default would have been the other)", () => {
    const before = { messages: ["u", "a", "b", "c"].map(view) };
    refresh([past()], before);
    expect(folded()).toEqual([]);
    button()!.click();
    expect(folded()).toEqual(["a", "b", "c"]);
    refresh([past()], before);
    expect(folded()).toEqual(["a", "b", "c"]);
    refresh([past()], {});
    expect(folded()).toEqual(["a", "b", "c"]);
  });
});

describe("no summary to show", () => {
  it("a summary that is not ready (still writing, or failed): the rows stay, its card is away, no switch; the board is a board", () => {
    build(false);
    refresh([past()]);
    expect(folded()).toEqual([]);
    expect(summary()!.hidden).toBe(true);
    expect(summary()!.dataset.boardMode).toBeUndefined();
    expect(tab()).toBeNull();
    expect(boardOf("a").classList.contains("board-empty")).toBe(false);
    expect(row("a")!.hidden).toBe(false);
  });

  it("a summary that was ready and fails to come back (the renderer says not ready now): the rows return, the switch goes", () => {
    refresh([past()]);
    expect(folded()).toEqual(["a", "b", "c"]);
    ready = false;
    refresh([past()]);
    expect(folded()).toEqual([]);
    expect(tab()).toBeNull();
    expect(summary()!.hidden).toBe(true);
    ready = true;
    refresh([past()]);
    expect(folded()).toEqual(["a", "b", "c"]);
    expect(summary()!.hidden).toBe(false);
    expect(button()).not.toBeNull();
  });

  it("no decoration at all: no switch, nothing folded, the boards are as they were", () => {
    refresh([]);
    expect(tab()).toBeNull();
    expect(list.querySelectorAll(".board")).toHaveLength(2);
    expect(folded()).toEqual([]);
  });

  it("a short board with no summary has no switch while a long one next to it has", () => {
    refresh([past()]);
    expect(list.querySelectorAll(".board-tab")).toHaveLength(1);
    expect(boardOf("d").previousElementSibling!.classList.contains("board-tab")).toBe(false);
  });

  it("a summary that goes (its decoration is removed): the rows return and the switch goes, the board stays", () => {
    refresh([past()]);
    refresh([]);
    expect(folded()).toEqual([]);
    expect(tab()).toBeNull();
    expect(summary()).toBeNull();
    expect(list.querySelectorAll(".board")).toHaveLength(2);
  });
});

describe("where the notes board's summary is not asked for", () => {
  it.each([
    ["the Bubble style", { chatStyle: "bubble" as const }],
    ["a chat with no style", { chatStyle: null }],
  ])("%s: the renderer is not asked, the decoration folds its lines as it always did, with no switch", (_label, extra) => {
    refresh([past()], extra);
    expect(asked).toBe(0);
    expect(folded()).toEqual(["a", "b", "c"]);
    expect(summary()!.hidden).toBe(false);
    expect(summary()!.dataset.boardMode).toBeUndefined();
    expect(tab()).toBeNull();
  });

  it("a subagent's view draws no decoration at all, so the renderer is not asked and there is no switch", () => {
    refresh([past()], { subagent: { name: "Helper" } as unknown as ChatState["subagent"] });
    expect(asked).toBe(0);
    expect(summary()).toBeNull();
    expect(tab()).toBeNull();
    expect(folded()).toEqual([]);
  });

  it("a plugin whose renderer has no `boardSummary` folds as it always did in the board style too: no switch, its card shown", () => {
    build(null);
    refresh([past()]);
    expect(folded()).toEqual(["a", "b", "c"]);
    expect(summary()!.hidden).toBe(false);
    expect(summary()!.dataset.boardMode).toBeUndefined();
    expect(tab()).toBeNull();
  });

  it("the style changing to Bubble after a summary was shown: the card's mode is cleared and the switch goes; the rows are folded by the decoration as before", () => {
    refresh([past()]);
    expect(tab()).not.toBeNull();
    refresh([past()], { chatStyle: "bubble" });
    groupBoards(list, false);
    expect(tab()).toBeNull();
    expect(list.querySelector(".board")).toBeNull();
    expect(summary()!.dataset.boardMode).toBeUndefined();
    expect(summary()!.hidden).toBe(false);
    expect(folded()).toEqual(["a", "b", "c"]);
  });

  it("choosing the Bubble style takes every switch off the list with the boards", () => {
    refresh([past(), newest()]);
    expect(list.querySelectorAll(".board-tab")).toHaveLength(2);
    groupBoards(list, false);
    expect(list.querySelector(".board-tab, .board")).toBeNull();
    expect([...list.children].filter((node) => (node as HTMLElement).dataset.id).map((node) => (node as HTMLElement).dataset.id)).toEqual(IDS);
  });
});

describe("the page's own walks do not meet the switch", () => {
  it("rows.ts steps over it: the first and last row, the next and the one before, every row in order; it is not a unit with an id", () => {
    refresh([past(), newest()]);
    expect(list.querySelectorAll(".board-tab")).toHaveLength(2);
    expect(rowsOf(list).map((node) => node.dataset.id ?? node.className)).toEqual(["u", "decoration-extra", "a", "b", "c", "u2", "decoration-extra", "d"]);
    expect(firstRow(list)!.dataset.id).toBe("u");
    expect(lastRow(list)!.dataset.id).toBe("d");
    expect(nextRow(row("u")!)!.classList.contains("decoration-extra")).toBe(true);
    expect(prevRow(row("u2")!)!.dataset.id).toBe("c");
    expect(nextRow(row("c")!)!.dataset.id).toBe("u2");
    expect(nextRow(row("u2")!)!.classList.contains("decoration-extra")).toBe(true);
    expect(unitId(tab()!)).toBeNull();
    // The newest board is still the list's last child: the follow of its bottom looks there.
    expect(list.lastElementChild).toBe(boardOf("d"));
  });

  it("the switch is hidden while its board shows nothing (every row hidden), and back with the rows", () => {
    refresh([past()]);
    button()!.click();
    for (const id of ["a", "b", "c"]) row(id)!.hidden = true;
    groupBoards(list, true);
    expect(boardOf("a").classList.contains("board-empty")).toBe(true);
    expect(tab()!.hidden).toBe(true);
    for (const id of ["a", "b", "c"]) row(id)!.hidden = false;
    groupBoards(list, true);
    expect(boardOf("a").classList.contains("board-empty")).toBe(false);
    expect(tab()!.hidden).toBe(false);
  });

  it("the same state again changes nothing in the list: no node moved, no attribute written (the switch and the summary's marks included)", () => {
    refresh([past(), newest()]);
    button()!.click();
    const watch = new MutationObserver(() => {});
    watch.observe(list, { childList: true, attributes: true, subtree: true, characterData: true });
    refresh();
    refresh();
    expect(watch.takeRecords().map((record) => `${record.type} ${(record.target as HTMLElement).className ?? ""} ${record.attributeName ?? ""}`)).toEqual([]);
    watch.disconnect();
  });

  it("the switch is made once and kept: the same element and the same button on the next state and when the mode changes", () => {
    refresh([past()]);
    const first = tab()!;
    const press = button()!;
    refresh([past()], { working: true });
    expect(tab()).toBe(first);
    press.click();
    expect(tab()).toBe(first);
    expect(button()).toBe(press);
  });

  it("pressing the switch only tells the page (one `ccb-board-mode` event on the list) that the redraw is due", () => {
    refresh([past()]);
    const heard = vi.fn();
    list.addEventListener("ccb-board-mode", heard);
    button()!.click();
    expect(heard).toHaveBeenCalledTimes(1);
  });
});

describe("the stylesheet", () => {
  const board = readFileSync(join(__dirname, "../../../Web/src/chat/07-notes-board.css"), "utf8");
  const page = readFileSync(join(__dirname, "../../../Web/src/chat/01-page-and-messages.css"), "utf8");
  const css = readChatCss();
  const ON = "body.chat-board";

  it("the switch is a zero-height list item before its board, on the board's top edge: the gap before the board is the same with it as without", () => {
    const anchor = board.match(/\n(body\.chat-board #messages > \.board-tab) \{([^}]*)\}/);
    expect(anchor, "a rule for the switch's anchor").not.toBeNull();
    expect(anchor![2]).toMatch(/position: relative/);
    expect(anchor![2]).toMatch(/height: 0/);
    expect(anchor![2]).toMatch(/margin-bottom: calc\(-1 \* var\(--messages-gap\)\)/);
    expect(page).toMatch(/#messages \{[^}]*--messages-gap: 14px;[^}]*gap: var\(--messages-gap\);/);
    expect(board).toMatch(/body\.chat-board #messages > \.board-tab\[hidden\] \{ display: none; \}/);
  });

  it("the button hangs over the board's top edge at its left (user, 2026-11-22: 「放到左邊」), and every rule of it is under `body.chat-board`", () => {
    const button = board.match(/\n(body\.chat-board \.board-tab-button) \{([^}]*)\}/);
    expect(button, "a rule for the button").not.toBeNull();
    expect(button![2]).toMatch(/position: absolute/);
    expect(button![2]).toMatch(/top: -\d+px/);
    expect(button![2]).toMatch(/(?:^|[;\s])left: \d+px/);
    expect(button![2]).not.toMatch(/(?:^|[;\s])right:/);
    for (const selector of board.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{/g)) {
      for (const part of selector[1]!.split(",")) if (part.includes("board-tab")) expect(part.trim().startsWith(ON), part).toBe(true);
    }
  });

  it("a hidden decoration is away even though its own plugin gives it a display", () => {
    expect(css).toMatch(/\.decoration-extra\[hidden\] \{ display: none; \}/);
  });

  it("the board itself is as it was: one height cap, its own scroll, `.board-empty` takes no room (the original content is the board now)", () => {
    expect(board).toMatch(/body\.chat-board #messages > \.board \{[^}]*max-height: var\(--board-max\);[^}]*overflow-y: auto;/);
    expect(board).toMatch(/body\.chat-board #messages > \.board\.board-empty \{ display: contents; \}/);
    expect([...board.matchAll(/max-height\s*:\s*([^;}]*)/g)].map((match) => match[1]!.trim())).toEqual(["var(--board-max)"]);
  });
});

describe("probes (review of 2026-11-22)", () => {
  it("a list that starts with a board (its line of yours not loaded): the switch is the list's first child, and still no row", () => {
    row("u")!.remove();
    refresh([past()], { messages: IDS.filter((id) => id !== "u").map(view) });
    expect(list.firstElementChild!.classList.contains("board-tab")).toBe(true);
    expect(firstRow(list)).toBe(summary());
    expect(prevRow(firstRow(list)!)).toBeNull();
    expect(rowsOf(list).some((node) => node.classList.contains("board-tab"))).toBe(false);
    expect(folded()).toEqual(["a", "b", "c"]);
  });

  it("at most 400 choices are kept: the one chosen longest ago goes back to its default; choosing one again makes it the newest", () => {
    const key = (n: number) => `${bot}-evict-${n}`;
    for (let n = 0; n < 400; n++) setBoardMode(key(n), "original");
    expect(boardMode(key(0), false)).toBe("original");
    setBoardMode(key(0), "original");
    setBoardMode(key(400), "original");
    expect(boardMode(key(0), false)).toBe("original");
    expect(boardMode(key(1), false)).toBe("summary");
    expect(boardMode(key(1), true)).toBe("original");
    expect(boardMode(key(2), false)).toBe("original");
    expect(boardMode(key(400), false)).toBe("original");
  });
});
