// @vitest-environment jsdom
// The notes board (user, 2026-11-22: "在我還沒有傳入新訊息之前，他們就會在白板裡面留言，然後我就是用滾動的來看"), adjusted after the user's
// feedback the same day: it is a chat style you choose (Bubble, the look the chat always had, is the default); your line stays where it
// was (the right-hand bubble: no sticky question row, no face moved to a top row); the board is under it and has no blank room below the
// newest one; each reply is a note headed by a byline (engine mark, face, name). The list stays flat, so incremental drawing and every
// `data-id` lookup are as before: `turns.ts` only puts classes on #messages' children. jsdom only: no window, no focus taken.
// Then the board became a container (user, 2026-11-22: "真的包一層容器做整塊板捲動"): each turn's rows are wrapped in one `.board` (a height cap,
// scrolling inside); your line stays outside it, in place. `rows.ts` walks the rows through the wrappers, `groupBoards` (turns.ts) is the one
// step that wraps and unwraps, `board-follow.ts` keeps the newest board on its bottom. Their cases are here; the page-level cases (a state through
// `ccb.setState`) are in Web/test/notes-board.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readChatCss } from "../../../Web/test/helpers/chat-css";
import * as turns from "../../../Web/src/turns";
import { groupBoards } from "../../../Web/src/turns";
import { firstRow, isBoard, isTab, lastRow, nextRow, prevRow, rowsOf, unitId, unitOf } from "../../../Web/src/rows";
import { BoardFollow, boardTakesWheel } from "../../../Web/src/board-follow";
import { applyChatStyle, chatStyleOf } from "../../../Web/src/chat-style";
import { ENGINE_NAMES, engineIcon } from "../../../Web/src/engine-icons";
import { messageElement as drawMessage } from "../../../Web/src/messages";
import { showMainSpeed } from "../../../Web/src/subagent-speed";
import { chatState, chatStyleSetting } from "../../src/renderer/payload";
import type { BotView } from "../../src/contract";
import type { ChatState } from "../../../Web/src/types";
import type { MessageView } from "../../../Web/src/types";
import { declarations, parseCssRules, type CssRule } from "../helpers/css-rules";

const message = (id: string, role: MessageView["role"], extra: Partial<MessageView> = {}): MessageView => ({
  id, role, text: `${role} ${id}`, stamp: null, avatar: null, choices: null, chosen: null, answer: null, open: false, display: null,
  attachments: null, replyTo: null, replyPreview: null, openable: false, ...extra,
});
const FACE = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
/** A message as the board style draws it (the fourth argument says the style; Bubble, the default, draws no byline). */
const messageElement = (view: MessageView, components: Parameters<typeof drawMessage>[1]) => drawMessage(view, components, null, true);

describe("the byline over a reply", () => {
  const bot = (extra: Partial<MessageView> = {}) => message("b", "bot", { avatar: FACE, sourceEngine: "codex", sourceAuthor: "Garden", ...extra });

  it("is the engine's mark (its name the tooltip), the writer's small face and the name: no Cl / Cx / Ag text", () => {
    const line = messageElement(bot(), {}).querySelector<HTMLElement>(".note-by")!;
    expect(line).not.toBeNull();
    const mark = line.querySelector<HTMLElement>(".engine-mark")!;
    expect(mark.title).toBe("Codex");
    expect(mark.getAttribute("aria-label")).toBe("Codex");
    expect(mark.querySelector("svg.engine-icon.codex")).not.toBeNull();
    expect(line.querySelector<HTMLImageElement>("img.note-face")?.getAttribute("src")).toBe(FACE);
    expect(line.querySelector(".note-name")?.textContent).toBe("Garden");
    // The line's whole text is the name: nothing like "Cx" stands in for the mark.
    expect(line.textContent).toBe("Garden");
  });

  it("names each engine by its own mark, and reads the core's long name for Antigravity", () => {
    const titleOf = (engine: string) => messageElement(bot({ sourceEngine: engine }), {}).querySelector<HTMLElement>(".engine-mark")?.title;
    expect(titleOf("claude")).toBe("Claude");
    expect(titleOf("codex")).toBe("Codex");
    expect(titleOf("agy")).toBe("Antigravity");
    expect(titleOf("antigravity")).toBe("Antigravity");
    // An engine the page does not know, a prototype key, or none: no mark (and no throw).
    for (const engine of ["constructor", "__proto__", "toString", "gemini"]) expect(titleOf(engine), engine).toBeUndefined();
    expect(messageElement(bot({ sourceEngine: null }), {}).querySelector(".engine-mark")).toBeNull();
  });

  it("is the reply's own `.speaker` line when it has one (two heads, a group chat): the text stays, the engine's words hide behind its mark, and there is one line", () => {
    const row = messageElement(bot({ speaker: "garden · Codex", reactionEnabled: true }), {});
    const lines = row.querySelectorAll(".note-by");
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line.classList.contains("speaker")).toBe(true);
    expect(row.querySelector(".speaker")?.textContent).toBe("garden · Codex");
    expect(line.querySelector(".note-name")?.textContent).toBe("garden");
    expect(line.querySelector(".engine-text")?.textContent).toBe(" · Codex");
    expect(line.querySelector(".engine-mark")?.getAttribute("title")).toBe("Codex");
    expect(row.querySelector(":scope > .speaker-column > .speaker")).toBe(line);
  });

  it("a guest's name without an engine suffix is kept whole", () => {
    const row = messageElement(bot({ speaker: "garden", sourceEngine: "claude" }), {});
    expect(row.querySelector(".speaker")?.textContent).toBe("garden");
    expect(row.querySelector(".engine-text")).toBeNull();
  });

  it("heads the note: the first child of its column (the reactions' column, or one made around a bare bubble)", () => {
    const withReactions = messageElement(bot({ reactionEnabled: true }), {});
    const column = withReactions.querySelector<HTMLElement>(":scope > .reaction-message-column")!;
    expect([...column.children].map((child) => child.className.split(" ")[0])).toEqual(["note-by", "bubble", "message-footer"]);
    const bare = messageElement(bot({ reactionEnabled: false }), {});
    expect([...bare.querySelector<HTMLElement>(":scope > .bot-column")!.children].map((child) => child.className.split(" ")[0])).toEqual(["note-by", "bubble"]);
    expect(withReactions.classList.contains("note")).toBe(true);
  });

  it("keeps everything a reply had: the reply button, its toolbar, the reactions and the footer", () => {
    const row = messageElement(bot({ reactionEnabled: true, seen: [{ mark: "C", name: "Claude", seen: true }] }), {});
    expect(row.querySelector(":scope > .message-actions > .reply-button")).not.toBeNull();
    expect(row.querySelector(".message-footer > .reactions")).not.toBeNull();
    expect(row.querySelector(".message-footer > .seen-marks")).not.toBeNull();
    expect(row.querySelector(".bot-bubble")?.textContent).toContain("bot b");
  });

  it("a face and no name (an older host): the face alone, no throw; a notice, a relay and your own line have no byline", () => {
    const row = messageElement(bot({ sourceAuthor: null, sourceEngine: null }), {});
    expect(row.querySelector(".note-by")?.children).toHaveLength(1);
    expect(row.querySelector(".note-by .note-name")).toBeNull();
    for (const role of ["notice", "relay", "user"] as const) expect(messageElement(message("x", role, { avatar: FACE }), {}).querySelector(".note-by"), role).toBeNull();
  });
});

