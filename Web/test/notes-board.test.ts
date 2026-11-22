// The notes board on the page: the list stays flat (every row a direct child of #messages, found by data-id), and `turns.ts` puts the
// board's classes on those children after each state. The row-level cases (byline, question row, markTurns, pinning) are in
// desktop/test/unit/notes-board.test.ts; this file runs the whole page (main.ts) through `ccb.setState`.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sent } from "../src/bridge";
import type { ChatState, MessageView } from "../src/types";

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
// jsdom has no CSS.escape; finding a row by id (the quote jump) uses it.
(globalThis as { CSS?: unknown }).CSS ??= { escape: (value: string) => value };

const FACE = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
const message = (id: string, role: MessageView["role"], extra: Partial<MessageView> = {}): MessageView => ({
  id, role, text: `${role} ${id}`, stamp: null, avatar: null, choices: null, chosen: null, answer: null, open: false, display: null,
  attachments: null, replyTo: null, replyPreview: null, openable: false, ...extra,
});
let chat = 0;
const state = (messages: MessageView[], extra: Partial<ChatState> = {}): ChatState => ({
  botID: `board-${chat}`, botName: "Garden", messages, working: false, avatar: "", placeholder: "", replyingTo: null, pendingFiles: [], components: {}, ...extra,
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
    expect(["u1", "b1", "b2", "u2", "b3"].map(classes)).toEqual(["turn-head", "in-board board-first", "in-board board-last", "turn-head", "in-board board-first board-last board-tail"]);
    expect(child("u1").querySelector(".ask-face .ask-name")?.textContent).toBe("Garden");
    expect(child("b2").querySelector(".engine-mark")?.getAttribute("title")).toBe("Codex");
  });

  it("a reply that comes before your next line goes on the same board; the rows already drawn are the same elements", () => {
    window.ccb.setState(state(turn()));
    const before = ["u1", "b1", "b2"].map(child);
    window.ccb.setState(state([...turn(), message("w1", "bot", { avatar: FACE, sourceEngine: "claude", sourceAuthor: "worker-1" })]));
    expect(["u1", "b1", "b2"].map(child)).toEqual(before);
    expect(["u1", "b1", "b2", "w1"].map(classes)).toEqual(["turn-head", "in-board board-first", "in-board", "in-board board-last board-tail"]);
    // Your next line starts a new question row; the earlier board closes where it is.
    window.ccb.setState(state([...turn(), message("w1", "bot"), message("u2", "user", { avatar: FACE })]));
    expect(["u1", "w1", "u2"].map(classes)).toEqual(["turn-head", "in-board board-last", "turn-head"]);
    window.ccb.setState(state([...turn(), message("w1", "bot"), message("u2", "user", { avatar: FACE }), message("b4", "bot")]));
    expect(classes("b4")).toBe("in-board board-first board-last board-tail");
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
    expect(classes("b2")).toBe("in-board board-last board-tail");
  });

  it("a subagent's view has no question rows, so it has no board either", () => {
    window.ccb.setState(state(turn()));
    expect(child("b1").classList.contains("in-board")).toBe(true);
    window.ccb.setState(state(turn(), { botID: `sub-${chat}`, subagent: { id: "S", title: "check", owner: "Garden", status: "running", type: null } }));
    expect(list().querySelector(".turn-head, .in-board")).toBeNull();
  });

  it("the bot's face on your line follows the bot's name: a rename draws it again", () => {
    window.ccb.setState(state(turn()));
    expect(child("u1").querySelector(".ask-name")?.textContent).toBe("Garden");
    window.ccb.setState(state(turn(), { botName: "Orchard" }));
    expect(child("u1").querySelector(".ask-name")?.textContent).toBe("Orchard");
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
});
