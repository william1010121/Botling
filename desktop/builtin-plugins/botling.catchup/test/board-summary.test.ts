// @vitest-environment jsdom
// A board's summary in the chat (user, 2026-11-22: each board gets its own summary; the board stays the plain, whole board; a switch on its top-left
// edge goes between the summary and the board's own content). The real chat page (Web/src/main.ts) in the notes board style with this plugin's web
// part loaded the way Botling loads it, and an interval summary handed to it as the decoration its program part makes. In the Bubble style the same
// decoration is the folded card it always was.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sent } from "../../../../Web/src/bridge";
import { resetBoardAsks } from "../../../../Web/src/board-summary";
import type { ChatState, MessageView } from "../../../../Web/src/types";
import type { CatchUpView } from "../src/types";
import { catchupCSS, chatCSS, line, openPage, withSummaries } from "./page";

const interval = (extra: Partial<CatchUpView> = {}): CatchUpView => ({
  key: "iv1", kind: "interval", ids: ["b1", "b2", "b3"], count: 3, state: "ready", bullets: ["Build passed for 51db02f0", "!! Ship it now?"],
  model: "gpt-test", manual: true, automatic: true, speakerCounts: { claude: 3 }, requestedBy: null, ...extra,
});
let chat = 0;
/** u1 b1 b2 b3 | u2 b4: the board of b1 b2 b3 is past; with `latest`, it is the newest (nothing of yours after it). */
const stateOf = (view: CatchUpView | null, extra: Partial<ChatState> = {}, latest = false): ChatState => withSummaries({
  botID: `board-summary-${chat}`, botName: "Garden",
  messages: (latest ? ["u1", "b1", "b2", "b3"] : ["u1", "b1", "b2", "b3", "u2", "b4"]).map((id) => line(id, id.startsWith("u") ? "user" : "bot")) as MessageView[],
  working: false, avatar: "face", placeholder: "", replyingTo: null, pendingFiles: [], components: {}, chatStyle: "board",
  intervalSummaries: view ? [view] : [], ...extra,
});
const row = (id: string) => document.querySelector<HTMLElement>(`#messages [data-id="${id}"]`)!;
const folded = () => ["b1", "b2", "b3", "b4"].filter((id) => row(id)?.classList.contains("decoration-folded"));
const tab = () => document.querySelector<HTMLElement>("#messages > .board-tab");
const press = () => document.querySelector<HTMLButtonElement>("#messages > .board-tab button")!;
const card = () => document.querySelector<HTMLElement>(".catchup-board-summary");
const holder = () => card()?.closest<HTMLElement>(".decoration-extra") ?? document.querySelector<HTMLElement>(".decoration-extra");

beforeAll(openPage);
beforeEach(() => { chat++; resetBoardAsks(); sent.length = 0; });

describe("a past board with a ready summary, in the notes board style", () => {
  it("shows the summary alone in its board (a short block, no scroll to it): its bullets, a decision marked, no card chrome; the rows are folded", () => {
    window.ccb.setState(stateOf(interval()));
    expect(card()).not.toBeNull();
    expect(holder()!.hidden).toBe(false);
    expect(card()!.closest(".board")!.contains(row("b1"))).toBe(true);
    expect([...card()!.querySelectorAll(".catchup-bullets li")].map((li) => li.textContent)).toEqual(expect.arrayContaining([expect.stringContaining("Build passed for 51db02f0")]));
    expect(card()!.querySelector(".catchup-bullets li.decision")).not.toBeNull();
    expect(card()!.querySelector(".catchup-by")?.textContent).toContain("gpt-test");
    expect(folded()).toEqual(["b1", "b2", "b3"]);
    expect(row("b4").classList.contains("decoration-folded")).toBe(false);
    // The old card's chrome and the shelf's clipped little tiles are not part of the board's summary.
    expect(document.querySelector(".catchup-card, .catchup-divider, .catchup-shelf, .catchup-line")).toBeNull();
  });

  it("has a switch on the board's top edge, before the board: an icon with a tooltip and a label, no letters", () => {
    window.ccb.setState(stateOf(interval()));
    expect(tab()!.nextElementSibling).toBe(card()!.closest(".board"));
    expect(press().querySelector("svg")).not.toBeNull();
    expect(press().textContent!.trim()).toBe("");
    expect(press().getAttribute("aria-label")).toBeTruthy();
    expect(press().title).toBe(press().getAttribute("aria-label"));
  });

  it("pressing it shows the board's own content (rows back, no summary), and again the summary; a streamed state in between changes neither", () => {
    window.ccb.setState(stateOf(interval()));
    press().click();
    expect(folded()).toEqual([]);
    expect(holder()!.hidden).toBe(true);
    expect(card()!.closest<HTMLElement>(".decoration-extra")!.hidden).toBe(true);
    window.ccb.setState(stateOf(interval(), { working: true }));
    expect(folded()).toEqual([]);
    expect(press().dataset.mode).toBe("original");
    press().click();
    expect(folded()).toEqual(["b1", "b2", "b3"]);
    expect(holder()!.hidden).toBe(false);
    window.ccb.setState(stateOf(interval({ bullets: ["Build passed for 51db02f0", "!! Ship it now?", "Docs updated"] })));
    expect(folded()).toEqual(["b1", "b2", "b3"]);
    expect(card()!.querySelectorAll(".catchup-bullets li")).toHaveLength(3);
  });

  it("the choice survives going to another chat and coming back", () => {
    window.ccb.setState(stateOf(interval()));
    press().click();
    const botID = `board-summary-${chat}`;
    window.ccb.setState(stateOf(null, { botID: `${botID}-other` }));
    expect(press().dataset.mode).toBe("idle");
    window.ccb.setState(stateOf(interval(), { botID }));
    expect(folded()).toEqual([]);
    expect(press().dataset.mode).toBe("original");
  });
});

