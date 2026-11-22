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
import { ASK_LIMIT_MS, boardMode, resetBoardAsks, setBoardMode } from "../../../Web/src/board-summary";
import { chatStyleOf } from "../../../Web/src/chat-style";
import { dictionaries, setLanguage, t } from "../../../Web/src/i18n";
import { firstRow, lastRow, nextRow, prevRow, rowsOf, unitId } from "../../../Web/src/rows";
import { groupBoards, watchBoards } from "../../../Web/src/turns";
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
/** What the renderer's `boardState` says (a summary still writing, or failed), and what its `boardAsk` answers. */
let status: { status: "loading" | "failed" | "stale"; run: number } | undefined;
let askAnswer: () => Promise<boolean>;
let asks: Array<[string, string]>;

const row = (id: string) => list.querySelector<HTMLElement>(`[data-id="${id}"]`);
const summary = (key = "k1") => list.querySelector<HTMLElement>(`.decoration-extra[data-key="${key}"]`);
const tab = () => list.querySelector<HTMLElement>(":scope > .board-tab");
const button = () => tab()?.querySelector<HTMLButtonElement>("button") ?? null;
/** The switch of the board that holds row `id`. */
const tabOf = (id: string) => boardOf(id).previousElementSibling as HTMLElement | null;
const buttonOf = (id: string) => tabOf(id)?.querySelector<HTMLButtonElement>("button") ?? null;
const tabs = () => [...list.querySelectorAll<HTMLElement>(":scope > .board-tab")];
/** The second button of a board's switch: asks again for a summary that is stale (the board grew after it). */
const redoOf = (id: string) => tabOf(id)?.querySelector<HTMLButtonElement>(":scope > button.board-tab-redo") ?? null;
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
  const next = state(decorations, extra);
  layer.update(next, row);
  // As the page does: the boards are made only in the board style, and not in a subagent's view.
  groupBoards(list, chatStyleOf(next.chatStyle) === "board" && !next.subagent);
};
const rowsHtml = IDS.map((id) => `<div class="row ${id.startsWith("u") ? "user" : "bot"}" data-id="${id}"></div>`).join("");

/** A fresh list and layer (the page just opened), whose renderer says `answer` for `boardSummary` (null: it has none); `canAsk` false: it has no `boardAsk`. */
function build(answer: boolean | null = true, canAsk = true) {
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
  status = undefined;
  asks = [];
  askAnswer = async () => true;
  layer = new DecorationLayer();
  const renderer: DecorationRenderer = {
    draw: (root, decoration, context) => {
      contexts.push(context);
      if (root.textContent !== String(decoration.data)) root.textContent = String(decoration.data);
    },
  };
  if (answer !== null) {
    renderer.boardSummary = () => { asked++; return ready; };
    renderer.boardState = () => status;
    if (canAsk) renderer.boardAsk = (head, st) => { asks.push([head, st.botID]); return askAnswer(); };
  }
  layer.register("p", renderer);
  // The page redraws the decorations and sorts the boards again when the switch is pressed (main.ts: `watchBoards`); the test wires the same.
  watchBoards(list, () => refresh(), (head) => layer.ask(head), () => layer.canAsk());
  groupBoards(list, true);
}

