// @vitest-environment jsdom
// A board's summary in the chat (user, 2026-11-22: each board gets its own summary; the board stays the plain, whole board; a switch on its top-right
// edge goes between the summary and the board's own content). The real chat page (Web/src/main.ts) in the notes board style with this plugin's web
// part loaded the way Botling loads it, and an interval summary handed to it as the decoration its program part makes. In the Bubble style the same
// decoration is the folded card it always was.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sent } from "../../../../Web/src/bridge";
import type { ChatState, MessageView } from "../../../../Web/src/types";
import type { CatchUpView } from "../src/types";
import { line, openPage, withSummaries } from "./page";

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
beforeEach(() => { chat++; });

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
    expect(tab()).toBeNull();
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
  it.each(["loading", "failed"] as const)("a %s summary: the board is shown as it is (every row), no switch, no card; nothing is lost", (kind) => {
    window.ccb.setState(stateOf(interval({ state: kind, bullets: [], error: kind === "failed" ? "boom" : undefined })));
    expect(folded()).toEqual([]);
    expect(tab()).toBeNull();
    expect(card()).toBeNull();
    expect(holder()!.hidden).toBe(true);
    expect(row("b1").closest(".board")!.classList.contains("board-empty")).toBe(false);
    expect(document.querySelector(".catchup-error, .catchup-loading")).toBeNull();
  });

  it("no summary at all: the same board, no switch", () => {
    window.ccb.setState(stateOf(null));
    expect(tab()).toBeNull();
    expect(card()).toBeNull();
    expect(folded()).toEqual([]);
  });

  it("a ready summary with no bullets is not a summary: the rows stay and there is no switch", () => {
    window.ccb.setState(stateOf(interval({ bullets: [] })));
    expect(folded()).toEqual([]);
    expect(tab()).toBeNull();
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
    expect(tab()).toBeNull();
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

  it("a summary being written again (still loading, old bullets kept) is not shown: the rows stay, no switch", () => {
    window.ccb.setState(stateOf(interval({ state: "loading" })));
    expect(folded()).toEqual([]);
    expect(tab()).toBeNull();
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