describe("the newest board", () => {
  it("shows its own content by default even with a ready summary, and the switch shows the summary", () => {
    window.ccb.setState(stateOf(interval(), {}, true));
    expect(folded()).toEqual([]);
    expect(holder()!.hidden).toBe(true);
    expect(tab()).not.toBeNull();
    press().click();
    expect(folded()).toEqual(["b1", "b2", "b3"]);
    expect(holder()!.hidden).toBe(false);
  });
});

describe("no summary to show", () => {
  it.each([["loading", "busy"], ["failed", "idle"]] as const)("a %s summary: the board is shown as it is (every row), no card, nothing is lost; its switch is %s (an automatic failure stays quiet)", (kind, mode) => {
    window.ccb.setState(stateOf(interval({ state: kind, bullets: [], error: kind === "failed" ? "boom" : undefined })));
    expect(folded()).toEqual([]);
    expect(press().dataset.mode).toBe(mode);
    expect(card()).toBeNull();
    expect(holder()!.hidden).toBe(true);
    expect(row("b1").closest(".board")!.classList.contains("board-empty")).toBe(false);
    expect(document.querySelector(".catchup-error, .catchup-loading")).toBeNull();
  });

  it("no summary at all: the same board, its switch idle (every board has one)", () => {
    window.ccb.setState(stateOf(null));
    expect(press().dataset.mode).toBe("idle");
    expect(card()).toBeNull();
    expect(folded()).toEqual([]);
  });

  it("a ready summary with no bullets is not a summary: the rows stay and the switch is idle", () => {
    window.ccb.setState(stateOf(interval({ bullets: [] })));
    expect(folded()).toEqual([]);
    expect(press().dataset.mode).toBe("idle");
  });
});

describe("the Bubble style", () => {
  it("is the folded card it always was: no switch, no board summary, the rows folded behind the card", () => {
    window.ccb.setState(stateOf(interval(), { chatStyle: "bubble" }));
    expect(document.querySelector(".catchup-card")).not.toBeNull();
    expect(card()).toBeNull();
    expect(tab()).toBeNull();
    expect(document.querySelector(".board")).toBeNull();
    expect(folded()).toEqual(["b1", "b2", "b3"]);
  });

  it("a card of unread lines (the folded group) is the card it was in the board style too", () => {
    const unread = { key: "uk", kind: "unread" as const, ids: ["b1", "b2", "b3"], count: 3, state: "ready" as const, bullets: ["a"], model: "m", since: "18:04", until: "18:36", latest: "Claude: x" };
    window.ccb.setState(withSummaries({ ...stateOf(null), catchUp: unread }));
    expect(document.querySelector(".catchup-card")).not.toBeNull();
    expect(card()).toBeNull();
    // It is not a board summary, so the board's switch has no summary to switch to: it is the one that asks for one.
    expect(press().dataset.mode).toBe("idle");
    expect(folded()).toEqual(["b1", "b2", "b3"]);
  });
});