beforeEach(() => {
  count++;
  bot = `board-summary-${count}`;
  // The asks in flight are kept by your line's id, which every test reuses.
  resetBoardAsks();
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
    // The newest board has its own switch (every board has one, 2026-11-22), with nothing to switch to yet.
    expect(tabs()).toHaveLength(2);
    expect(buttonOf("d")!.dataset.mode).toBe("idle");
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
    expect(tabOf("d")!.nextElementSibling).toBe(boardOf("d"));
    expect(buttonOf("d")!.dataset.mode).toBe("original");
    expect(buttonOf("d")!.getAttribute("aria-label")).toBe(t("board.showSummary"));
    buttonOf("d")!.click();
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
  it("a summary that is not ready (still writing, or failed): the rows stay, its card is away, the switch has nothing to switch to; the board is a board", () => {
    build(false);
    refresh([past()]);
    expect(folded()).toEqual([]);
    expect(summary()!.hidden).toBe(true);
    expect(summary()!.dataset.boardMode).toBeUndefined();
    // The board has its switch all the same, with nothing to show yet: pressing it asks for a summary.
    expect(buttonOf("a")!.dataset.mode).toBe("idle");
    expect(boardOf("a").classList.contains("board-empty")).toBe(false);
    expect(row("a")!.hidden).toBe(false);
  });

  it("a summary that was ready and fails to come back (the renderer says not ready now): the rows return, the switch is idle again", () => {
    refresh([past()]);
    expect(folded()).toEqual(["a", "b", "c"]);
    ready = false;
    refresh([past()]);
    expect(folded()).toEqual([]);
    expect(button()!.dataset.mode).toBe("idle");
    expect(summary()!.hidden).toBe(true);
    ready = true;
    refresh([past()]);
    expect(folded()).toEqual(["a", "b", "c"]);
    expect(summary()!.hidden).toBe(false);
    expect(button()).not.toBeNull();
  });

  it("no decoration at all: every board has an idle switch, nothing folded, the boards are as they were", () => {
    refresh([]);
    expect(tabs().map((node) => node.querySelector("button")!.dataset.mode)).toEqual(["idle", "idle"]);
    expect(list.querySelectorAll(".board")).toHaveLength(2);
    expect(folded()).toEqual([]);
  });

  it("a board with no summary has a switch like the one next to it that has one (the latest, a short one, an old one)", () => {
    refresh([past()]);
    expect(tabs()).toHaveLength(2);
    expect(buttonOf("a")!.dataset.mode).toBe("summary");
    expect(buttonOf("d")!.dataset.mode).toBe("idle");
    expect(boardOf("d").previousElementSibling!.classList.contains("board-tab")).toBe(true);
  });

  it("a summary that goes (its decoration is removed): the rows return and the switch is idle again, the board stays", () => {
    refresh([past()]);
    refresh([]);
    expect(folded()).toEqual([]);
    expect(button()!.dataset.mode).toBe("idle");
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

  it("a plugin whose renderer has no `boardSummary` folds as it always did in the board style too: its card shown; the board's switch is idle when another plugin can ask", () => {
    build(null);
    refresh([past()]);
    expect(folded()).toEqual(["a", "b", "c"]);
    expect(summary()!.hidden).toBe(false);
    expect(summary()!.dataset.boardMode).toBeUndefined();
    // Nothing in this page can make a summary: no switch on a board that has none (review of 2026-11-22: not one that can only fail).
    expect(tabs()).toHaveLength(0);
    // A second plugin that can ask (and draws no board summary of its own): the boards get the idle switch, the folding is unchanged.
    layer.register("q", { draw: () => {}, boardAsk: async () => false });
    refresh([past()]);
    expect(folded()).toEqual(["a", "b", "c"]);
    expect(summary()!.dataset.boardMode).toBeUndefined();
    expect(buttonOf("a")!.dataset.mode).toBe("idle");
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

describe("every board has the switch (user, 2026-11-22: 「每一個白板都可以按…我可以手動觸發的」)", () => {
  it("a board with at least one reply row has one, short or long, past or newest; the Bubble style and a subagent's view have none", () => {
    refresh([]);
    expect(tabs()).toHaveLength(2);
    expect(tabs().map((node) => node.nextElementSibling)).toEqual([boardOf("a"), boardOf("d")]);
    refresh([], { chatStyle: "bubble" });
    expect(tabs()).toHaveLength(0);
    refresh([], { chatStyle: "board", subagent: { name: "Helper" } as unknown as ChatState["subagent"] });
    expect(tabs()).toHaveLength(0);
  });

  it("a board with no reply row has none: a typing row, a call-in line, or a board that holds only a row of another kind", () => {
    list.innerHTML = `<div class="row user" data-id="u"></div><div class="row bot typing" data-id="t"></div>`
      + `<div class="row user" data-id="u2"></div><div class="row bot" data-id="d"></div>`;
    groupBoards(list, true);
    expect(tabs()).toHaveLength(1);
    expect(tabs()[0]!.nextElementSibling).toBe(boardOf("d"));
  });

  it("a board whose rows are all hidden (it shows nothing) has its switch hidden too", () => {
    refresh([]);
    for (const id of ["a", "b", "c"]) row(id)!.hidden = true;
    groupBoards(list, true);
    expect(tabOf("a")!.hidden).toBe(true);
    expect(tabOf("d")!.hidden).toBe(false);
  });

  it("an idle switch is an icon with a tooltip and a label (no letters), says it will make a summary, and is not the summary's wording", () => {
    refresh([]);
    const press = buttonOf("a")!;
    expect(press.dataset.mode).toBe("idle");
    expect(press.querySelector("svg")).not.toBeNull();
    expect(press.textContent!.trim()).toBe("");
    expect(press.title).toBe(t("board.summarize"));
    expect(press.getAttribute("aria-label")).toBe(t("board.summarize"));
    for (const lang of ["en", "zh-Hant"] as const) {
      for (const key of ["board.summarize", "board.summarizing", "board.summarizeFailed"] as const) expect(dictionaries[lang][key], `${lang} ${key}`).toBeTruthy();
      expect(new Set(["board.summarize", "board.summarizing", "board.summarizeFailed", "board.showFull", "board.showSummary"].map((key) => dictionaries[lang][key as "board.summarize"])).size).toBe(5);
    }
  });

  it("each state has its own icon: idle, busy (a spinner) and failed all differ from each other and from the summary/original icons", () => {
    refresh([]);
    const idle = buttonOf("a")!.innerHTML;
    buttonOf("a")!.click();
    const busy = buttonOf("a")!.innerHTML;
    expect(buttonOf("a")!.querySelector(".board-tab-spinner")).not.toBeNull();
    status = { status: "failed", run: 5 };
    refresh([past()]);
    ready = false;
    refresh([past()]);
    const failed = buttonOf("a")!.innerHTML;
    expect(new Set([idle, busy, failed]).size).toBe(3);
    expect(buttonOf("a")!.querySelectorAll("svg")).toHaveLength(1);
  });
});

describe("pressing the switch of a board with no summary asks for one", () => {
  it("the press goes busy at once (an icon, no text, aria-busy, a tooltip), tells the page with one `ccb-board-ask` event naming your line, and asks the renderer once", async () => {
    const heard = vi.fn();
    list.addEventListener("ccb-board-ask", (event) => heard((event as CustomEvent).detail));
    refresh([]);
    buttonOf("a")!.click();
    expect(heard).toHaveBeenCalledTimes(1);
    expect(heard).toHaveBeenCalledWith({ head: "u" });
    expect(buttonOf("a")!.dataset.mode).toBe("busy");
    expect(buttonOf("a")!.textContent!.trim()).toBe("");
    expect(buttonOf("a")!.getAttribute("aria-busy")).toBe("true");
    expect(buttonOf("a")!.title).toBe(t("board.summarizing"));
    expect(asks).toEqual([["u", bot]]);
    expect(buttonOf("d")!.dataset.mode).toBe("idle");
    await Promise.resolve();
  });

  it("the other board's own line is the one asked about: the newest board names u2", () => {
    refresh([]);
    buttonOf("d")!.click();
    expect(asks).toEqual([["u2", bot]]);
  });

  it("a second press while it is busy does nothing: no event, no second ask (a double tap, a state in between)", () => {
    refresh([]);
    const heard = vi.fn();
    list.addEventListener("ccb-board-ask", heard);
    const press = buttonOf("a")!;
    press.click();
    press.click();
    refresh([], { working: true });
    buttonOf("a")!.click();
    expect(heard).toHaveBeenCalledTimes(1);
    expect(asks).toHaveLength(1);
  });

  it("while it is busy the rows stay as they are (nothing folded, no card): asking costs the board nothing", () => {
    refresh([]);
    buttonOf("a")!.click();
    expect(folded()).toEqual([]);
    expect(list.querySelectorAll(".decoration-extra")).toHaveLength(0);
    expect(boardOf("a").classList.contains("board-empty")).toBe(false);
  });

  it("the summary ready: the board turns to it, the newest board too (its default is its rows, but you asked); the switch then goes back to the rows", () => {
    refresh([]);
    buttonOf("d")!.click();
    status = { status: "loading", run: 1 };
    ready = false;
    refresh([newest()]);
    expect(buttonOf("d")!.dataset.mode).toBe("busy");
    expect(folded()).toEqual([]);
    status = undefined;
    ready = true;
    refresh([newest()]);
    expect(folded()).toEqual(["d"]);
    expect(summary("k2")!.hidden).toBe(false);
    expect(buttonOf("d")!.dataset.mode).toBe("summary");
    buttonOf("d")!.click();
    expect(folded()).toEqual([]);
    expect(buttonOf("d")!.dataset.mode).toBe("original");
    // The press was answered once: a later state does not turn it back to the summary.
    refresh([newest()], { working: true });
    expect(folded()).toEqual([]);
  });

  it("a summary that was not asked for on the newest board still starts as its rows (the default is not changed)", () => {
    refresh([newest()]);
    expect(folded()).toEqual([]);
    expect(buttonOf("d")!.dataset.mode).toBe("original");
  });

  it("the summary ready on a past board: the summary shows (its default), and a later press still goes to the board as it is", () => {
    refresh([]);
    buttonOf("a")!.click();
    refresh([past()]);
    expect(folded()).toEqual(["a", "b", "c"]);
    buttonOf("a")!.click();
    expect(folded()).toEqual([]);
    expect(asks).toHaveLength(1);
  });

  it("the ready summary of another board does not answer this press", () => {
    refresh([]);
    buttonOf("d")!.click();
    refresh([past()]);
    expect(buttonOf("d")!.dataset.mode).toBe("busy");
    expect(buttonOf("a")!.dataset.mode).toBe("summary");
  });

  it("a summary still being written that you did not ask for (the automatic one) shows busy too, and is not a press", () => {
    status = { status: "loading", run: 3 };
    ready = false;
    refresh([past()]);
    expect(buttonOf("a")!.dataset.mode).toBe("busy");
    buttonOf("a")!.click();
    expect(asks).toEqual([]);
  });
});

describe("a failed ask", () => {
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  it("the renderer says it did not start (false): the switch is failed, with a tooltip, still an icon", async () => {
    askAnswer = async () => false;
    refresh([]);
    buttonOf("a")!.click();
    await settle();
    expect(buttonOf("a")!.dataset.mode).toBe("failed");
    expect(buttonOf("a")!.title).toBe(t("board.summarizeFailed"));
    expect(buttonOf("a")!.textContent!.trim()).toBe("");
    expect(buttonOf("d")!.dataset.mode).toBe("idle");
  });

  it("the call itself failed (a rejection, a plugin that throws): the same, and the page does not throw", async () => {
    askAnswer = () => Promise.reject(new Error("program part restarting"));
    refresh([]);
    buttonOf("a")!.click();
    await settle();
    expect(buttonOf("a")!.dataset.mode).toBe("failed");
  });

  it("nothing in the page can ask (no renderer with `boardAsk`, e.g. Chat summaries turned off): a board with no summary has no switch, not one that can only fail", () => {
    build(null);
    refresh([]);
    expect(tabs()).toHaveLength(0);
    // A ready summary still has its switch (summary and rows), even when nothing can make a new one; the board without one has none.
    build(true, false);
    refresh([past()]);
    expect(tabs()).toHaveLength(1);
    expect(buttonOf("a")!.dataset.mode).toBe("summary");
    expect(tabOf("d")?.classList.contains("board-tab") ?? false).toBe(false);
    // The page that can ask (the same renderer with `boardAsk`) has both.
    build(true, true);
    refresh([past()]);
    expect(tabs()).toHaveLength(2);
  });

  it("the renderer that could ask goes away after the switch was drawn: the press is not answered by a spinner for good, and the switch goes", async () => {
    refresh([]);
    layer.register("p", { draw: () => {} });
    buttonOf("a")!.click();
    await settle();
    expect(tabs()).toHaveLength(0);
  });

  it("pressing a failed switch asks again (one more ask, busy again) and the answer then is the new one", async () => {
    let answer = false;
    askAnswer = async () => answer;
    refresh([]);
    buttonOf("a")!.click();
    await settle();
    expect(buttonOf("a")!.dataset.mode).toBe("failed");
    answer = true;
    buttonOf("a")!.click();
    expect(buttonOf("a")!.dataset.mode).toBe("busy");
    await settle();
    expect(asks).toHaveLength(2);
    expect(buttonOf("a")!.dataset.mode).toBe("busy");
  });

  it("the summary itself failed (a user-asked one, the renderer says `failed`): failed with a tooltip; a pressed retry waits for a newer run, not the old failure", () => {
    status = { status: "failed", run: 4 };
    ready = false;
    refresh([past()]);
    expect(buttonOf("a")!.dataset.mode).toBe("failed");
    expect(buttonOf("a")!.title).toBe(t("board.summarizeFailed"));
    buttonOf("a")!.click();
    expect(buttonOf("a")!.dataset.mode).toBe("busy");
    // The page still shows the old failure (the same run): the press is not answered by it.
    refresh([past()], { working: true });
    expect(buttonOf("a")!.dataset.mode).toBe("busy");
    // A newer run that failed too (it never showed as loading): failed again.
    status = { status: "failed", run: 9 };
    refresh([past()], { working: false });
    expect(buttonOf("a")!.dataset.mode).toBe("failed");
  });

  it("a failure the renderer does not report (an automatic one) leaves the switch idle, as it was", () => {
    status = undefined;
    ready = false;
    refresh([past()]);
    expect(buttonOf("a")!.dataset.mode).toBe("idle");
  });

  it("a press that is never answered turns failed at the limit by itself: no later state of the chat is needed to show it", async () => {
    vi.useFakeTimers();
    try {
      refresh([]);
      buttonOf("a")!.click();
      await Promise.resolve();
      vi.advanceTimersByTime(ASK_LIMIT_MS - 1000);
      expect(buttonOf("a")!.dataset.mode).toBe("busy");
      vi.advanceTimersByTime(2000);
      expect(buttonOf("a")!.dataset.mode).toBe("failed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a press answered before the limit: the limit's timer then draws nothing again (it sorts only for an ask still waiting)", async () => {
    vi.useFakeTimers();
    try {
      refresh([]);
      buttonOf("a")!.click();
      await Promise.resolve();
      refresh([past()]);
      expect(buttonOf("a")!.dataset.mode).toBe("summary");
      const before = asked;
      vi.advanceTimersByTime(ASK_LIMIT_MS + 2000);
      expect(asked).toBe(before);
      expect(buttonOf("a")!.dataset.mode).toBe("summary");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a summary being written for your press that then goes away (the plugin dropped it: your next line found the board changed) is idle again, not busy and then failed", () => {
    vi.useFakeTimers();
    try {
      refresh([]);
      buttonOf("a")!.click();
      status = { status: "loading", run: 2 };
      ready = false;
      refresh([past()]);
      expect(buttonOf("a")!.dataset.mode).toBe("busy");
      // The decoration is gone (no summary, nothing being written): the press has nothing left to wait for.
      status = undefined;
      refresh([]);
      expect(buttonOf("a")!.dataset.mode).toBe("idle");
      vi.advanceTimersByTime(ASK_LIMIT_MS + 2000);
      refresh([], { working: true });
      expect(buttonOf("a")!.dataset.mode).toBe("idle");
      // A new press asks again.
      buttonOf("a")!.click();
      expect(asks).toHaveLength(2);
      expect(buttonOf("a")!.dataset.mode).toBe("busy");
    } finally {
      vi.useRealTimers();
    }
  });

  it("before anything is being written (the plugin has not drawn its first state yet) the press stays busy: only a summary that was written and went away ends it", () => {
    refresh([]);
    buttonOf("a")!.click();
    refresh([], { working: true });
    expect(buttonOf("a")!.dataset.mode).toBe("busy");
  });

  it("a press that is never answered (no summary, no failure) is a failure after the limit, not a spinner for good", () => {
    vi.useFakeTimers();
    try {
      refresh([]);
      buttonOf("a")!.click();
      vi.advanceTimersByTime(ASK_LIMIT_MS - 1000);
      refresh([], { working: true });
      expect(buttonOf("a")!.dataset.mode).toBe("busy");
      vi.advanceTimersByTime(2000);
      refresh([], { working: false });
      expect(buttonOf("a")!.dataset.mode).toBe("failed");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("asking costs no model call anywhere else", () => {
  it("drawing, restoring a state, toggling and opening the chat again never ask: only a press does", () => {
    refresh([past()]);
    refresh([past()], { working: true });
    buttonOf("a")!.click();
    buttonOf("a")!.click();
    build();
    refresh([past(), newest()]);
    expect(asks).toEqual([]);
  });
});

// A board that grew after its summary was made (user, 2026-11-22: 「過時後可重按重新統整」). The renderer says so through `boardState` on a READY summary
// (`stale`; `loading` or `failed` while the new one is asked for). The toggle between summary and rows is the one it always was; a second small
// button next to it, there only while the summary is stale, asks again. The old summary stays shown until the new one is ready.
describe("a stale summary: a second button asks again, the toggle is untouched", () => {
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const stale = (run = 5) => { status = { status: "stale", run }; };

  it("a ready summary the renderer calls stale has the toggle (still the summary's) and a second button: an icon with a tooltip and a label, no letters", () => {
    stale();
    refresh([past()]);
    expect(buttonOf("a")!.dataset.mode).toBe("summary");
    expect(tabOf("a")!.querySelector("button")).toBe(buttonOf("a"));
    const redo = redoOf("a")!;
    expect(redo).not.toBeNull();
    expect(redo.type).toBe("button");
    expect(redo.dataset.mode).toBe("stale");
    expect(redo.querySelector("svg")).not.toBeNull();
    expect(redo.textContent!.trim()).toBe("");
    expect(redo.title).toBe(t("board.stale"));
    expect(redo.getAttribute("aria-label")).toBe(t("board.stale"));
    expect(redo.hasAttribute("aria-busy")).toBe(false);
    expect(tabOf("a")!.querySelectorAll("button")).toHaveLength(2);
    // The other board has no summary: its one button asks for one, and it has no second.
    expect(redoOf("d")).toBeNull();
    expect(summary()!.dataset.boardStatus).toBe("stale");
  });

  it("its words are in both languages, differ from the other states', and its icon is its own (not the lines, the sparkle, the ring or the alert)", () => {
    for (const language of ["en", "zh-Hant"] as const) {
      expect(dictionaries[language]["board.stale"], language).toBeTruthy();
      for (const other of ["board.showFull", "board.showSummary", "board.summarize", "board.summarizing", "board.summarizeFailed"] as const) {
        expect(dictionaries[language]["board.stale"], `${language} ${other}`).not.toBe(dictionaries[language][other]);
      }
    }
    stale();
    refresh([past()]);
    const redoMark = redoOf("a")!.querySelector("path")!.getAttribute("d");
    const others = new Set<string | null | undefined>();
    others.add(buttonOf("a")!.querySelector("path")!.getAttribute("d"));
    buttonOf("a")!.click();
    others.add(buttonOf("a")!.querySelector("path")!.getAttribute("d"));
    others.add(buttonOf("d")!.querySelector("path")!.getAttribute("d"));
    buttonOf("d")!.click();
    others.add(buttonOf("d")!.querySelector("path")!.getAttribute("d"));
    expect(redoMark).toBeTruthy();
    expect(others.has(redoMark)).toBe(false);
  });

  it("no second button when the summary is not stale (nothing said, or only a summary being written), and it goes away again when the summary is fresh", () => {
    refresh([past()]);
    expect(redoOf("a")).toBeNull();
    expect(summary()!.dataset.boardStatus).toBeUndefined();
    stale();
    refresh([past()]);
    expect(redoOf("a")).not.toBeNull();
    status = undefined;
    refresh([past()]);
    expect(redoOf("a")).toBeNull();
    expect(summary()!.dataset.boardStatus).toBeUndefined();
    expect(tabOf("a")!.querySelectorAll("button")).toHaveLength(1);
  });

  it("the toggle still works on a stale board, both ways, and the second button stays through it", () => {
    stale();
    refresh([past()]);
    expect(folded()).toEqual(["a", "b", "c"]);
    buttonOf("a")!.click();
    expect(folded()).toEqual([]);
    expect(buttonOf("a")!.dataset.mode).toBe("original");
    expect(redoOf("a")!.dataset.mode).toBe("stale");
    buttonOf("a")!.click();
    expect(folded()).toEqual(["a", "b", "c"]);
    expect(buttonOf("a")!.dataset.mode).toBe("summary");
    expect(redoOf("a")!.dataset.mode).toBe("stale");
  });

  it("a hidden board has both buttons hidden with its switch", () => {
    stale();
    refresh([past()]);
    buttonOf("a")!.click();
    for (const id of ["a", "b", "c"]) row(id)!.hidden = true;
    groupBoards(list, true);
    expect(tabOf("a")!.hidden).toBe(true);
    for (const id of ["a", "b", "c"]) row(id)!.hidden = false;
    groupBoards(list, true);
    expect(tabOf("a")!.hidden).toBe(false);
    expect(redoOf("a")).not.toBeNull();
  });

  describe("pressing it", () => {
    it("goes busy at once (an icon, no text, aria-busy, a tooltip), tells the page with one `ccb-board-ask` event naming your line, and asks the renderer once; the toggle stays what it was", async () => {
      stale();
      refresh([past()]);
      const heard = vi.fn();
      list.addEventListener("ccb-board-ask", (event) => heard((event as CustomEvent).detail));
      redoOf("a")!.click();
      expect(heard).toHaveBeenCalledTimes(1);
      expect(heard).toHaveBeenCalledWith({ head: "u" });
      expect(asks).toEqual([["u", bot]]);
      expect(redoOf("a")!.dataset.mode).toBe("busy");
      expect(redoOf("a")!.getAttribute("aria-busy")).toBe("true");
      expect(redoOf("a")!.title).toBe(t("board.summarizing"));
      expect(redoOf("a")!.textContent!.trim()).toBe("");
      expect(redoOf("a")!.querySelector(".board-tab-spinner")).not.toBeNull();
      expect(buttonOf("a")!.dataset.mode).toBe("summary");
      expect(buttonOf("d")!.dataset.mode).toBe("idle");
      // The old summary is still what the board shows while the new one is written.
      expect(folded()).toEqual(["a", "b", "c"]);
      expect(summary()!.hidden).toBe(false);
      await Promise.resolve();
    });

    it("a second press while it is busy does nothing: no event, no second ask (a double tap, a state in between)", () => {
      stale();
      refresh([past()]);
      const heard = vi.fn();
      list.addEventListener("ccb-board-ask", heard);
      redoOf("a")!.click();
      redoOf("a")!.click();
      refresh([past()], { working: true });
      redoOf("a")!.click();
      expect(heard).toHaveBeenCalledTimes(1);
      expect(asks).toHaveLength(1);
    });

    it("the toggle works while it is busy (the old summary or the rows can be looked at), and the busy button stays", () => {
      stale();
      refresh([past()]);
      redoOf("a")!.click();
      buttonOf("a")!.click();
      expect(folded()).toEqual([]);
      expect(buttonOf("a")!.dataset.mode).toBe("original");
      expect(redoOf("a")!.dataset.mode).toBe("busy");
      buttonOf("a")!.click();
      expect(folded()).toEqual(["a", "b", "c"]);
      expect(redoOf("a")!.dataset.mode).toBe("busy");
    });

    it("the old summary is not an answer to the press: a stale ready summary drawn again does not end it, and does not turn a board shown as its rows back to the summary", () => {
      stale();
      refresh([past()]);
      buttonOf("a")!.click();
      expect(folded()).toEqual([]);
      redoOf("a")!.click();
      refresh([past()], { working: true });
      refresh([past()], { working: false });
      expect(redoOf("a")!.dataset.mode).toBe("busy");
      expect(folded()).toEqual([]);
      expect(buttonOf("a")!.dataset.mode).toBe("original");
    });

    it("while the new one is written (`loading`) it stays busy, the old summary stays shown, and nothing else is asked", () => {
      stale();
      refresh([past()]);
      redoOf("a")!.click();
      status = { status: "loading", run: 8 };
      refresh([past()]);
      expect(redoOf("a")!.dataset.mode).toBe("busy");
      expect(redoOf("a")!.getAttribute("aria-busy")).toBe("true");
      expect(folded()).toEqual(["a", "b", "c"]);
      expect(summary()!.dataset.boardStatus).toBe("loading");
      expect(asks).toHaveLength(1);
    });

    it("a refresh you did not press for (loading, with no press) shows the second button busy too", () => {
      status = { status: "loading", run: 8 };
      refresh([past()]);
      expect(redoOf("a")!.dataset.mode).toBe("busy");
      expect(asks).toEqual([]);
    });

    it("the new summary ready (another range: another decoration, no status): the board shows it, the second button is gone, the toggle goes back to the rows", () => {
      stale();
      refresh([past()]);
      redoOf("a")!.click();
      status = { status: "loading", run: 8 };
      refresh([past()]);
      status = undefined;
      const whole: DecorationView = { plugin: "p", key: "k3", fold: ["a", "b", "c"], data: "Summary of the whole board" };
      refresh([whole]);
      expect(summary("k1")).toBeNull();
      expect(summary("k3")!.hidden).toBe(false);
      expect(folded()).toEqual(["a", "b", "c"]);
      expect(redoOf("a")).toBeNull();
      expect(buttonOf("a")!.dataset.mode).toBe("summary");
      buttonOf("a")!.click();
      expect(folded()).toEqual([]);
      // The press was answered once: a later state does not turn it back to the summary or ask again.
      refresh([whole], { working: true });
      expect(folded()).toEqual([]);
      expect(asks).toHaveLength(1);
    });

    it("the newest board too: it turns to the new summary (its default is its rows, but you asked), and the old summary was never its default", () => {
      stale();
      refresh([newest()]);
      expect(folded()).toEqual([]);
      expect(redoOf("d")!.dataset.mode).toBe("stale");
      redoOf("d")!.click();
      expect(asks).toEqual([["u2", bot]]);
      status = { status: "loading", run: 8 };
      refresh([newest()]);
      expect(folded()).toEqual([]);
      status = undefined;
      refresh([{ plugin: "p", key: "k4", fold: ["d"], data: "Summary of d, whole" }]);
      expect(folded()).toEqual(["d"]);
      expect(redoOf("d")).toBeNull();
      expect(buttonOf("d")!.dataset.mode).toBe("summary");
    });

    it("a new summary the board already outgrew while it was written (ready, another range, stale itself) answers the press: the newest board turns to it, not back to its rows, and the second button is stale again", () => {
      stale();
      refresh([newest()]);
      redoOf("d")!.click();
      status = { status: "loading", run: 8 };
      refresh([newest()]);
      // Another reply came while it was written: the new summary is ready and stale at once (the renderer says `stale` for it).
      stale(8);
      refresh([{ plugin: "p", key: "k4", fold: ["d"], data: "Summary of d, whole" }]);
      expect(folded()).toEqual(["d"]);
      expect(buttonOf("d")!.dataset.mode).toBe("summary");
      expect(redoOf("d")!.dataset.mode).toBe("stale");
      expect(redoOf("d")!.hasAttribute("aria-busy")).toBe(false);
      // Answered once: the toggle still goes to the rows and stays there.
      buttonOf("d")!.click();
      refresh(undefined, { working: true });
      expect(folded()).toEqual([]);
      expect(asks).toHaveLength(1);
    });

    it("the same for a press on a board with no summary: a first summary that is stale when it arrives turns the newest board to it", () => {
      refresh([]);
      buttonOf("d")!.click();
      ready = false;
      status = { status: "loading", run: 3 };
      refresh([newest()]);
      expect(buttonOf("d")!.dataset.mode).toBe("busy");
      ready = true;
      stale(3);
      refresh([newest()]);
      expect(folded()).toEqual(["d"]);
      expect(buttonOf("d")!.dataset.mode).toBe("summary");
      expect(redoOf("d")!.dataset.mode).toBe("stale");
    });

    it("the summary being written that goes away (the plugin dropped it) and leaves the old one stale: the second button is stale again, not busy and then failed", () => {
      vi.useFakeTimers();
      try {
        stale();
        refresh([past()]);
        redoOf("a")!.click();
        status = { status: "loading", run: 8 };
        refresh([past()]);
        expect(redoOf("a")!.dataset.mode).toBe("busy");
        stale(9);
        refresh([past()]);
        expect(redoOf("a")!.dataset.mode).toBe("stale");
        expect(redoOf("a")!.hasAttribute("aria-busy")).toBe(false);
        vi.advanceTimersByTime(ASK_LIMIT_MS + 2000);
        expect(redoOf("a")!.dataset.mode).toBe("stale");
        // A new press asks again.
        redoOf("a")!.click();
        expect(asks).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("before anything is written (the plugin has not drawn its first state yet) it stays busy: only a summary that was written and went away ends it", () => {
      stale();
      refresh([past()]);
      redoOf("a")!.click();
      refresh([past()], { working: true });
      expect(redoOf("a")!.dataset.mode).toBe("busy");
    });
  });

  describe("failing", () => {
    it("the renderer says it did not start (false): the second button is failed, with a tooltip; the toggle and the old summary are as they were", async () => {
      askAnswer = async () => false;
      stale();
      refresh([past()]);
      redoOf("a")!.click();
      await settle();
      expect(redoOf("a")!.dataset.mode).toBe("failed");
      expect(redoOf("a")!.title).toBe(t("board.summarizeFailed"));
      expect(redoOf("a")!.textContent!.trim()).toBe("");
      expect(buttonOf("a")!.dataset.mode).toBe("summary");
      expect(folded()).toEqual(["a", "b", "c"]);
    });

    it("the call itself failed (a rejection): the same, and the page does not throw; pressing it asks again", async () => {
      askAnswer = () => Promise.reject(new Error("program part restarting"));
      stale();
      refresh([past()]);
      redoOf("a")!.click();
      await settle();
      expect(redoOf("a")!.dataset.mode).toBe("failed");
      askAnswer = async () => true;
      redoOf("a")!.click();
      expect(asks).toHaveLength(2);
      expect(redoOf("a")!.dataset.mode).toBe("busy");
    });

    it("the refresh failed (the renderer says `failed` on the ready summary): failed with a tooltip; a pressed retry waits for a newer run, not the old failure", () => {
      status = { status: "failed", run: 4 };
      refresh([past()]);
      expect(redoOf("a")!.dataset.mode).toBe("failed");
      expect(redoOf("a")!.title).toBe(t("board.summarizeFailed"));
      expect(buttonOf("a")!.dataset.mode).toBe("summary");
      expect(folded()).toEqual(["a", "b", "c"]);
      redoOf("a")!.click();
      expect(redoOf("a")!.dataset.mode).toBe("busy");
      refresh([past()], { working: true });
      expect(redoOf("a")!.dataset.mode).toBe("busy");
      status = { status: "failed", run: 9 };
      refresh([past()], { working: false });
      expect(redoOf("a")!.dataset.mode).toBe("failed");
      expect(asks).toHaveLength(1);
    });

    it("a press that is never answered turns failed at the limit by itself: no later state of the chat is needed", async () => {
      vi.useFakeTimers();
      try {
        stale();
        refresh([past()]);
        redoOf("a")!.click();
        await Promise.resolve();
        vi.advanceTimersByTime(ASK_LIMIT_MS - 1000);
        expect(redoOf("a")!.dataset.mode).toBe("busy");
        vi.advanceTimersByTime(2000);
        expect(redoOf("a")!.dataset.mode).toBe("failed");
        expect(buttonOf("a")!.dataset.mode).toBe("summary");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("where it is not", () => {
    it("a board whose line of yours is not loaded cannot be asked about: no second button (the toggle is there)", () => {
      row("u")!.remove();
      stale();
      refresh([past()], { messages: IDS.filter((id) => id !== "u").map(view) });
      expect(list.firstElementChild!.classList.contains("board-tab")).toBe(true);
      expect(list.firstElementChild!.querySelectorAll("button")).toHaveLength(1);
    });

    it("the Bubble style and a subagent's view draw no switch, so no second button either", () => {
      stale();
      refresh([past()], { chatStyle: "bubble" });
      expect(list.querySelector(".board-tab-redo")).toBeNull();
      refresh([past()], { chatStyle: "board", subagent: { id: "S" } as unknown as ChatState["subagent"] });
      expect(list.querySelector(".board-tab-redo")).toBeNull();
    });

    it("a summary not ready (being written, or failed) has the one button, as before: the second is only beside a ready summary", () => {
      ready = false;
      status = { status: "loading", run: 3 };
      refresh([past()]);
      expect(buttonOf("a")!.dataset.mode).toBe("busy");
      expect(tabOf("a")!.querySelectorAll("button")).toHaveLength(1);
      status = { status: "failed", run: 4 };
      refresh([past()]);
      expect(buttonOf("a")!.dataset.mode).toBe("failed");
      expect(tabOf("a")!.querySelectorAll("button")).toHaveLength(1);
      status = undefined;
      refresh([]);
      expect(buttonOf("a")!.dataset.mode).toBe("idle");
      expect(tabOf("a")!.querySelectorAll("button")).toHaveLength(1);
    });

    it("a summary the renderer says nothing about (no `boardSummary`) has no second button", () => {
      build(null);
      status = { status: "stale", run: 1 };
      refresh([past()]);
      expect(list.querySelector(".board-tab-redo")).toBeNull();
    });
  });

  it("the same state again changes nothing in the list: no node moved, no attribute written (both buttons included), busy or not", () => {
    stale();
    refresh([past()]);
    const watch = new MutationObserver(() => {});
    watch.observe(list, { childList: true, attributes: true, subtree: true, characterData: true });
    refresh();
    refresh();
    redoOf("a")!.click();
    watch.takeRecords();
    refresh();
    refresh();
    expect(watch.takeRecords().map((record) => `${record.type} ${(record.target as HTMLElement).className ?? ""} ${record.attributeName ?? ""}`)).toEqual([]);
    watch.disconnect();
  });

  it("drawing, toggling and pressing the toggle never ask: only a press on the second button does", () => {
    stale();
    refresh([past()]);
    refresh([past()], { working: true });
    buttonOf("a")!.click();
    buttonOf("a")!.click();
    expect(asks).toEqual([]);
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

  it("the busy and failed states of the switch have their own lines under `body.chat-board`: a spinner that turns (the page's own `spin` keyframes), and the error colour", () => {
    expect(board).toMatch(/body\.chat-board \.board-tab-button\[data-mode="busy"\][^{]*\{[^}]*cursor: progress/);
    expect(board).toMatch(/body\.chat-board \.board-tab-spinner \{[^}]*animation: spin /);
    expect(css).toMatch(/@keyframes spin \{/);
    expect(board).toMatch(/body\.chat-board \.board-tab-button\[data-mode="failed"\] \{[^}]*color: var\(--error\)/);
  });

  it("the second button sits beside the toggle on the board's edge, its own rules are under `body.chat-board`: stale takes the orange token (dark and light values in tokens.css), busy and failed are the toggle's", () => {
    const redo = board.match(/\n(body\.chat-board \.board-tab-redo) \{([^}]*)\}/);
    expect(redo, "a rule for the second button").not.toBeNull();
    const left = Number(redo![2]!.match(/(?:^|[;\s])left: (\d+)px/)?.[1]);
    const toggle = board.match(/\nbody\.chat-board \.board-tab-button \{([^}]*)\}/)!;
    const toggleLeft = Number(toggle[1]!.match(/(?:^|[;\s])left: (\d+)px/)?.[1]);
    const width = Number(toggle[1]!.match(/(?:^|[;\s])width: (\d+)px/)?.[1]);
    // Beside it with a gap, not on it.
    expect(left).toBeGreaterThan(toggleLeft + width);
    expect(board).toMatch(/body\.chat-board \.board-tab-redo\[data-mode="stale"\] \{[^}]*color: var\(--orange-text\)/);
    const tokens = readFileSync(join(__dirname, "../../../Web/src/tokens.css"), "utf8");
    expect(tokens.match(/--orange-text:/g)!.length).toBeGreaterThanOrEqual(2);
    // The busy and failed looks come from the toggle's rules (the second button carries its class), so they are not written twice.
    expect(board).toMatch(/body\.chat-board \.board-tab-button\[data-mode="failed"\] \{[^}]*color: var\(--error\)/);
  });

  it("the old footer button, \"Summarize N replies\" under a span's last reply, is away in the notes board style by a rule of this file (its plugin's own sheet hides it too); Bubble is not touched", () => {
    expect(board).toMatch(/body\.chat-board \.interval-summary-trigger \{ display: none; \}/);
    // Nothing outside `body.chat-board` is written for it here: the Bubble style's sheet is the plugin's.
    expect(css.replace(/body\.chat-board \.interval-summary-trigger/g, "")).not.toMatch(/interval-summary-trigger/);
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

// Probes for the survivors of the mutation batch (run 20261122-232447-70478-b54b1986). NOT RUN: the budget was spent by the batch.
describe("probes (mutation batch of the stale summary)", () => {
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  it("B3: a late `false` from an ask whose summary already came marks nothing: the board is idle, not failed, when the summary goes away", async () => {
    let answer!: (started: boolean) => void;
    askAnswer = () => new Promise<boolean>((resolve) => { answer = resolve; });
    refresh([]);
    buttonOf("a")!.click();
    ready = true;
    refresh([past()]);
    answer(false);
    await settle();
    ready = false;
    refresh([]);
    expect(buttonOf("a")!.dataset.mode).toBe("idle");
  });

  it("B2: a new press after a start that failed forgets that failure: written and then dropped, the switch is idle again, not failed", async () => {
    askAnswer = async () => false;
    refresh([]);
    buttonOf("a")!.click();
    await settle();
    expect(buttonOf("a")!.dataset.mode).toBe("failed");
    askAnswer = async () => true;
    buttonOf("a")!.click();
    await settle();
    ready = false;
    status = { status: "loading", run: 2 };
    refresh([past()]);
    expect(buttonOf("a")!.dataset.mode).toBe("busy");
    status = undefined;
    refresh([]);
    expect(buttonOf("a")!.dataset.mode).toBe("idle");
  });

  it("T2: a board that holds only an app notice has a switch (a notice is a reply)", () => {
    list.innerHTML = '<div class="row user" data-id="u"></div><div class="row notice" data-id="n"></div>';
    groupBoards(list, true);
    expect(list.querySelectorAll(".board-tab")).toHaveLength(1);
  });

  it("T8: an ask that rejects marks the press failed (watchBoards on its own)", async () => {
    const own = document.createElement("div");
    own.innerHTML = rowsHtml;
    document.body.append(own);
    try {
      watchBoards(own, () => groupBoards(own, true), () => Promise.reject(new Error("program part restarting")), () => true);
      groupBoards(own, true);
      own.querySelector<HTMLButtonElement>(".board-tab button")!.click();
      await settle();
      expect(own.querySelector<HTMLButtonElement>(".board-tab button")!.dataset.mode).toBe("failed");
    } finally {
      own.remove();
    }
  });

  it("T11: a list nothing was told about (no watchBoards) has the switch on every board with a reply", () => {
    const bare = document.createElement("div");
    bare.innerHTML = rowsHtml;
    document.body.append(bare);
    try {
      groupBoards(bare, true);
      expect(bare.querySelectorAll(".board-tab")).toHaveLength(2);
    } finally {
      bare.remove();
    }
  });

  it("D4: your line before a board is the last user line above its first folded row, not the row just above it (a first reply that is not folded)", () => {
    refresh([]);
    buttonOf("a")!.click();
    ready = true;
    refresh([{ plugin: "p", key: "kp", fold: ["b", "c"], data: "Summary of b c" }]);
    ready = false;
    refresh([]);
    // The press was answered by the summary (your line u), so nothing is waiting any more.
    expect(buttonOf("a")!.dataset.mode).toBe("idle");
  });
});
