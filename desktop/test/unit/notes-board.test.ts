// @vitest-environment jsdom
// The notes board (user, 2026-11-22: "在我還沒有傳入新訊息之前，他們就會在白板裡面留言，然後我就是用滾動的來看"): each turn opens with your
// question row (the bot's face and your bubble, pinned at the top while the turn scrolls) and everything said after it, by anyone, sits
// on one board under it, each reply a note headed by a byline (engine mark, face, name). The list stays flat, so incremental drawing and
// every `data-id` lookup are as before: `turns.ts` only puts classes on #messages' children. jsdom only: no window, no focus taken.
// The page-level cases (a state through `ccb.setState`) are in Web/test/notes-board.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readChatCss } from "../../../Web/test/helpers/chat-css";
import { markTurns, pinCurrentHead, rowInView } from "../../../Web/src/turns";
import { messageElement } from "../../../Web/src/messages";
import { showMainSpeed } from "../../../Web/src/subagent-speed";
import type { ChatState } from "../../../Web/src/types";
import type { MessageView } from "../../../Web/src/types";

const message = (id: string, role: MessageView["role"], extra: Partial<MessageView> = {}): MessageView => ({
  id, role, text: `${role} ${id}`, stamp: null, avatar: null, choices: null, chosen: null, answer: null, open: false, display: null,
  attachments: null, replyTo: null, replyPreview: null, openable: false, ...extra,
});
const FACE = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";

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

describe("the question row", () => {
  it("opens with the bot's face (and, for a narrow page, its name) before your bubble, in one row", () => {
    const row = messageElement(message("u", "user", { avatar: FACE }), {}, "board", "Garden");
    const [face, ...rest] = [...row.children] as HTMLElement[];
    expect(face!.className).toBe("ask-face");
    expect(face!.querySelector("img.avatar.ask-avatar")?.getAttribute("src")).toBe(FACE);
    expect(face!.querySelector(".ask-name")?.textContent).toBe("Garden");
    expect(face!.title).toBe("Garden");
    expect(rest.map((child) => child.className.split(" ")[0])).toEqual(["user-body", "reply-button"]);
    expect(row.querySelector(".user-bubble")?.textContent).toBe("user u");
  });

  it("without a face (a subagent's view, an older host) it is the line it was; without a name, no name", () => {
    expect(messageElement(message("u", "user"), {}, "board", "Garden").querySelector(".ask-face")).toBeNull();
    expect(messageElement(message("u", "user", { avatar: FACE }), {}).querySelector(".ask-name")).toBeNull();
  });
});