describe("telling the program part which style the chat is in", () => {
  const styleCalls = () => (sent as unknown as Record<string, unknown>[]).filter((message) => message.type === "hostCall" && message.method === "style");

  it("says it when the page is in the notes board style (once, not on every state) and when it is not any more", () => {
    window.ccb.setState(stateOf(null, { chatStyle: "bubble" }));
    sent.length = 0;
    window.ccb.setState(stateOf(null));
    expect(styleCalls()).toHaveLength(1);
    expect(styleCalls()[0]).toMatchObject({ plugin: "botling.catchup", params: { botId: `board-summary-${chat}`, board: true } });
    window.ccb.setState(stateOf(null, { working: true }));
    window.ccb.setState(stateOf(null, { working: false }));
    expect(styleCalls()).toHaveLength(1);
    window.ccb.setState(stateOf(null, { chatStyle: "bubble" }));
    expect(styleCalls()).toHaveLength(2);
    expect(styleCalls()[1]).toMatchObject({ params: { board: false } });
  });
});

describe("probes (review of 2026-11-22)", () => {
  const styleCalls = () => (sent as unknown as Record<string, unknown>[]).filter((message) => message.type === "hostCall" && message.method === "style");

  it("pressing the switch changes the switch at once (the page sorts the boards on the press, not on the next state)", () => {
    window.ccb.setState(stateOf(interval()));
    const before = press().getAttribute("aria-label");
    press().click();
    expect(press().dataset.mode).toBe("original");
    expect(press().getAttribute("aria-label")).not.toBe(before);
    press().click();
    expect(press().dataset.mode).toBe("summary");
    expect(press().getAttribute("aria-label")).toBe(before);
  });

  it("a summary being written again (still loading, old bullets kept) is not shown: the rows stay, the switch is busy", () => {
    window.ccb.setState(stateOf(interval({ state: "loading" })));
    expect(folded()).toEqual([]);
    expect(press().dataset.mode).toBe("busy");
    expect(card()).toBeNull();
  });

  it("the same chat going from the Bubble style to the board: its card is drawn again as the board's summary", () => {
    window.ccb.setState(stateOf(interval(), { chatStyle: "bubble" }));
    expect(document.querySelector(".catchup-card")).not.toBeNull();
    window.ccb.setState(stateOf(interval()));
    expect(card()).not.toBeNull();
    expect(document.querySelector(".catchup-card")).toBeNull();
    expect(tab()).not.toBeNull();
  });

  it("a subagent's view is not leaving the board style: the program part is not told the chat left it", () => {
    window.ccb.setState(stateOf(null, { chatStyle: "bubble" }));
    sent.length = 0;
    window.ccb.setState(stateOf(null));
    expect(styleCalls()).toHaveLength(1);
    window.ccb.setState(stateOf(null, { subagent: { id: "S", title: "check", owner: "Garden", status: "running", type: null } as unknown as ChatState["subagent"] }));
    window.ccb.setState(stateOf(null));
    expect(styleCalls()).toHaveLength(1);
  });

  it("the summary's holder carries the board head class only in the board style (the CSS that takes the card's spacing off)", () => {
    window.ccb.setState(stateOf(interval()));
    expect(holder()!.classList.contains("catchup-board-head")).toBe(true);
    window.ccb.setState(stateOf(interval(), { chatStyle: "bubble" }));
    expect(holder()!.classList.contains("catchup-board-head")).toBe(false);
  });

  it("a call that failed (the program part was restarting) is made again with the next state", async () => {
    window.ccb.setState(stateOf(null, { chatStyle: "bubble" }));
    sent.length = 0;
    window.ccb.setState(stateOf(null));
    expect(styleCalls()).toHaveLength(1);
    window.ccb.hostReply(styleCalls()[0]!.callID as number, false, "restarting");
    // Waits for the call again (each try is one more state), not for a time.
    await vi.waitFor(() => {
      window.ccb.setState(stateOf(null, { working: styleCalls().length % 2 === 0 }));
      expect(styleCalls()).toHaveLength(2);
    });
    expect(styleCalls()[1]).toMatchObject({ params: { board: true } });
  });
});