describe("the head's speed on a note", () => {
  it("goes beside the name in the note's byline: no second header line is made above it", () => {
    const list = document.createElement("div");
    list.append(messageElement(message("b", "bot", { avatar: FACE, sourceEngine: "claude", sourceAuthor: "Garden" }), {}));
    showMainSpeed({ tokenSpeed: { tokPerSec: 12.34, estimated: false } } as ChatState, list);
    const line = list.querySelector<HTMLElement>(".note-by")!;
    expect(line.querySelector(".speaker-speed")?.textContent).toContain("12.3");
    expect(list.querySelector(".speed-only")).toBeNull();
    expect(list.querySelectorAll(".speaker-speed")).toHaveLength(1);
    showMainSpeed({ tokenSpeed: null } as ChatState, list);
    expect(list.querySelector(".speaker-speed")).toBeNull();
  });
});

describe("a chat in the Bubble style (the default) is drawn as it always was", () => {
  const bot = (extra: Partial<MessageView> = {}) => message("b", "bot", { avatar: FACE, sourceEngine: "codex", sourceAuthor: "Garden", ...extra });

  it("a reply has no byline, no note class and no engine mark: the face beside the bubble and the `.speaker` line are the whole head", () => {
    for (const row of [drawMessage(bot(), {}), drawMessage(bot({ speaker: "garden · Codex", reactionEnabled: true }), {})]) {
      expect(row.querySelector(".note-by")).toBeNull();
      expect(row.querySelector(".engine-mark, .note-face, .engine-text")).toBeNull();
      expect(row.classList.contains("note")).toBe(false);
    }
    const two = drawMessage(bot({ speaker: "garden · Codex", reactionEnabled: true }), {});
    expect(two.querySelector(":scope > .speaker-column > .speaker")?.textContent).toBe("garden · Codex");
    expect(two.querySelector(":scope > .avatar")).not.toBeNull();
    expect([...drawMessage(bot({ reactionEnabled: false }), {}).querySelector<HTMLElement>(":scope > .bot-bubble")!.classList].includes("bot-bubble")).toBe(true);
  });

  it("the style is the fourth argument, off unless asked for", () => {
    expect(drawMessage(bot(), {}, null).querySelector(".note-by")).toBeNull();
    expect(drawMessage(bot(), {}, null, false).querySelector(".note-by")).toBeNull();
    expect(drawMessage(bot(), {}, null, true).querySelector(".note-by")).not.toBeNull();
  });
});