describe("markTurns: which rows head a turn and which sit on its board", () => {
  const list = (html: string) => {
    const element = document.createElement("div");
    element.id = "messages";
    element.innerHTML = html;
    return element;
  };
  const marks = (element: HTMLElement) => [...element.children].map((child) => ["turn-head", "in-board", "board-first", "board-last", "board-tail"].filter((name) => child.classList.contains(name)).join(" "));

  it("your line heads a turn; the rows after it, whoever wrote them, are its board; the board's ends and the newest board's tail are marked", () => {
    const element = list('<div class="row user" data-id="u1"></div><div class="row bot" data-id="b1"></div><div class="row bot" data-id="b2"></div><div class="row notice" data-id="n"></div>'
      + '<div class="row user" data-id="u2"></div><div class="row bot" data-id="b3"></div>');
    markTurns(element);
    expect(marks(element)).toEqual(["turn-head", "in-board board-first", "in-board", "in-board board-last", "turn-head", "in-board board-first board-last board-tail"]);
  });

  it("a stamped line is a head when it holds your row, and a note when it holds a reply; a decoration and the live rows are on the board", () => {
    const element = list('<div class="stamped" data-x="1"><div class="stamp">Today</div><div class="row user" data-id="u"></div></div><div class="row bot" data-id="b"></div>'
      + '<div class="decoration-extra"></div><div class="stamped"><div class="stamp">Later</div><div class="row bot" data-id="c"></div></div><div class="row bot typing"></div><div class="call-in-status"></div>');
    markTurns(element);
    expect(marks(element)).toEqual(["turn-head", "in-board board-first", "in-board", "in-board", "in-board", "in-board board-last board-tail"]);
  });

  it("rows before your first line (a window that starts inside a turn) are a board without a head", () => {
    const element = list('<div class="row bot"></div><div class="row bot"></div><div class="row user"></div>');
    markTurns(element);
    expect(marks(element)).toEqual(["in-board board-first", "in-board board-last", "turn-head"]);
  });

  it("a row folded away or hidden is not counted: the corners go on what is shown, and a newest board whose last row is hidden has no tail on it", () => {
    const element = list('<div class="row user"></div><div class="row bot decoration-folded"></div><div class="row bot" id="shown"></div><div class="row bot typing" style="display: none"></div>');
    markTurns(element);
    expect(marks(element)).toEqual(["turn-head", "", "in-board board-first board-last board-tail", ""]);
  });

  it("a child with the hidden attribute is not counted either", () => {
    const element = list('<div class="row user"></div><div class="row bot"></div><div class="decoration-extra" hidden></div>');
    markTurns(element);
    expect(marks(element)).toEqual(["turn-head", "in-board board-first board-last board-tail", ""]);
  });

  it("is off in a subagent's view (no question rows): every class is taken off", () => {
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
    expect(element.querySelector("#b")!.className).toBe("row bot in-board board-last board-tail");
    watch.disconnect();
  });
});

describe("pinCurrentHead: the turn being read keeps its question row at the top", () => {
  /** A scroller at y = 100 and `heads` whose tops (and heights) are as given. */
  function page(tops: number[], height = 60) {
    const scroller = document.createElement("main");
    scroller.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
    const list = document.createElement("div");
    const heads = tops.map((top) => {
      const head = document.createElement("div");
      head.className = "row user turn-head";
      head.getBoundingClientRect = () => ({ top }) as DOMRect;
      Object.defineProperty(head, "offsetHeight", { value: height });
      list.append(head, document.createElement("div"));
      return head;
    });
    return { scroller, list, heads, pinned: () => heads.map((head) => head.classList.contains("pinned")) };
  }

  it("pins nothing while the first question is still in view", () => {
    const { scroller, list, pinned } = page([300, 800]);
    pinCurrentHead(scroller, list);
    expect(pinned()).toEqual([false, false]);
  });

  it("pins the last question whose top has reached the page's top, and only that one", () => {
    const { scroller, list, pinned } = page([-900, -200, 500]);
    pinCurrentHead(scroller, list);
    expect(pinned()).toEqual([false, true, false]);
  });

  it("the next question takes over as it reaches the pinned one's bottom, not after it has slid under", () => {
    const { scroller, list, heads, pinned } = page([100, 400]);
    pinCurrentHead(scroller, list);
    expect(pinned()).toEqual([true, false]);
    heads[1]!.getBoundingClientRect = () => ({ top: 100 + 60 + 1 }) as DOMRect;
    pinCurrentHead(scroller, list);
    expect(pinned()).toEqual([false, true]);
    // Scrolled back up: the earlier one is pinned again.
    heads[1]!.getBoundingClientRect = () => ({ top: 100 + 60 + 2 }) as DOMRect;
    pinCurrentHead(scroller, list);
    expect(pinned()).toEqual([true, false]);
  });

  it("looks only at the list's own children (a row inside a card is not a question row)", () => {
    const { scroller, list, pinned } = page([300]);
    const inner = document.createElement("div");
    inner.className = "turn-head";
    inner.getBoundingClientRect = () => ({ top: -500 }) as DOMRect;
    list.querySelector(".turn-head")!.append(inner);
    pinCurrentHead(scroller, list);
    expect(pinned()).toEqual([false]);
    expect(inner.classList.contains("pinned")).toBe(false);
  });
});