describe("every board has the switch, and pressing one with no summary asks the program part (user, 2026-11-22: 「每一個白板都可以按…我可以手動觸發的」)", () => {
  const intervalCalls = () => (sent as unknown as Record<string, unknown>[]).filter((message) => message.type === "hostCall" && message.method === "interval");
  const tabs = () => [...document.querySelectorAll<HTMLButtonElement>("#messages > .board-tab button")];
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  it("a chat with no summary at all: both boards (the past one and the newest) have an idle switch, an icon with a tooltip", () => {
    window.ccb.setState(stateOf(null));
    expect(tabs().map((button) => button.dataset.mode)).toEqual(["idle", "idle"]);
    for (const button of tabs()) {
      expect(button.querySelector("svg")).not.toBeNull();
      expect(button.textContent!.trim()).toBe("");
      expect(button.title).toBeTruthy();
    }
  });

  it("pressing it calls the program part's `interval` with the chat and your line before the board (the footer button's own call: same summarizer, same prompt), once, and goes busy", () => {
    window.ccb.setState(stateOf(null));
    tabs()[0]!.click();
    tabs()[0]!.click();
    expect(intervalCalls()).toHaveLength(1);
    expect(intervalCalls()[0]).toMatchObject({ plugin: "botling.catchup", params: { botId: `board-summary-${chat}`, userMessageId: "u1" } });
    expect(tabs()[0]!.dataset.mode).toBe("busy");
    expect(tabs()[1]!.dataset.mode).toBe("idle");
    window.ccb.setState(stateOf(null, { working: true }));
    expect(tabs()[0]!.dataset.mode).toBe("busy");
  });

  it("the program part answered that it started and the summary is written: the board shows it (the newest one too), and the switch goes back to the board", async () => {
    window.ccb.setState(stateOf(null, {}, true));
    press().click();
    window.ccb.hostReply(intervalCalls()[0]!.callID as number, true, { started: true });
    await settle();
    expect(press().dataset.mode).toBe("busy");
    window.ccb.setState(stateOf(interval({ state: "loading", requestedBy: "user", automatic: false, attempt: 3 }), {}, true));
    expect(press().dataset.mode).toBe("busy");
    window.ccb.setState(stateOf(interval({ requestedBy: "user", automatic: false, attempt: 3 }), {}, true));
    expect(folded()).toEqual(["b1", "b2", "b3"]);
    expect(card()).not.toBeNull();
    expect(press().dataset.mode).toBe("summary");
    press().click();
    expect(folded()).toEqual([]);
    expect(press().dataset.mode).toBe("original");
    expect(intervalCalls()).toHaveLength(1);
  });

  it("a summary being written for the press that the program part then drops (your next line found the board changed, a short board): idle again, not a spinner that turns failed", async () => {
    window.ccb.setState(stateOf(null, {}, true));
    press().click();
    window.ccb.hostReply(intervalCalls()[0]!.callID as number, true, { started: true });
    await settle();
    window.ccb.setState(stateOf(interval({ state: "loading", requestedBy: "user", automatic: false, attempt: 3 }), {}, true));
    expect(press().dataset.mode).toBe("busy");
    // Your next line: the board is closed, its stale summary dropped (no decoration for it any more).
    window.ccb.setState(stateOf(null));
    expect(tabs()[0]!.dataset.mode).toBe("idle");
    expect(tabs()[0]!.hasAttribute("aria-busy")).toBe(false);
  });

  it("the program part said it did not start (nothing to summarize, or the call failed): the switch is failed with a tooltip; pressing it asks again", async () => {
    window.ccb.setState(stateOf(null, {}, true));
    press().click();
    window.ccb.hostReply(intervalCalls()[0]!.callID as number, true, { started: false });
    await settle();
    expect(press().dataset.mode).toBe("failed");
    expect(press().title).toBeTruthy();
    press().click();
    expect(intervalCalls()).toHaveLength(2);
    expect(press().dataset.mode).toBe("busy");
    window.ccb.hostReply(intervalCalls()[1]!.callID as number, false, "restarting");
    await settle();
    expect(press().dataset.mode).toBe("failed");
  });

  it("a summary the user asked for that failed: the switch is failed (the model's own error stays in the program part); pressing it asks again and waits for a newer run", () => {
    window.ccb.setState(stateOf(interval({ state: "failed", bullets: [], error: "boom", requestedBy: "user", automatic: false, attempt: 4 })));
    expect(press().dataset.mode).toBe("failed");
    expect(folded()).toEqual([]);
    press().click();
    expect(intervalCalls()).toHaveLength(1);
    expect(press().dataset.mode).toBe("busy");
    window.ccb.setState(stateOf(interval({ state: "failed", bullets: [], error: "boom", requestedBy: "user", automatic: false, attempt: 4 }), { working: true }));
    expect(press().dataset.mode).toBe("busy");
    window.ccb.setState(stateOf(interval({ state: "failed", bullets: [], error: "boom", requestedBy: "user", automatic: false, attempt: 7 })));
    expect(press().dataset.mode).toBe("failed");
  });

  it("the Bubble style and a subagent's view have no switch, so nothing can be asked there", () => {
    window.ccb.setState(stateOf(null, { chatStyle: "bubble" }));
    expect(tab()).toBeNull();
    window.ccb.setState(stateOf(null, { subagent: { id: "S", title: "check", owner: "Garden", status: "running", type: null } as unknown as ChatState["subagent"] }));
    expect(tab()).toBeNull();
    expect(intervalCalls()).toEqual([]);
  });

  it("opening a chat, drawing and toggling make no call to `interval`", () => {
    window.ccb.setState(stateOf(interval()));
    window.ccb.setState(stateOf(interval(), { working: true }));
    press().click();
    press().click();
    window.ccb.setState(stateOf(null));
    expect(intervalCalls()).toEqual([]);
  });
});