describe("the chat style setting on the page", () => {
  it("is Board only for \"board\"; anything else (absent, null, bubble, an old \"flat\", junk) is Bubble", () => {
    expect(["board", "bubble", null, undefined, "Board", "flat", 3].map(chatStyleOf)).toEqual(["board", "bubble", "bubble", "bubble", "bubble", "bubble", "bubble"]);
  });

  it("the app sends it from the pref, Board only (Bubble sends nothing, as an older page expects)", () => {
    const bot: BotView = { id: "B", name: "eeg", role: "main", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
    const chat = { botId: "B", messages: [], running: null, live: [] };
    expect(chatState(bot, chat, new Date(), null, { chatStyle: "board" }).state.chatStyle).toBe("board");
    expect(chatState(bot, chat, new Date(), null, { chatStyle: "bubble" }).state.chatStyle).toBeUndefined();
    expect(chatState(bot, chat).state.chatStyle).toBeUndefined();
    expect([{ chatStyle: "board" }, { chatStyle: "bubble" }, { chatStyle: "flat" }, {}, null, undefined, { chatStyle: "x" }].map(chatStyleSetting)).toEqual(["board", "bubble", "bubble", "bubble", "bubble", "bubble", "bubble"]);
  });

  it("puts `chat-board` on the body for Board and takes it off again", () => {
    applyChatStyle(document.body, "board");
    expect(document.body.classList.contains("chat-board")).toBe(true);
    applyChatStyle(document.body, null);
    expect(document.body.classList.contains("chat-board")).toBe(false);
    applyChatStyle(document.body, "flat");
    expect(document.body.classList.contains("chat-board")).toBe(false);
  });
});

describe("your line stays where it was: no sticky question row", () => {
  it("is the right-hand bubble and its reply button, with or without the bot's face on the message: no face, no name, no head row", () => {
    for (const avatar of [FACE, null]) {
      const row = messageElement(message("u", "user", { avatar }), {});
      expect([...row.children].map((child) => child.className.split(" ")[0])).toEqual(["user-body", "reply-button"]);
      expect(row.querySelector(".ask-face, .ask-avatar, .ask-name, img")).toBeNull();
      expect(row.querySelector(".user-bubble")?.textContent).toBe("user u");
    }
  });

  it("the page has no pinning left: no `pinCurrentHead`, no `rowInView` (the reading place is kept by the first row in view, as before)", () => {
    expect("pinCurrentHead" in turns).toBe(false);
    expect("rowInView" in turns).toBe(false);
  });
});

const listOf = (html: string) => {
  const element = document.createElement("div");
  element.id = "messages";
  element.innerHTML = html;
  return element;
};
/** A list drawn as ids: your lines and loose rows by id, each board as [its rows]. */
const shape = (element: HTMLElement): string => {
  const name = (node: Element) => (node as HTMLElement).dataset.id ?? node.className.split(" ")[0]!;
  // (A board's switch, `.board-tab`, is the list's own child before every board with a reply: it is no row and has no id, board-summary.ts.)
  return [...element.children].filter((child) => !isTab(child)).map((child) => (isBoard(child) ? `[${[...child.children].map(name).join(" ")}]` : name(child))).join(" ");
};
const byId = (element: HTMLElement, id: string) => element.querySelector<HTMLElement>(`[data-id="${id}"]`)!;
/** Every node a change took out of the page or put in it (a move counts, once, as both). */
const touched = (watch: MutationObserver): string[] => [...new Set(watch.takeRecords().flatMap((record) => [...record.addedNodes, ...record.removedNodes]).map((node) => (node as HTMLElement).dataset?.id ?? "?"))].sort();
const watchChanges = (element: HTMLElement) => {
  const watch = new MutationObserver(() => {});
  watch.observe(element, { childList: true, attributes: true, subtree: true });
  return watch;
};
const U = (id: string) => `<div class="row user" data-id="${id}"></div>`;
const B = (id: string, extra = "") => `<div class="row bot${extra}" data-id="${id}"></div>`;
/** Loose rows made from html, to put into a list by hand (the way the draw does). */
const made = (...html: string[]): HTMLElement[] => html.map((text) => listOf(text).firstElementChild as HTMLElement);

describe("rows.ts: the rows of a list, through the board wrappers", () => {
  const element = listOf(`${U("u1")}<div class="board">${B("a")}${B("b")}</div><div class="board board-empty"></div>${U("u2")}<div class="board">${B("c")}</div>`);
  const id = (row: Element | null) => (row as HTMLElement | null)?.dataset.id ?? null;

  it("steps from a row to the next one and back, into a board, out of it and over an empty one", () => {
    const ids = ["u1", "a", "b", "u2", "c"];
    for (const [index, name] of ids.entries()) {
      expect(id(nextRow(byId(element, name))), `next of ${name}`).toBe(ids[index + 1] ?? null);
      expect(id(prevRow(byId(element, name))), `prev of ${name}`).toBe(ids[index - 1] ?? null);
    }
  });

  it("finds the first and the last row of a list (a board that holds nothing is skipped), and lists them all", () => {
    expect(id(firstRow(element))).toBe("u1");
    expect(id(lastRow(element))).toBe("c");
    expect(rowsOf(element).map(id)).toEqual(["u1", "a", "b", "u2", "c"]);
    const trailing = listOf(`${U("u")}<div class="board">${B("x")}</div><div class="board board-empty"></div>`);
    expect(id(lastRow(trailing))).toBe("x");
    const onlyEmpty = listOf('<div class="board"></div>');
    expect(firstRow(onlyEmpty)).toBeNull();
    expect(lastRow(onlyEmpty)).toBeNull();
    expect(firstRow(listOf(""))).toBeNull();
  });

  it("is the plain sibling walk when nothing is wrapped (the Bubble style: the same rows in the same order)", () => {
    const flat = listOf(`${U("u")}${B("a")}${B("b")}`);
    expect(rowsOf(flat).map(id)).toEqual(["u", "a", "b"]);
    expect(id(nextRow(byId(flat, "u")))).toBe("a");
    expect(id(prevRow(byId(flat, "b")))).toBe("a");
    expect(nextRow(byId(flat, "b"))).toBeNull();
    expect(prevRow(byId(flat, "u"))).toBeNull();
  });

  it("names a board by its class and nothing else; a row that is not a wrapper is not one", () => {
    expect(isBoard(element.querySelector(".board"))).toBe(true);
    expect(isBoard(byId(element, "a"))).toBe(false);
    expect(isBoard(null)).toBe(false);
  });

  it("the unit of a row is the child of the list that holds it (the board, or the row itself); a unit's id is its first row with one", () => {
    expect(unitOf(element, byId(element, "b"))).toBe(element.querySelector(".board"));
    expect(unitOf(element, byId(element, "u2"))).toBe(byId(element, "u2"));
    expect(unitOf(element, document.createElement("div"))).toBeNull();
    const inner = byId(element, "a").appendChild(document.createElement("span"));
    expect(unitOf(element, inner)).toBe(element.querySelector(".board"));
    expect(unitId(element.querySelector(".board")!)).toBe("a");
    expect(unitId(byId(element, "u1"))).toBe("u1");
    const stamped = listOf(`<div class="stamped"><div class="stamp"></div>${U("s")}</div>`);
    expect(unitId(stamped.firstElementChild as HTMLElement)).toBe("s");
    expect(unitId(listOf('<div class="board-empty"></div>').firstElementChild as HTMLElement)).toBeNull();
  });
});

describe("groupBoards: your line stays in the list, the rows after it go into one `.board`", () => {
  it("wraps each run of rows after a line of yours; the board is a direct child of the list, your lines stay where they were", () => {
    const element = listOf(`${U("u1")}${B("b1")}${B("b2")}<div class="row notice" data-id="n"></div>${U("u2")}${B("b3")}`);
    const heads = [byId(element, "u1"), byId(element, "u2")];
    groupBoards(element);
    expect(shape(element)).toBe("u1 [b1 b2 n] u2 [b3]");
    expect([byId(element, "u1"), byId(element, "u2")]).toEqual(heads);
    expect(heads.every((head) => head.parentElement === element)).toBe(true);
    expect([...element.querySelectorAll(".board")].every((board) => board.parentElement === element)).toBe(true);
  });

  it("a stamped line is a head when it holds your row, and a note when it holds a reply; decorations, the live rows and call-ins are on the board", () => {
    const element = listOf(`<div class="stamped" data-id="h"><div class="stamp">Today</div>${U("u")}</div>${B("b")}<div class="decoration-extra" data-id="d"></div>`
      + `<div class="stamped" data-id="s"><div class="stamp">Later</div>${B("c")}</div><div class="row bot typing" data-id="t"></div><div class="call-in-status" data-id="k"></div>`);
    groupBoards(element);
    expect(shape(element)).toBe("h [b d s t k]");
  });

  it("rows before your first line (a window that starts inside a turn) are a board without a line", () => {
    const element = listOf(`${B("a")}${B("b")}${U("u")}`);
    groupBoards(element);
    expect(shape(element)).toBe("[a b] u");
  });

  it("two lines of yours in a row have no board between them; the newest board is the last child of the list, with nothing after it", () => {
    const element = listOf(`${U("u1")}${U("u2")}${B("b")}`);
    groupBoards(element);
    expect(shape(element)).toBe("u1 u2 [b]");
    expect(element.lastElementChild!.classList.contains("board")).toBe(true);
  });

  it("a row folded away or hidden stays in its board; a board with nothing shown is `board-empty` (and is a board again when one shows)", () => {
    const element = listOf(`${U("u")}${B("f", " decoration-folded")}<div class="row bot typing" data-id="t" style="display: none"></div><div class="decoration-extra" data-id="h" hidden></div>`);
    groupBoards(element);
    expect(shape(element)).toBe("u [f t h]");
    const board = element.querySelector<HTMLElement>(".board")!;
    expect(board.classList.contains("board-empty")).toBe(true);
    byId(element, "f").classList.remove("decoration-folded");
    groupBoards(element);
    expect(element.querySelector(".board")).toBe(board);
    expect(board.classList.contains("board-empty")).toBe(false);
    byId(element, "f").hidden = true;
    groupBoards(element);
    expect(board.classList.contains("board-empty")).toBe(true);
  });

  it("is off in a subagent's view and in the Bubble style: the rows come out of their boards, in order, the same elements, no class left", () => {
    const element = listOf(`${U("u1")}${B("a")}${B("b", " decoration-folded")}${U("u2")}${B("c")}`);
    groupBoards(element);
    const rows = rowsOf(element);
    groupBoards(element, false);
    expect(shape(element)).toBe("u1 a b u2 c");
    expect(rowsOf(element)).toEqual(rows);
    expect(element.querySelector(".board, .board-empty")).toBeNull();
    expect(element.querySelector(".in-board, .turn-head, .board-first, .board-last")).toBeNull();
    // Off is off every time: nothing to do, and nothing changes.
    const watch = watchChanges(element);
    groupBoards(element, false);
    expect(touched(watch)).toEqual([]);
    // Back on: the same rows are wrapped again.
    groupBoards(element);
    expect(shape(element)).toBe("u1 [a b] u2 [c]");
    expect(rowsOf(element)).toEqual(rows);
    watch.disconnect();
  });

  it("changes nothing when nothing moved: no node added or removed, no attribute touched on a second pass", () => {
    const element = listOf(`${U("u1")}${B("a")}${B("b", " decoration-folded")}${U("u2")}${B("c")}<div class="row bot typing" data-id="t"></div>`);
    groupBoards(element);
    const watch = watchChanges(element);
    groupBoards(element);
    groupBoards(element, true);
    expect(touched(watch)).toEqual([]);
    expect(watch.takeRecords()).toHaveLength(0);
    watch.disconnect();
  });

  it("a row that arrives joins its board and is the only thing that moves: the board, and the rows already in it, stay (a moved frame reloads)", () => {
    const element = listOf(`${U("u1")}${B("a")}${B("b")}`);
    groupBoards(element);
    const board = element.querySelector(".board")!;
    const watch = watchChanges(element);
    element.append(...made(B("c")));
    groupBoards(element);
    expect(shape(element)).toBe("u1 [a b c]");
    expect(element.querySelector(".board")).toBe(board);
    expect(touched(watch)).toEqual(["c"]);
    watch.disconnect();
  });

  it("a line of yours put in at the end of a board (the draw puts a new row right after the one before it) is lifted out; the rows before it stay", () => {
    const element = listOf(`${U("u1")}${B("a")}${B("b")}`);
    groupBoards(element);
    const board = element.querySelector(".board")!;
    const watch = watchChanges(element);
    byId(element, "b").after(...made(U("u2")));
    groupBoards(element);
    expect(shape(element)).toBe("u1 [a b] u2");
    expect(element.querySelector(".board")).toBe(board);
    expect(touched(watch)).toEqual(["u2"]);
    // The typing row that comes next is a board of its own, after your line.
    element.append(Object.assign(document.createElement("div"), { className: "row bot typing" }));
    groupBoards(element);
    expect(shape(element)).toBe("u1 [a b] u2 [row]");
    watch.disconnect();
  });

  it("older rows put in front keep the board that was there: only the new rows move, and rows that join its turn go into the same board", () => {
    const element = listOf(`${U("u2")}${B("c")}${B("d")}`);
    groupBoards(element);
    const board = element.querySelector(".board")!;
    const watch = watchChanges(element);
    element.prepend(...made(U("u1"), B("x"), B("y")));
    groupBoards(element);
    expect(shape(element)).toBe("u1 [x y] u2 [c d]");
    expect(element.querySelectorAll(".board")[1]).toBe(board);
    // (The board for u1's answer is new: the "?" is that wrapper, which has no id.)
    expect(touched(watch)).toEqual(["?", "u1", "x", "y"]);
    expect([...board.children].map((row) => (row as HTMLElement).dataset.id)).toEqual(["c", "d"]);
    watch.disconnect();
    // A window that opened inside a turn: the older rows are the same turn as the board that is there.
    const inside = listOf(`${B("c")}${B("d")}${U("u")}${B("e")}`);
    groupBoards(inside);
    const first = inside.querySelector(".board")!;
    const again = watchChanges(inside);
    inside.prepend(...made(B("x"), B("y")));
    groupBoards(inside);
    expect(shape(inside)).toBe("[x y c d] u [e]");
    expect(inside.querySelector(".board")).toBe(first);
    expect(touched(again)).toEqual(["x", "y"]);
    again.disconnect();
  });

  it("a line of yours put into the middle of a board splits it: the part with more rows keeps the board (its rows do not move), the rest goes into a new one", () => {
    const element = listOf(`${U("u1")}${B("a")}${B("b")}${B("c")}`);
    groupBoards(element);
    const board = element.querySelector(".board")!;
    const watch = watchChanges(element);
    byId(element, "b").before(...made(U("u3")));
    groupBoards(element);
    expect(shape(element)).toBe("u1 [a] u3 [b c]");
    expect(element.querySelectorAll(".board")[1]).toBe(board);
    // Moved: the line itself, the one row that left the board, and the board made for it ("?"); b and c stayed.
    expect(touched(watch)).toEqual(["?", "a", "u3"]);
    watch.disconnect();
  });

  it("a board whose rows are all gone goes too; your line taken out lets the two boards around it be one", () => {
    const element = listOf(`${U("u1")}${B("a")}${U("u2")}${B("b")}`);
    groupBoards(element);
    byId(element, "a").remove();
    groupBoards(element);
    expect(shape(element)).toBe("u1 u2 [b]");
    expect(element.querySelectorAll(".board")).toHaveLength(1);
    const merge = listOf(`${U("u1")}${B("a")}${U("u2")}${B("b")}`);
    groupBoards(merge);
    byId(merge, "u2").remove();
    groupBoards(merge);
    expect(shape(merge)).toBe("u1 [a b]");
    expect(merge.querySelectorAll(".board")).toHaveLength(1);
  });

  it("a decoration put just after a row, or before the first row of a board, is a row of that board (and stays one on the next pass)", () => {
    const element = listOf(`${U("u1")}${B("a")}${B("b")}${U("u2")}${B("c")}`);
    groupBoards(element);
    byId(element, "a").after(Object.assign(document.createElement("div"), { className: "decoration-extra" }));
    byId(element, "c").before(Object.assign(document.createElement("div"), { className: "decoration-extra" }));
    groupBoards(element);
    expect(shape(element)).toBe("u1 [a decoration-extra b] u2 [decoration-extra c]");
    const watch = watchChanges(element);
    groupBoards(element);
    expect(touched(watch)).toEqual([]);
    watch.disconnect();
  });

  it("leaves no empty wrapper behind", () => {
    const element = listOf(`<div class="board"></div>${U("u")}<div class="board"></div>${B("a")}<div class="board"></div>`);
    groupBoards(element);
    expect(shape(element)).toBe("u [a]");
    expect(element.querySelectorAll(".board")).toHaveLength(1);
  });
});

describe("the head's speed finds the latest reply through the boards", () => {
  it("goes beside the name of the last bot row of the list, in a board too: found from the end, not from the list's last child", () => {
    const list = listOf("");
    list.append(messageElement(message("u", "user"), {}), messageElement(message("b", "bot", { avatar: FACE, sourceEngine: "claude", sourceAuthor: "Garden" }), {}), Object.assign(document.createElement("div"), { className: "call-in-status" }));
    groupBoards(list);
    expect(shape(list)).toBe("u [b call-in-status]");
    showMainSpeed({ tokenSpeed: { tokPerSec: 12.34, estimated: false } } as ChatState, list);
    expect(list.querySelector(".board .note-by .speaker-speed")?.textContent).toContain("12.3");
    expect(list.querySelectorAll(".speaker-speed")).toHaveLength(1);
    showMainSpeed({ tokenSpeed: null } as ChatState, list);
    expect(list.querySelector(".speaker-speed")).toBeNull();
  });

  it("a stamped note in a board is found too", () => {
    const list = listOf(`${U("u")}<div class="stamped"><div class="stamp">Later</div>${B("b")}</div>`);
    groupBoards(list);
    byId(list, "b").innerHTML = '<div class="bot-column"><div class="bubble"></div></div>';
    showMainSpeed({ tokenSpeed: { tokPerSec: 5, estimated: false } } as ChatState, list);
    expect(list.querySelector(".board .speaker-speed")?.textContent).toContain("5.0");
    showMainSpeed({ tokenSpeed: null } as ChatState, list);
  });
});

describe("BoardFollow: the newest board stays on its bottom while a reply streams, unless you scrolled up inside it", () => {
  /** Gives an element the numbers a browser has and jsdom does not (all zero): the content's height, the visible height, a scrollTop that stays in range. */
  const box = (element: HTMLElement, height: number, shown: number) => {
    const state = { height, shown, top: 0 };
    Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => state.height });
    Object.defineProperty(element, "clientHeight", { configurable: true, get: () => state.shown });
    Object.defineProperty(element, "scrollTop", { configurable: true, get: () => state.top, set: (value: number) => { state.top = Math.max(0, Math.min(value, state.height - state.shown)); } });
    return state;
  };
  const scrolled = (element: HTMLElement) => element.dispatchEvent(new Event("scroll"));
  const watchers: Array<() => void> = [];
  beforeEach(() => {
    watchers.length = 0;
    vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { watchers.push(callback); } observe() {} unobserve() {} disconnect() {} });
  });
  afterEach(() => { vi.unstubAllGlobals(); });
  const resized = () => { for (const callback of watchers) callback(); };
  const setup = (html: string) => {
    const element = listOf(html);
    document.body.append(element);
    const follow = new BoardFollow(element);
    groupBoards(element);
    return { element, follow, boards: [...element.querySelectorAll<HTMLElement>(".board")] };
  };

  it("starts on its bottom and goes with it as it grows (the content or a row's size changing)", () => {
    const { follow, boards } = setup(`${U("u")}${B("a")}`);
    const state = box(boards[0]!, 500, 300);
    follow.update();
    expect(boards[0]!.scrollTop).toBe(200);
    state.height = 800;
    resized();
    expect(boards[0]!.scrollTop).toBe(500);
    state.height = 900;
    follow.update();
    expect(boards[0]!.scrollTop).toBe(600);
  });

  it("scrolling up 80px or more from the bottom stops it; a smaller step does not; back to the very bottom starts it again", () => {
    const { follow, boards } = setup(`${U("u")}${B("a")}`);
    const state = box(boards[0]!, 800, 300);
    follow.update();
    expect(follow.stuck(boards[0]!)).toBe(true);
    boards[0]!.scrollTop = 470;
    scrolled(boards[0]!);
    expect(follow.stuck(boards[0]!)).toBe(true);
    boards[0]!.scrollTop = 100;
    scrolled(boards[0]!);
    expect(follow.stuck(boards[0]!)).toBe(false);
    state.height = 1000;
    resized();
    follow.update();
    expect(boards[0]!.scrollTop).toBe(100);
    boards[0]!.scrollTop = 700;
    scrolled(boards[0]!);
    expect(follow.stuck(boards[0]!)).toBe(true);
    state.height = 1200;
    resized();
    expect(boards[0]!.scrollTop).toBe(900);
  });

  it("a wheel turned up over a board that can scroll up stops it at once (a trackpad's small steps are not pulled back by the next line); down, at its top, or over another board, it does not", () => {
    const { element, follow, boards } = setup(`${U("u1")}${B("a")}${U("u2")}${B("b")}`);
    const older = box(boards[0]!, 800, 300);
    const state = box(boards[1]!, 800, 300);
    follow.update();
    const wheel = (target: Element, deltaY: number) => target.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true }));
    // Down (where it can still scroll down), or up over the older board: the newest one still follows.
    state.top = 200;
    wheel(byId(element, "b"), 40);
    expect(follow.stuck(boards[1]!)).toBe(true);
    state.top = 500;
    older.top = 200;
    wheel(byId(element, "a"), -40);
    expect(follow.stuck(boards[1]!)).toBe(true);
    // Up over it, a step far smaller than 80px: it stays where you are while the reply grows.
    wheel(byId(element, "b"), -10);
    boards[1]!.scrollTop = 490;
    scrolled(boards[1]!);
    expect(follow.stuck(boards[1]!)).toBe(false);
    state.height = 900;
    resized();
    follow.update();
    expect(boards[1]!.scrollTop).toBe(490);
    // Back at its bottom it follows again.
    boards[1]!.scrollTop = 600;
    scrolled(boards[1]!);
    expect(follow.stuck(boards[1]!)).toBe(true);
    // At its top a wheel up is the page's: the board's follow is not touched.
    state.top = 0;
    wheel(byId(element, "b"), -40);
    expect(follow.stuck(boards[1]!)).toBe(true);
  });

  it("a scroll that does not go up (the content grew under a board on its bottom) does not stop it", () => {
    const { follow, boards } = setup(`${U("u")}${B("a")}`);
    const state = box(boards[0]!, 800, 300);
    follow.update();
    state.height = 1500;
    scrolled(boards[0]!);
    expect(follow.stuck(boards[0]!)).toBe(true);
    resized();
    expect(boards[0]!.scrollTop).toBe(1200);
  });

  it("follows only the newest board: an older one is left where it is, and a list that ends with your line (nothing answered yet) has none", () => {
    const { element, follow, boards } = setup(`${U("u1")}${B("a")}${U("u2")}${B("b")}`);
    const older = box(boards[0]!, 800, 300);
    const newer = box(boards[1]!, 800, 300);
    follow.update();
    expect(boards[0]!.scrollTop).toBe(0);
    expect(boards[1]!.scrollTop).toBe(500);
    older.height = 1000;
    newer.height = 1000;
    resized();
    expect(boards[0]!.scrollTop).toBe(0);
    expect(boards[1]!.scrollTop).toBe(700);
    element.append(...made(U("u3")));
    groupBoards(element);
    newer.height = 1200;
    resized();
    follow.update();
    expect(boards[1]!.scrollTop).toBe(700);
  });

  it("each board has its own state: a new newest board starts on its bottom even if the one before it was scrolled up", () => {
    const { element, follow, boards } = setup(`${U("u1")}${B("a")}`);
    box(boards[0]!, 800, 300);
    follow.update();
    boards[0]!.scrollTop = 0;
    scrolled(boards[0]!);
    expect(follow.stuck(boards[0]!)).toBe(false);
    element.append(...made(U("u2"), B("b")));
    groupBoards(element);
    const next = element.querySelectorAll<HTMLElement>(".board")[1]!;
    box(next, 600, 300);
    follow.update();
    expect(next.scrollTop).toBe(300);
    expect(follow.stuck(next)).toBe(true);
    expect(follow.stuck(boards[0]!)).toBe(false);
    expect(boards[0]!.scrollTop).toBe(0);
  });

  it("the scrolling of anything that is not a board (the page, a table in a note) is not its business", () => {
    const { element, follow, boards } = setup(`${U("u")}${B("a")}`);
    box(boards[0]!, 800, 300);
    follow.update();
    scrolled(byId(element, "a"));
    scrolled(element);
    expect(follow.stuck(boards[0]!)).toBe(true);
    expect(boards[0]!.scrollTop).toBe(500);
  });

  it("a wheel over a board that can still scroll that way is the board's own; at its edge, or over no board, it is the page's", () => {
    const { element, boards } = setup(`${U("u")}${B("a")}`);
    const state = box(boards[0]!, 800, 300);
    const row = byId(element, "a");
    const wheel = (target: EventTarget | null, deltaY: number) => boardTakesWheel({ target, deltaY } as unknown as WheelEvent);
    state.top = 200;
    expect(wheel(row, -40)).toBe(true);
    expect(wheel(row, 40)).toBe(true);
    state.top = 0;
    expect(wheel(row, -40)).toBe(false);
    expect(wheel(row, 40)).toBe(true);
    state.top = 500;
    expect(wheel(row, 40)).toBe(false);
    expect(wheel(row, -40)).toBe(true);
    expect(wheel(byId(element, "u"), -40)).toBe(false);
    expect(wheel(document, -40)).toBe(false);
    expect(wheel(null, 40)).toBe(false);
    // A board with no room to scroll (shorter than its cap) takes nothing.
    state.height = 300;
    state.top = 0;
    expect(wheel(row, 40)).toBe(false);
    expect(wheel(row, -40)).toBe(false);
  });

  it("the place read inside a board is its first row in view; kept, the board scrolls that row back to where it was, but not the newest board while it follows, nor a row that is gone", () => {
    const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    const original = HTMLElement.prototype.getBoundingClientRect;
    // Each board is 300px tall at the top of the page; its rows 100px each (one hidden row has no height), under 12px of padding.
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.classList.contains("board")) return rect(0, 300);
      const board = this.parentElement;
      if (!board?.classList.contains("board")) return rect(0, 0);
      const before = [...board.children].slice(0, [...board.children].indexOf(this)).filter((row) => !(row as HTMLElement).hidden).length;
      return rect(12 + before * 100 - board.scrollTop, this.hidden ? 0 : 100);
    };
    try {
      const { element, follow, boards } = setup(`${U("u1")}${B("a")}${B("b")}${B("c")}${B("d")}${U("u2")}${B("e")}${B("f")}${B("g")}${B("h")}`);
      const older = box(boards[0]!, 612, 300);
      const newer = box(boards[1]!, 412, 300);
      follow.update();
      older.top = 150;
      // a is scrolled out of view; b is cut at the board's top (its bottom is in view): it is the place, its top 38px above the board's edge.
      expect(follow.placeIn(boards[0]!)).toEqual({ row: byId(element, "b"), top: -38 });
      const place = follow.placeIn(boards[0]!)!;
      // Two rows put in front of a: b is 200px further down; the board scrolls 200px and b is where it was.
      boards[0]!.prepend(...made(B("y"), B("z")));
      older.height = 812;
      follow.keep(place);
      expect(older.top).toBe(350);
      expect(byId(element, "b").getBoundingClientRect().top).toBe(-38);
      follow.keep(place);
      expect(older.top).toBe(350);
      // A hidden row has no height: it is never the place.
      byId(element, "y").hidden = true;
      byId(element, "z").hidden = true;
      older.top = 0;
      expect(follow.placeIn(boards[0]!)?.row).toBe(byId(element, "a"));
      // The newest board, following its bottom: the bottom is its place.
      expect(newer.top).toBe(112);
      const inNewest = { row: byId(element, "f"), top: 12 };
      follow.keep(inNewest);
      expect(newer.top).toBe(112);
      // Scrolled up inside it, it no longer follows: the place is kept there too.
      boards[1]!.scrollTop = 0;
      scrolled(boards[1]!);
      follow.keep(inNewest);
      expect(newer.top).toBe(100);
      // A board taken off the page with the row still in it: nothing moves.
      const detached = boards[0]!;
      const next = detached.nextElementSibling;
      detached.remove();
      follow.keep({ row: detached.querySelector('[data-id="b"]')!, top: 50 });
      expect(older.top).toBe(0);
      element.insertBefore(detached, next);
      // A row taken out of its board, or out of the page: nothing moves.
      const gone = byId(element, "c");
      gone.remove();
      follow.keep({ row: gone, top: 12 });
      element.append(gone);
      follow.keep({ row: gone, top: 12 });
      expect(older.top).toBe(0);
      expect(newer.top).toBe(100);
      // No row in view: no place.
      const empty = listOf(`${U("u")}${B("x")}`);
      groupBoards(empty);
      byId(empty, "x").hidden = true;
      expect(follow.placeIn(empty.querySelector<HTMLElement>(".board")!)).toBeNull();
    } finally { HTMLElement.prototype.getBoundingClientRect = original; }
  });

  it("does nothing, and throws nothing, where a page has no size watcher or no board", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const element = listOf(U("u"));
    const follow = new BoardFollow(element);
    expect(() => follow.update()).not.toThrow();
    element.append(...made(B("a")));
    groupBoards(element);
    expect(() => follow.update()).not.toThrow();
  });
});