describe("rowInView: the row the reading place is kept by", () => {
  /** Children with the given tops (each 100px tall, `pinned` / without data-id as asked), the scroller's box 0..500. */
  function list(rows: { top: number; pinned?: boolean; id?: string | null }[]) {
    const element = document.createElement("div");
    for (const [index, row] of rows.entries()) {
      const child = document.createElement("div");
      if (row.pinned) child.classList.add("pinned");
      if (row.id !== null) child.dataset.id = row.id ?? `r${index}`;
      child.getBoundingClientRect = () => ({ top: row.top, bottom: row.top + 100, height: 100 }) as DOMRect;
      element.append(child);
    }
    return element;
  }
  const box = { top: 0, bottom: 500 };

  it("is the first child in view", () => {
    expect(rowInView(list([{ top: -300 }, { top: -50 }, { top: 60 }]), box)?.dataset.id).toBe("r1");
  });

  it("is never the pinned question row, whose sticky box stays at the top whatever the scroll", () => {
    expect(rowInView(list([{ top: -900 }, { top: 0, pinned: true }, { top: 40 }]), box)?.dataset.id).toBe("r2");
  });

  it("with `withId`, only a message's own row (a live row without data-id is passed over)", () => {
    const element = list([{ top: 10, id: null }, { top: 120 }]);
    expect(rowInView(element, box)?.dataset.id).toBeUndefined();
    expect(rowInView(element, box, true)?.dataset.id).toBe("r1");
  });
});