// A board that grew after its summary (user, 2026-11-22: 「過時後可重按重新統整」): the program part's view says `stale` (and `refresh` while the whole
// board is summarized again, or when that failed); the page shows a second button beside the toggle, and a press on it is the `interval` call.
describe("a stale summary: asked again from a second button", () => {
  const intervalCalls = () => (sent as unknown as Record<string, unknown>[]).filter((message) => message.type === "hostCall" && message.method === "interval");
  const redo = () => document.querySelector<HTMLButtonElement>("#messages > .board-tab button.board-tab-redo");
  const asked = { requestedBy: "user", automatic: false, attempt: 3 } as const;

  it("a ready summary with `stale` has the toggle and a second button; a fresh one has only the toggle", () => {
    // The past board's own switch (the newest board has its own, idle, one).
    const own = () => [...tab()!.querySelectorAll<HTMLButtonElement>("button")];
    window.ccb.setState(stateOf(interval({ ...asked })));
    expect(own()).toHaveLength(1);
    window.ccb.setState(stateOf(interval({ ...asked, stale: true })));
    expect(own().map((button) => button.dataset.mode)).toEqual(["summary", "stale"]);
    expect(redo()!.querySelector("svg")).not.toBeNull();
    expect(redo()!.textContent!.trim()).toBe("");
    expect(redo()!.title).toBeTruthy();
    expect(folded()).toEqual(["b1", "b2", "b3"]);
    window.ccb.setState(stateOf(interval({ ...asked, stale: false })));
    expect(own()).toHaveLength(1);
  });

  it("pressing it calls `interval` with the chat and your line before the board, once, and goes busy; the old summary stays; no model is asked by drawing or toggling", () => {
    window.ccb.setState(stateOf(interval({ ...asked, stale: true })));
    press().click();
    press().click();
    expect(intervalCalls()).toHaveLength(0);
    redo()!.click();
    redo()!.click();
    expect(intervalCalls()).toHaveLength(1);
    expect(intervalCalls()[0]).toMatchObject({ plugin: "botling.catchup", params: { botId: `board-summary-${chat}`, userMessageId: "u1" } });
    expect(redo()!.dataset.mode).toBe("busy");
    window.ccb.setState(stateOf(interval({ ...asked, stale: true, refresh: { state: "loading", attempt: 6 } }), { working: true }));
    expect(redo()!.dataset.mode).toBe("busy");
    expect(card()).not.toBeNull();
    expect(folded()).toEqual(["b1", "b2", "b3"]);
    expect(intervalCalls()).toHaveLength(1);
  });

  it("the whole board summarized: the new summary (another range) replaces it, the second button goes, and a later state does not ask again", () => {
    window.ccb.setState(stateOf(interval({ ...asked, stale: true })));
    redo()!.click();
    window.ccb.setState(stateOf(interval({ ...asked, stale: true, refresh: { state: "loading", attempt: 6 } })));
    window.ccb.setState(stateOf(interval({ ...asked, key: "iv2", attempt: 6, bullets: ["The whole board, written again"] })));
    expect(redo()).toBeNull();
    expect(card()!.textContent).toContain("The whole board, written again");
    expect(folded()).toEqual(["b1", "b2", "b3"]);
    expect(press().dataset.mode).toBe("summary");
    window.ccb.setState(stateOf(interval({ ...asked, key: "iv2", attempt: 6, bullets: ["The whole board, written again"] }), { working: true }));
    expect(intervalCalls()).toHaveLength(1);
  });

  it("a refresh that failed: the old summary stays, the second button is failed with a tooltip; pressing it asks again and waits for a newer run", () => {
    window.ccb.setState(stateOf(interval({ ...asked, stale: true, refresh: { state: "failed", attempt: 4 } })));
    expect(redo()!.dataset.mode).toBe("failed");
    expect(card()).not.toBeNull();
    expect(folded()).toEqual(["b1", "b2", "b3"]);
    redo()!.click();
    expect(intervalCalls()).toHaveLength(1);
    expect(redo()!.dataset.mode).toBe("busy");
    window.ccb.setState(stateOf(interval({ ...asked, stale: true, refresh: { state: "failed", attempt: 4 } }), { working: true }));
    expect(redo()!.dataset.mode).toBe("busy");
    window.ccb.setState(stateOf(interval({ ...asked, stale: true, refresh: { state: "failed", attempt: 8 } })));
    expect(redo()!.dataset.mode).toBe("failed");
  });

  it("the toggle between the summary and the board works on a stale one", () => {
    window.ccb.setState(stateOf(interval({ ...asked, stale: true })));
    press().click();
    expect(folded()).toEqual([]);
    expect(press().dataset.mode).toBe("original");
    expect(redo()!.dataset.mode).toBe("stale");
    press().click();
    expect(folded()).toEqual(["b1", "b2", "b3"]);
  });

  it("the Bubble style is as it was: the card, no switch, no second button", () => {
    window.ccb.setState(stateOf(interval({ ...asked, stale: true }), { chatStyle: "bubble" }));
    expect(tab()).toBeNull();
    expect(redo()).toBeNull();
    expect(document.querySelector(".catchup-card")).not.toBeNull();
  });
});