const selectorsOf = (rules: CssRule[]): string[] => rules.flatMap((rule) => rule.selectors);


describe("one downward gesture carries on from a board's end into the page, and from the page's end into the newest board", () => {
  /** The numbers jsdom does not have, with a scrollTop that stays in range. */
  const box = (element: HTMLElement, height: number, shown: number, top = 0) => {
    const state = { top };
    Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => height });
    Object.defineProperty(element, "clientHeight", { configurable: true, get: () => shown });
    Object.defineProperty(element, "scrollTop", { configurable: true, get: () => state.top, set: (value: number) => { state.top = Math.max(0, Math.min(value, height - shown)); } });
    return state;
  };
  /** A page with 500px left to scroll, over an older and a newest board with 300px of their own each. */
  const setup = () => {
    const page = document.createElement("main");
    page.id = "scroller";
    const list = listOf(`${U("u1")}${B("a")}${U("u2")}${B("b")}`);
    page.append(list);
    document.body.append(page);
    groupBoards(list);
    new BoardFollow(list);
    const [older, newest] = [...list.querySelectorAll<HTMLElement>(".board")] as [HTMLElement, HTMLElement];
    const boxes = { page: box(page, 900, 400), older: box(older, 600, 300), newest: box(newest, 600, 300) };
    const wheel = (target: Element, deltaY: number, at: number, extra: WheelEventInit = {}) => {
      const event = new WheelEvent("wheel", { bubbles: true, deltaY, ...extra });
      Object.defineProperty(event, "timeStamp", { value: at });
      target.dispatchEvent(event);
    };
    const tops = () => [boxes.page.top, boxes.older.top, boxes.newest.top];
    return { page, older, newest, boxes, wheel, tops };
  };
  afterEach(() => { document.body.innerHTML = ""; });

  it("moves the page once the board the gesture started in is at its end, then the newest board", () => {
    const { older, boxes, wheel, tops } = setup();
    wheel(older, 100, 0); // the board's own: the browser scrolls it
    expect(tops()).toEqual([0, 0, 0]);
    boxes.older.top = 300;
    wheel(older, 100, 16);
    expect(tops()).toEqual([100, 300, 0]);
    wheel(older, 400, 32);
    wheel(older, 120, 48);
    expect(tops()).toEqual([500, 300, 120]);
  });

  it("gives a gesture from the margin to the newest board when the page is at its end", () => {
    const { page, boxes, wheel, tops } = setup();
    boxes.page.top = 500;
    wheel(page, 80, 0);
    wheel(page, 80, 16);
    expect(tops()).toEqual([500, 0, 160]);
  });

  it("adds nothing where the browser scrolls by itself: a new gesture on a board at its end, an upward turn, a sideways one", () => {
    const { page, older, boxes, wheel, tops } = setup();
    boxes.older.top = 300;
    wheel(older, 100, 0); // started at the board's end: the browser gives it to the page
    wheel(older, 100, 16);
    expect(tops()).toEqual([0, 300, 0]);
    boxes.page.top = 500;
    wheel(page, -100, 1000);
    wheel(page, 10, 1016, { deltaX: 90 });
    wheel(page, 100, 1032, { ctrlKey: true });
    expect(tops()).toEqual([500, 300, 0]);
  });

  it("goes on when the board it started in is taken off the page and the page is moved to keep your place", () => {
    const { page, older, boxes, wheel } = setup();
    let height = 900;
    Object.defineProperty(page, "scrollHeight", { configurable: true, get: () => height });
    wheel(older, 100, 0);
    boxes.older.top = 300;
    wheel(older, 100, 16);
    // An older window paged away: the board is gone, the page is taller and was moved.
    Object.defineProperty(older, "scrollHeight", { configurable: true, get: () => 0 });
    Object.defineProperty(older, "clientHeight", { configurable: true, get: () => 0 });
    older.remove();
    height = 950;
    boxes.page.top = 40;
    wheel(page, 100, 32);
    expect(boxes.page.top).toBe(140);
  });

  it("leaves the page to the browser once it moves by itself (a new gesture inside the pause)", () => {
    const { older, boxes, wheel, tops } = setup();
    wheel(older, 100, 0);
    boxes.older.top = 300;
    boxes.page.top = 100; // the browser's own
    wheel(older, 100, 100);
    wheel(older, 100, 116);
    expect(tops()).toEqual([100, 300, 0]);
  });

  it("stops moving the page once the next flick scrolls another board that the page brought under the pointer", () => {
    const { older, newest, boxes, wheel, tops } = setup();
    wheel(older, 100, 0);
    boxes.older.top = 300;
    wheel(older, 100, 16); // carried to the page
    wheel(newest, 40, 100); // the next flick: not yet seen to be the newest board's
    boxes.newest.top = 40; // the browser's own
    wheel(newest, 40, 116);
    boxes.newest.top = 80;
    wheel(newest, 40, 132);
    expect(tops()).toEqual([140, 300, 80]);
    boxes.newest.top = 300; // at its end: the rest goes to the page
    wheel(newest, 40, 148);
    expect(tops()).toEqual([180, 300, 300]);
  });
});

