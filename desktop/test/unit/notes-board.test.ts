// @vitest-environment jsdom
// The notes board (user, 2026-11-22: "在我還沒有傳入新訊息之前，他們就會在白板裡面留言，然後我就是用滾動的來看"), adjusted after the user's
// feedback the same day: it is a chat style you choose (Bubble, the look the chat always had, is the default); your line stays where it
// was (the right-hand bubble: no sticky question row, no face moved to a top row); the board is under it and has no blank room below the
// newest one; each reply is a note headed by a byline (engine mark, face, name). The list stays flat, so incremental drawing and every
// `data-id` lookup are as before: `turns.ts` only puts classes on #messages' children. jsdom only: no window, no focus taken.
// The page-level cases (a state through `ccb.setState`) are in Web/test/notes-board.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readChatCss } from "../../../Web/test/helpers/chat-css";
import * as turns from "../../../Web/src/turns";
import { markTurns } from "../../../Web/src/turns";
import { applyChatStyle, chatStyleOf } from "../../../Web/src/chat-style";
import { messageElement as drawMessage } from "../../../Web/src/messages";
import { showMainSpeed } from "../../../Web/src/subagent-speed";
import { chatState, chatStyleSetting } from "../../src/renderer/payload";
import type { BotView } from "../../src/contract";
import type { ChatState } from "../../../Web/src/types";
import type { MessageView } from "../../../Web/src/types";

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

  it("the chat frame passes the pref into the chat state (read as text: the frame needs a window to mount)", () => {
    const frame = readFileSync(join(__dirname, "../../src/renderer/chat-frame/ChatFrame.tsx"), "utf8");
    expect(frame).toMatch(/chatState\(bot, chat, new Date\(\), quoted, \{[\s\S]{0,400}chatStyle: chatStyleSetting\(current\.settings\)/);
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

describe("markTurns: which rows head a turn and which sit on its board", () => {
  const list = (html: string) => {
    const element = document.createElement("div");
    element.id = "messages";
    element.innerHTML = html;
    return element;
  };
  const NAMES = ["turn-head", "in-board", "board-first", "board-last", "board-tail"];
  const marks = (element: HTMLElement) => [...element.children].map((child) => NAMES.filter((name) => child.classList.contains(name)).join(" "));

  it("your line heads a turn; the rows after it, whoever wrote them, are its board; the board's first and last row are marked", () => {
    const element = list('<div class="row user" data-id="u1"></div><div class="row bot" data-id="b1"></div><div class="row bot" data-id="b2"></div><div class="row notice" data-id="n"></div>'
      + '<div class="row user" data-id="u2"></div><div class="row bot" data-id="b3"></div>');
    markTurns(element);
    expect(marks(element)).toEqual(["turn-head", "in-board board-first", "in-board", "in-board board-last", "turn-head", "in-board board-first board-last"]);
  });

  it("the newest board has no `board-tail` (the blank room under it is gone): the last row has only the board's own last corner", () => {
    const element = list('<div class="row user"></div><div class="row bot"></div>');
    markTurns(element);
    expect(element.querySelector(".board-tail")).toBeNull();
    expect(marks(element)).toEqual(["turn-head", "in-board board-first board-last"]);
  });

  it("a stamped line is a head when it holds your row, and a note when it holds a reply; a decoration and the live rows are on the board", () => {
    const element = list('<div class="stamped" data-x="1"><div class="stamp">Today</div><div class="row user" data-id="u"></div></div><div class="row bot" data-id="b"></div>'
      + '<div class="decoration-extra"></div><div class="stamped"><div class="stamp">Later</div><div class="row bot" data-id="c"></div></div><div class="row bot typing"></div><div class="call-in-status"></div>');
    markTurns(element);
    expect(marks(element)).toEqual(["turn-head", "in-board board-first", "in-board", "in-board", "in-board", "in-board board-last"]);
  });

  it("rows before your first line (a window that starts inside a turn) are a board without a head", () => {
    const element = list('<div class="row bot"></div><div class="row bot"></div><div class="row user"></div>');
    markTurns(element);
    expect(marks(element)).toEqual(["in-board board-first", "in-board board-last", "turn-head"]);
  });

  it("a row folded away or hidden is not counted: the corners go on what is shown", () => {
    const element = list('<div class="row user"></div><div class="row bot decoration-folded"></div><div class="row bot" id="shown"></div><div class="row bot typing" style="display: none"></div>');
    markTurns(element);
    expect(marks(element)).toEqual(["turn-head", "", "in-board board-first board-last", ""]);
  });

  it("a child with the hidden attribute is not counted either", () => {
    const element = list('<div class="row user"></div><div class="row bot"></div><div class="decoration-extra" hidden></div>');
    markTurns(element);
    expect(marks(element)).toEqual(["turn-head", "in-board board-first board-last", ""]);
  });

  it("is off in a subagent's view and in the Bubble style (no board): every class is taken off", () => {
    const element = list('<div class="row user"></div><div class="row bot"></div>');
    markTurns(element);
    markTurns(element, false);
    expect(marks(element)).toEqual(["", ""]);
  });

  it("changes nothing when nothing moved (no DOM mutation on a second pass), and follows a new row", () => {
    const element = list('<div class="row user"></div><div class="row bot" id="a"></div>');
    markTurns(element);
    const seen: MutationRecord[] = [];
    const watch = new MutationObserver((records) => seen.push(...records));
    watch.observe(element, { attributes: true, subtree: true });
    markTurns(element);
    seen.push(...watch.takeRecords());
    expect(seen).toHaveLength(0);
    element.insertAdjacentHTML("beforeend", '<div class="row bot" id="b"></div>');
    markTurns(element);
    expect(element.querySelector("#a")!.className).toBe("row bot in-board board-first");
    expect(element.querySelector("#b")!.className).toBe("row bot in-board board-last");
    watch.disconnect();
  });
});

describe("the stylesheets: what the board's look depends on (read as text, nothing is opened)", () => {
  const css = readChatCss();
  const board = readFileSync(join(__dirname, "../../../Web/src/chat/07-notes-board.css"), "utf8");
  /** The board's rules without its comments (they name the classes that are gone). */
  const bare = board.replace(/\/\*[\s\S]*?\*\//g, "");
  const bareCss = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const tokens = readFileSync(join(__dirname, "../../../Web/src/tokens.css"), "utf8");
  const pluginDir = join(__dirname, "../../builtin-plugins");
  const ON = "body.chat-board";
  /** The declarations of every rule in `text` whose selector text is exactly `selector` (it starts a line), joined. */
  const rule = (text: string, selector: string): string => {
    const found = [...text.matchAll(new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`, "g"))].map((match) => match[1]);
    expect(found.length, selector).toBeGreaterThan(0);
    return found.join(" ");
  };
  /** Every selector of every rule in the stylesheet (comments out; a list split at its top-level commas, not the ones inside :is()). */
  const selectors = (text: string): string[] => {
    const plain = text.replace(/\/\*[\s\S]*?\*\//g, "");
    const out: string[] = [];
    for (const match of plain.matchAll(/([^{}]+)\{[^{}]*\}/g)) {
      let depth = 0;
      let part = "";
      for (const char of match[1]!) {
        if (char === "(") depth++;
        if (char === ")") depth--;
        if (char === "," && depth === 0) { out.push(part.trim()); part = ""; } else part += char;
      }
      if (part.trim()) out.push(part.trim());
    }
    return out;
  };

  it("the Flat style is gone (no `chat-flat` anywhere in the page's CSS); the quick settings' Chat style row is Bubble or Board", () => {
    expect(css).not.toContain("chat-flat");
    const row = readFileSync(join(__dirname, "../../src/renderer/SidebarSettings.tsx"), "utf8");
    expect(row).toMatch(/words\.chatStyle/);
    expect(row).toMatch(/value: "bubble"[^}]*\}, \{ value: "board"/);
    expect(row).not.toMatch(/"flat"/);
  });

  it("every rule of the board's stylesheet is under `body.chat-board` (or a token on :root): the Bubble style is not touched by it", () => {
    const all = selectors(board);
    expect(all.length).toBeGreaterThan(20);
    for (const selector of all) expect(selector === ":root" || selector.startsWith(`${ON} `) || selector === ON, selector).toBe(true);
  });

  it("the Bubble style keeps its 640px column; only the board grows to 1100px (the input box follows the same token)", () => {
    expect(readFileSync(join(__dirname, "../../../Web/src/chat/01-page-and-messages.css"), "utf8")).toMatch(/--chat-max: 640px;/);
    expect(rule(board, ON)).toContain("--chat-max: 1100px");
    expect(rule(css, "#messages")).toContain("max-width: var(--chat-max)");
    expect(rule(css, "#composer-slot")).toContain("max-width: var(--chat-max)");
  });

  it("the board is two layers of existing tokens, light and dark: the board `--side`, the note `--bubble`, no border and no rule between notes", () => {
    expect(tokens.match(/--side:/g)).toHaveLength(2);
    expect(tokens.match(/--bubble:/g)).toHaveLength(2);
    expect(rule(board, `${ON} #messages > .in-board`)).toContain("background: var(--side)");
    expect(board).toMatch(/\.row\.note > :is\(\.speaker-column, \.bot-column, \.reaction-message-column\) \{ background: var\(--bubble\)/);
    const bandRules = [...board.matchAll(/#messages > \.in-board[^{]*\{[^}]*\}/g)].map((match) => match[0]);
    for (const text of bandRules) expect(text, text).not.toMatch(/border(?!-radius)|outline|box-shadow/);
    expect(board).not.toMatch(/border-(top|bottom)\s*:/);
  });

  it("no blank room under the newest board: no reserve token, no tail rule, the board's last row has only the board's own padding", () => {
    expect(bare).not.toMatch(/board-reserve|board-tail/);
    expect(bareCss).not.toMatch(/board-reserve|board-tail/);
    const last = rule(board, `${ON} #messages > .in-board.board-last`);
    expect(last).toContain("padding-bottom: var(--board-pad)");
    expect(last).not.toMatch(/calc/);
  });

  it("your line is not restyled: no sticky row, no `.turn-head` / `.pinned` / `.ask-face` rule, no opaque ground band behind it", () => {
    expect(bare).not.toMatch(/sticky|\.pinned|\.ask-face|\.ask-avatar|\.ask-name/);
    expect(bare).not.toMatch(/\.turn-head\b[^{]*\{/);
    expect(bareCss).not.toMatch(/\.turn-head|\.pinned/);
  });

  it("the board never makes columns: notes are rows stacked in the flat list; below 480px the padding is smaller", () => {
    expect(board).not.toMatch(/grid-template-columns|column-count/);
    expect(board).toMatch(/@media \(width < 480px\) \{ :root \{ --board-pad: 10px; \} \}/);
  });

  it("notes fill the board; plain text keeps 72ch while a figure, a table and a grid use the full width", () => {
    expect(board).toMatch(/\.row\.note > :is\(\.speaker-column, \.bot-column, \.reaction-message-column, \.bot-bubble\) \{[^}]*max-width: none/);
    const text = board.match(/\.row\.note \.markdown > :is\(([^)]*)\) \{ max-width: 72ch; \}/)?.[1] ?? "";
    expect(text).toContain("p");
    for (const wide of ["table", "pre", "figure", "grid"]) expect(text).not.toContain(wide);
  });

  it("the rows' actions float over the note's corner by the board's padding, and the flash goes over the board's colour", () => {
    expect(board).toMatch(/\.row\.note > \.message-actions, body\.chat-board \.row\.note > \.reply-button \{\s*position: absolute/);
    expect(board).toContain("right: calc(var(--edge-x, 0px) + var(--chat-overlay-inset))");
    expect(rule(board, `${ON} #messages > .in-board.flash`)).toContain("var(--side)");
  });

  it("a note's own face is not drawn beside it (the byline carries the face), and the board's rows join with no gap between them", () => {
    expect(rule(board, `${ON} .row.note > .avatar`)).toContain("display: none");
    expect(rule(board, `${ON} #messages > .in-board`)).toContain("margin-top: 0");
  });

  it("the byline's engine words are hidden behind the mark, never replaced by Cl / Cx / Ag", () => {
    expect(board).toMatch(/\.note-by \.engine-text \{ display: none; \}/);
    expect(readFileSync(join(__dirname, "../../../Web/src/engine-icons.ts"), "utf8")).not.toMatch(/["'`](Cl|Cx|Ag)["'`]/);
  });

  it("the pin bar's reserve: `.pin-holder` sets 64px, and the chart title stops short of it", () => {
    const pinCss = readFileSync(join(pluginDir, "botling.board/src/board.css"), "utf8");
    expect(pinCss).toMatch(/\.pin-holder \{[^}]*--pin-reserve: 64px/);
    const chart = readFileSync(join(pluginDir, "botling.cards/components/inline-chart/template.html"), "utf8");
    expect(chart).toMatch(/\.ch-title\{[^}]*padding-inline-end:var\(--pin-reserve,0\)/);
    // A sandboxed frame does not inherit the chat page's properties: the chat surface sets the same value itself.
    expect(chart).toContain('html[data-surface="chat"]{--pin-reserve:64px}');
  });
});