// The old footer button under each span's last reply ("Summarize N replies", the plugin's `interval-summary-trigger`): in the notes board style the
// board's own switch asks for a summary, so the footer button is hidden there (user, 2026-11-22: 「在板樣式隱藏它」). In the Bubble style it is as before.
describe("the footer's \"Summarize N replies\" button in the notes board style", () => {
  const triggers = () => [...document.querySelectorAll<HTMLElement>(".interval-summary-trigger")];
  const withSheet = (css: string, run: () => void) => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(style);
    try { run(); } finally { style.remove(); }
  };

  it("hidden by the page's own sheet in the board style, with or without the plugin's sheet; still made (the model path stays), and the Web sheet alone does not hide it in Bubble", () => {
    window.ccb.setState(stateOf(null));
    expect(triggers().length).toBeGreaterThan(0);
    expect(document.body.classList.contains("chat-board")).toBe(true);
    withSheet(chatCSS, () => { for (const trigger of triggers()) expect(getComputedStyle(trigger).display).toBe("none"); });
    withSheet(chatCSS + catchupCSS, () => { for (const trigger of triggers()) expect(getComputedStyle(trigger).display).toBe("none"); });
    window.ccb.setState(stateOf(null, { chatStyle: "bubble" }));
    expect(triggers().length).toBeGreaterThan(0);
    expect(document.body.classList.contains("chat-board")).toBe(false);
    withSheet(chatCSS, () => { for (const trigger of triggers()) expect(getComputedStyle(trigger).display).not.toBe("none"); });
    // As before: the plugin's own sheet hides it in Bubble.
    withSheet(chatCSS + catchupCSS, () => { for (const trigger of triggers()) expect(getComputedStyle(trigger).display).toBe("none"); });
  });

  it("pressing it (a test can) still makes the same `interval` call: the model path is not removed", () => {
    window.ccb.setState(stateOf(null));
    sent.length = 0;
    triggers()[0]!.click();
    expect((sent as unknown as Record<string, unknown>[]).filter((message) => message.method === "interval")).toHaveLength(1);
  });
});

// Probe for a survivor of the mutation batch (run 20261122-232447-70478-b54b1986), NOT RUN: the budget was spent by the batch.
describe("probes (mutation batch of the stale summary)", () => {
  it("G3: an answer without `started: true` is not a start: the switch is failed", async () => {
    window.ccb.setState(stateOf(null, {}, true));
    press().click();
    const call = (sent as unknown as Record<string, unknown>[]).filter((message) => message.type === "hostCall" && message.method === "interval").at(-1)!;
    window.ccb.hostReply(call.callID as number, true, {});
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(press().dataset.mode).toBe("failed");
  });
});