describe("the stylesheets: what the board's look depends on (parsed into rules; nothing is opened)", () => {
  const cssRules = parseCssRules(readChatCss());
  const boardRules = parseCssRules(readFileSync(join(__dirname, "../../../Web/src/chat/07-notes-board.css"), "utf8"));
  const tokenRules = parseCssRules(readFileSync(join(__dirname, "../../../Web/src/tokens.css"), "utf8"));
  const pluginDir = join(__dirname, "../../builtin-plugins");
  const ON = "body.chat-board";
  const ROW_NOTE = `${ON} #messages .row.note`;
  const NOTE_COLUMNS = ":is(.speaker-column, .bot-column, .reaction-message-column)";
  const BOARD = `${ON} #messages > .board`;
  /** Every property name and value the rules declare, as one list of `prop: value` strings. */
  const declared = (rules: CssRule[]): string[] => rules.flatMap((rule) => [...rule.decls].map(([property, value]) => `${property}: ${value}`));

  it("the Flat style is gone (no `chat-flat` rule in the page's CSS, and a stored \"flat\" reads as Bubble)", () => {
    expect(selectorsOf(cssRules).filter((selector) => selector.includes("chat-flat"))).toEqual([]);
    expect(chatStyleSetting({ chatStyle: "flat" })).toBe("bubble");
  });

  it("every rule of the board's stylesheet is under `body.chat-board` (or a token on :root): the Bubble style is not touched by it", () => {
    const all = selectorsOf(boardRules);
    expect(all.length).toBeGreaterThan(20);
    for (const selector of all) expect(selector === ":root" || selector.startsWith(`${ON} `) || selector === ON, selector).toBe(true);
  });

  // jsdom cannot measure geometry, so the add-reaction pill's float is pinned in the rules (the cause is in them): the pill is absolute inside its
  // `.message-footer`, whose width is whatever is in the flow (nothing, on your own line: the footer is a shrink-to-fit item of `.user-body`), and
  // chat/05-compact.css caps the pill at `min(100%, 360px)`, 100% of that footer. The pill collapsed to its padding and its "☺ +" spilled out to the
  // right, past the row's edge, onto the page's scrollbar (user, 2026-11-22: 「卡在邊界。那一個不是應該是懸浮的嗎」).
  it("the add-reaction pill is not capped by its footer's width in the board style: it floats at its own width, leftwards from the row's edge (the Bubble rule is as it was)", () => {
    const bubbleSelector = ".message-footer > .reactions:not(.has-reactions)";
    const boardSelector = `${ON} ${bubbleSelector}`;
    const floating = declarations(boardRules, boardSelector);
    expect(floating.get("max-width")).toBe("min(360px, calc(100vw - 2 * var(--chat-inset)))");
    expect([...floating.values()].filter((value) => value.includes("100%"))).toEqual([]);
    expect(["left", "right", "top", "bottom", "position"].filter((property) => floating.has(property))).toEqual([]);
    // It wins over the Bubble rule: more specific, and later in the page's sheet.
    const at = (selector: string) => cssRules.findIndex((rule) => rule.selectors.includes(selector));
    expect(at(boardSelector)).toBeGreaterThan(at(bubbleSelector));
    // The Bubble style's own rule is untouched.
    const bubble = declarations(cssRules, bubbleSelector);
    expect([bubble.get("position"), bubble.get("right"), bubble.get("width"), bubble.get("max-width")]).toEqual(["absolute", "var(--chat-overlay-inset)", "max-content", "min(100%, 360px)"]);
  });

  it("the Bubble style keeps its 640px column; only the board grows to 1100px (the input box follows the same token)", () => {
    expect(cssRules.filter((rule) => rule.decls.get("--chat-max") === "640px").length).toBeGreaterThan(0);
    expect(declarations(boardRules, ON).get("--chat-max")).toBe("1100px");
    expect(declarations(cssRules, "#messages").get("max-width")).toBe("var(--chat-max)");
    expect(declarations(cssRules, "#composer-slot").get("max-width")).toBe("var(--chat-max)");
  });

  it("the board is two layers of existing tokens, light and dark: the board `--side`, the note `--bubble`, no border and no rule between notes", () => {
    expect(tokenRules.filter((rule) => rule.decls.has("--side"))).toHaveLength(2);
    expect(tokenRules.filter((rule) => rule.decls.has("--bubble"))).toHaveLength(2);
    expect(declarations(boardRules, BOARD).get("background")).toBe("var(--side)");
    expect(declarations(boardRules, BOARD).get("border-radius")).toBe("var(--board-radius)");
    expect(declarations(boardRules, `${ROW_NOTE} > ${NOTE_COLUMNS}`).get("background")).toBe("var(--bubble)");
    const bandRules = boardRules.filter((rule) => rule.selectors.some((selector) => selector.includes("#messages > .board")));
    expect(bandRules.length).toBeGreaterThan(0);
    for (const rule of bandRules) {
      for (const property of rule.decls.keys()) expect(property, rule.selectors.join(", ")).not.toMatch(/^(border(?!-radius|-box)|outline|box-shadow)/);
    }
    expect([...boardRules.flatMap((rule) => [...rule.decls.keys()])].filter((property) => /^border-(top|bottom)$/.test(property))).toEqual([]);
  });

  it("each board is a container with one height cap, `--board-max` (one token, 70vh up to 640px), and scrolls inside: the page's own scroll is not used for it", () => {
    expect(declarations(boardRules, ":root").get("--board-max")).toBe("min(70vh, 640px)");
    const band = declarations(boardRules, BOARD);
    expect(band.get("max-height")).toBe("var(--board-max)");
    expect(band.get("overflow-y")).toBe("auto");
    // Wide content is the note's own business (a table scrolls in its card); the board never grows a bar sideways.
    expect(band.get("overflow-x")).toBe("hidden");
    // It keeps its natural height under the cap (a flex column in the list must not squeeze it) and its rows stack inside it.
    expect(band.get("flex")).toBe("none");
    expect(band.get("display")).toBe("flex");
    expect(band.get("flex-direction")).toBe("column");
    expect(band.get("box-sizing")).toBe("border-box");
    // The cap is the token and no other number: no second max-height in the file.
    expect(boardRules.flatMap((rule) => (rule.decls.has("max-height") ? [rule.decls.get("max-height")] : []))).toEqual(["var(--board-max)"]);
  });

  it("a board with nothing shown (every row folded or hidden) takes no room, and is not `display: none`: a row shown again outside a state shows at once and changes the list's size (that is what sorts the boards again)", () => {
    expect(declarations(boardRules, `${BOARD}.board-empty`).get("display")).toBe("contents");
  });

  it("the old classes are gone from the board's rules and from the page's CSS: no `.in-board`, `.board-first`, `.board-last`, `.turn-head`, `.board-tail`", () => {
    expect(selectorsOf([...boardRules, ...cssRules]).filter((selector) => /in-board|board-first|board-last|turn-head|board-tail/.test(selector))).toEqual([]);
  });

  it("no blank room under the newest board: no reserve token, no tail rule, the board has only its own padding all round", () => {
    for (const rules of [boardRules, cssRules]) {
      expect([...selectorsOf(rules), ...declared(rules)].filter((text) => /board-reserve|board-tail/.test(text))).toEqual([]);
    }
    const band = declarations(boardRules, BOARD);
    expect(band.get("padding")).toBe("var(--board-pad)");
    expect([...band.values()].filter((value) => value.includes("calc"))).toEqual([]);
    expect(["margin-bottom", "padding-bottom"].filter((property) => band.has(property))).toEqual([]);
  });

  it("your line is not restyled: no sticky row, no `.pinned` / `.ask-face` rule, no opaque ground band behind it (it is not in a board)", () => {
    expect(declared(boardRules).filter((text) => /sticky/.test(text))).toEqual([]);
    expect(selectorsOf(boardRules).filter((selector) => /\.pinned|\.ask-face|\.ask-avatar|\.ask-name|\.row\.user/.test(selector))).toEqual([]);
    // `.command-waiting.pinned` is a pinned component's first-run wait (bc12c7406), not your line.
    expect(selectorsOf(cssRules).filter((selector) => /\.pinned/.test(selector) && !selector.startsWith(".command-waiting"))).toEqual([]);
  });

  it("the board never makes columns: notes are rows stacked in the board; below 480px the padding is smaller", () => {
    expect(declared(boardRules).filter((text) => /^(grid-template-columns|column-count):/.test(text))).toEqual([]);
    const narrow = boardRules.find((rule) => rule.media === "@media (width < 480px)" && rule.selectors.includes(":root"));
    expect(narrow?.decls.get("--board-pad")).toBe("10px");
  });

  it("notes fill the board and reply prose uses the full note width (no narrow max-width cap like 72ch on paragraphs, lists, headings or blockquotes)", () => {
    expect(declarations(boardRules, `${ROW_NOTE} > :is(.speaker-column, .bot-column, .reaction-message-column, .bot-bubble)`).get("max-width")).toBe("none");
    expect(declarations(boardRules, `${ROW_NOTE} > ${NOTE_COLUMNS} > .bubble`).get("max-width")).toBe("none");
    // User report 2026-11-24: capping `.row.note .markdown > :is(p, ul, ol, blockquote, h1..h6)` at `72ch` left the right
    // half of a wide desktop note empty while the note card and `<hr>` stretched full width. Check every rule in chat.css
    // and desktop frame.css against a real board note DOM so no narrow max-width cap can squeeze prose back to half width.
    const frameRules = parseCssRules(readFileSync(join(__dirname, "../../src/renderer/chat-frame/frame.css"), "utf8"));
    const narrowRules: { selector: string; value: string }[] = [];
    for (const rule of [...cssRules, ...frameRules]) {
      const cap = rule.decls.get("max-width");
      if (!cap || cap === "none" || cap === "100%") continue;
      for (const selector of rule.selectors) narrowRules.push({ selector, value: cap });
    }
    const previousClass = document.body.className;
    const host = document.createElement("div");
    host.id = "messages";
    host.innerHTML = `<div class="board"><div class="row bot note"><div class="bot-column"><div class="bubble bot-bubble"><div class="markdown">`
      + `<p>body</p><ul><li>item</li></ul><ol><li>step</li></ol><blockquote><p>quote</p></blockquote>`
      + `<h1>h1</h1><h2>h2</h2><h3>h3</h3><h4>h4</h4><h5>h5</h5><h6>h6</h6><hr>`
      + `</div></div></div></div></div>`;
    document.body.className = "chat-board";
    document.body.append(host);
    try {
      const markdown = host.querySelector<HTMLElement>(".markdown")!;
      const targets = [markdown, ...markdown.querySelectorAll<HTMLElement>("p, ul, ol, li, blockquote, h1, h2, h3, h4, h5, h6")];
      const hits: string[] = [];
      for (const { selector, value } of narrowRules) {
        for (const el of targets) {
          let matched = false;
          try { matched = el.matches(selector); } catch { matched = selector.includes(".markdown"); }
          if (matched) { hits.push(`${selector} { max-width: ${value} } -> <${el.tagName.toLowerCase()}>`); break; }
        }
      }
      expect(hits).toEqual([]);
      expect(boardRules.filter((rule) => rule.decls.has("max-width") && rule.selectors.some((selector) => selector.includes(".markdown"))).map((rule) => rule.selectors)).toEqual([]);
    } finally {
      host.remove();
      document.body.className = previousClass;
    }
  });

  it("the rows' actions float over the note's own corner (a note is its row now: the board's padding is outside it), and the flash goes over the note's colour", () => {
    for (const selector of [`${ON} .row.note > .message-actions`, `${ON} .row.note > .reply-button`]) {
      const actions = declarations(boardRules, selector);
      expect([actions.get("position"), actions.get("right"), actions.get("top")], selector).toEqual(["absolute", "var(--chat-overlay-inset)", "var(--chat-overlay-inset)"]);
    }
    expect(declared(boardRules).filter((text) => /--edge-x|--edge-top/.test(text))).toEqual([]);
    expect(declarations(boardRules, `${ROW_NOTE}.flash > ${NOTE_COLUMNS}`).get("background")).toContain("var(--bubble)");
  });

  it("a note's own face is not drawn beside it (the byline carries the face), and the rows of a board are spaced by the board's gap", () => {
    expect(declarations(boardRules, `${ON} .row.note > .avatar`).get("display")).toBe("none");
    expect(declarations(boardRules, BOARD).get("gap")).toBe("10px");
    // The list's own gap (the Bubble style's 14px) is not cancelled: a board is one item of it.
    expect(boardRules.filter((rule) => rule.selectors.some((selector) => /(^|\s)#messages$/.test(selector)) && /^0/.test(rule.decls.get("gap") ?? "")).map((rule) => rule.selectors)).toEqual([]);
    expect(selectorsOf(boardRules).filter((selector) => selector.includes("#messages > * + *"))).toEqual([]);
  });

  it("a stamp's wrapper and the live rows sit on the board like any row: the worker-waiting and call-in lines are inset a little", () => {
    expect(declarations(boardRules, `${BOARD} > :is(.worker-waiting, .call-in-status)`).get("padding-left")).toBe("6px");
    // A row is never squeezed by the cap: it keeps its height and the board scrolls.
    expect(declarations(boardRules, `${BOARD} > *`).get("flex")).toBe("none");
    expect(selectorsOf(boardRules).filter((selector) => selector.endsWith(".stamped > .row"))).toEqual([]);
  });

  it("the byline's engine words are hidden behind the mark, never replaced by Cl / Cx / Ag", () => {
    expect(declarations(boardRules, `${ON} .note-by .engine-text`).get("display")).toBe("none");
    for (const engine of ["claude", "codex", "agy"] as const) {
      const mark = engineIcon(engine);
      expect(mark.title).toBe(ENGINE_NAMES[engine]);
      expect(mark.textContent?.trim()).toBe("");
      expect(mark.querySelector("svg")).not.toBeNull();
    }
  });

  it("the pin bar's reserve: `.pin-holder` sets 64px, and the chart title stops short of it", () => {
    expect(declarations(parseCssRules(readFileSync(join(pluginDir, "botling.board/src/board.css"), "utf8")), ".pin-holder").get("--pin-reserve")).toBe("64px");
    const page = new DOMParser().parseFromString(readFileSync(join(pluginDir, "botling.cards/history/inline-chart.html"), "utf8"), "text/html");
    const chart = parseCssRules([...page.querySelectorAll("style")].map((style) => style.textContent).join("\n"));
    expect(declarations(chart, ".ch-title").get("padding-inline-end")).toBe("var(--pin-reserve,0)");
    // A sandboxed frame does not inherit the chat page's properties: the chat surface sets the same value itself.
    expect(declarations(chart, 'html[data-surface="chat"]').get("--pin-reserve")).toBe("64px");
  });
});
