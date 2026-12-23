// @vitest-environment jsdom
// A card locks itself on the click. When the pick or typed answer does not land, the page opens it again and says so.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sent } from "../../../Web/src/bridge";
import type { BotView, MessageView } from "../../src/contract";
import { editorMessageAllowed } from "../../src/editor-host-wire";
import { chatState } from "../../src/renderer/payload";

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
const bot: BotView = { id: "B", name: "eeg", role: "main", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const choices = [{ label: "A", detail: null, recommended: false, action: null }, { label: "B", detail: null, recommended: false, action: null }];
const line = (id: string, more: Partial<MessageView> = {}): MessageView => ({ id, role: "bot", text: "Which?", time: "2026-01-01T00:00:00Z", choices, chosen: null, answer: null, ...more });
const show = (message: MessageView) => window.ccb.setState(chatState(bot, { botId: "B", messages: [message], running: null, live: [] }).state);
const options = () => [...document.querySelectorAll<HTMLButtonElement>("#messages .choice")];
const field = () => document.querySelector<HTMLInputElement>("#messages .question-other input")!;
const note = () => document.querySelector("#messages .interrupted-note")?.textContent ?? "";

beforeAll(async () => {
  document.body.innerHTML = '<main id="scroller"><div id="messages"></div></main><div id="composer-slot"></div>';
  await import("../../../Web/src/main");
});
beforeEach(() => { sent.length = 0; });

describe("an answer that did not land", () => {
  it("opens the card again with the line, and keeps it through a later redraw until answered", () => {
    show(line("q1"));
    options()[1]!.click();
    expect(options().every((button) => button.disabled)).toBe(true);
    window.ccb.answerFailed({ botID: "B", messageID: "q1", words: [] });
    expect(options().map((button) => button.disabled)).toEqual([false, false]);
    expect(note()).toContain("eeg");
    show(line("q1", { text: "Which one?" }));
    expect(note()).toContain("eeg");
    options()[1]!.click();
    expect(sent.filter((action) => action.type === "choose")).toHaveLength(2);
    show(line("q1", { chosen: 1 }));
    expect(note()).toBe("");
  });

  it("keeps the typed words in the box", () => {
    show(line("q2"));
    field().value = "neither, use C";
    field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(field().disabled).toBe(true);
    window.ccb.answerFailed({ botID: "B", messageID: "q2", words: ["neither, use C"] });
    expect([field().disabled, field().value]).toEqual([false, "neither, use C"]);
    field().value = "use D";
    field().dispatchEvent(new Event("input"));
    show(line("q2", { text: "Which one?" }));
    expect(field().value).toBe("use D");
  });

  it("the native chat surface lets the message through", () => {
    expect(editorMessageAllowed("down", { botling: "answerFailed", botID: "B", messageID: "q1", words: ["x"] })).toBe(true);
  });
});