describe("the stylesheets: what the board's look depends on (read as text, nothing is opened)", () => {
  const css = readChatCss();
  const board = readFileSync(join(__dirname, "../../../Web/src/chat/07-notes-board.css"), "utf8");
  const tokens = readFileSync(join(__dirname, "../../../Web/src/tokens.css"), "utf8");
  const pluginDir = join(__dirname, "../../builtin-plugins");
  /** The declarations of every rule in `text` whose selector text is exactly `selector` (it starts a line), joined. */
  const rule = (text: string, selector: string): string => {
    const found = [...text.matchAll(new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`, "g"))].map((match) => match[1]);
    expect(found.length, selector).toBeGreaterThan(0);
    return found.join(" ");
  };

  it("the Flat style is gone: no `chat-flat` anywhere in the page's CSS, and the settings page has no Chat style row", () => {
    expect(css).not.toContain("chat-flat");
    expect(readFileSync(join(__dirname, "../../src/renderer/SidebarSettings.tsx"), "utf8")).not.toMatch(/chatStyle|chat-style/i);
  });

  it("the board is two layers of existing tokens, light and dark: the board `--side`, the note `--bubble`, no border and no rule between notes", () => {
    expect(tokens.match(/--side:/g)).toHaveLength(2);
    expect(tokens.match(/--bubble:/g)).toHaveLength(2);
    expect(rule(board, "#messages > .in-board")).toContain("background: var(--side)");
    expect(board).toMatch(/\.row\.note > :is\(\.speaker-column, \.bot-column, \.reaction-message-column\) \{ background: var\(--bubble\)/);
    const bandRules = [...board.matchAll(/#messages > \.in-board[^{]*\{[^}]*\}/g)].map((match) => match[0]);
    for (const text of bandRules) expect(text, text).not.toMatch(/border(?!-radius)|outline|box-shadow/);
    expect(board).not.toMatch(/border-(top|bottom)\s*:/);
  });

  it("the question row is opaque and sticks below the popovers and the top bar (z-index under 10), only while it is the current one", () => {
    const pinned = rule(board, "#messages > .turn-head.pinned");
    expect(pinned).toContain("position: sticky");
    expect(Number(pinned.match(/z-index: (\d+)/)?.[1])).toBeLessThan(10);
    expect(rule(board, "#messages > .turn-head")).toContain("background: var(--ground)");
    expect(board).not.toMatch(/\.turn-head \{[^}]*position: sticky/);
  });

  it("one midline: the face before the bubble, centred; the user bubble keeps its own max width (not set here)", () => {
    expect(board).toMatch(/\.turn-head\.row, \.turn-head > \.row\.user \{[^}]*align-items: center/);
    expect(board).not.toMatch(/\.user-bubble \{[^}]*max-width/);
    expect(board).toMatch(/\.turn-head \.ask-face \{[^}]*order: -2/);
  });

  it("below 480px the question row is two lines (the name shows, the row wraps) and the board is one column", () => {
    const narrow = board.slice(board.indexOf("@media (width < 480px) {\n  /* Two lines"));
    expect(narrow).toContain("flex-wrap: wrap");
    expect(narrow).toMatch(/\.ask-face \{ flex: 1 0 100%/);
    expect(narrow).toMatch(/\.ask-name \{ display: inline/);
    // The board never makes columns: notes are rows stacked in the flat list.
    expect(board).not.toMatch(/grid-template-columns|column-count/);
    expect(board).toMatch(/@media \(width < 480px\) \{ :root \{ --board-pad: 10px/);
  });

  it("notes fill the board; plain text keeps 72ch while a figure, a table and a grid use the full width", () => {
    expect(board).toMatch(/\.row\.note > :is\(\.speaker-column, \.bot-column, \.reaction-message-column, \.bot-bubble\) \{[^}]*max-width: none/);
    const text = board.match(/\.row\.note \.markdown > :is\(([^)]*)\) \{ max-width: 72ch; \}/)?.[1] ?? "";
    expect(text).toContain("p");
    for (const wide of ["table", "pre", "figure", "grid"]) expect(text).not.toContain(wide);
    expect(css).toMatch(/--chat-max: 1100px/);
    expect(rule(css, "#messages")).toContain("max-width: var(--chat-max)");
    expect(rule(css, "#composer-slot")).toContain("max-width: var(--chat-max)");
  });

  it("the rows' actions float over the note's corner by the board's padding, and the flash goes over the board's colour", () => {
    expect(board).toMatch(/\.row\.note > \.message-actions, \.row\.note > \.reply-button \{\s*position: absolute/);
    expect(board).toContain("right: calc(var(--edge-x, 0px) + var(--chat-overlay-inset))");
    expect(rule(board, "#messages > .in-board.flash")).toContain("var(--side)");
    // Your own line jumped to: its opaque ground would hide `.row.flash`, so the highlight is drawn over that ground.
    const headFlash = rule(board, "#messages > .turn-head.flash");
    expect(headFlash).toContain("var(--ground)");
    expect(headFlash).toContain("rgb(76 141 255 / 0.12)");
  });

  it("a very long question scrolls inside its bubble (capped at min(30vh, 240px)) instead of covering the page while pinned", () => {
    const bubble = rule(board, ".turn-head .user-bubble");
    expect(bubble).toContain("max-height: min(30vh, 240px)");
    expect(bubble).toContain("overflow-y: auto");
  });

  it("a note's own face is not drawn beside it (the byline carries the face), and the board's rows join with no gap between them", () => {
    expect(rule(board, ".row.note > .avatar")).toContain("display: none");
    expect(rule(board, "#messages > .in-board")).toContain("margin-top: 0");
  });

  it("the byline's engine words are hidden behind the mark, never replaced by Cl / Cx / Ag", () => {
    expect(board).toMatch(/\.note-by \.engine-text \{ display: none; \}/);
    expect(readFileSync(join(__dirname, "../../../Web/src/engine-icons.ts"), "utf8")).not.toMatch(/["'`](Cl|Cx|Ag)["'`]/);
  });

  it("room is left under the newest board and nothing is drawn there (no new interactive feature)", () => {
    expect(rule(board, "#messages > .in-board.board-tail")).toContain("var(--board-reserve)");
    expect(board).not.toMatch(/\.board-tail::(before|after)/);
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
