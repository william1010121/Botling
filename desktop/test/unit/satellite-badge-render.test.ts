// @vitest-environment jsdom
// R16 · the satellite worker's host badge as drawn: on its receipt (the subagent card in its bot's turn) and in its own
// view's header in the production chat page, and on its row in the left column (static markup). Offline adds a line to
// the header and marks the badge; nothing already shown is taken away (CS-14).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { SubagentView, type BotView, type MessageView, type SatelliteHostView, type StepView, type SubagentRowView } from "../../src/contract";
import { subagentView } from "../../src/core/bot";
import { readSubagent, SubagentBook } from "../../src/core/subagents";
import { chatState, subagentState } from "../../src/renderer/payload";
import { RailWorkerList, type RailWorkerActions } from "../../src/renderer/RailWorkers";
import { railWorkers, type RailMarks } from "../../src/renderer/rail-workers";
import { SatelliteBadge } from "../../src/renderer/satellite-badge";
import { satelliteBadgeText } from "../../src/renderer/satellites-text";
import { setLanguage } from "../../../Web/src/i18n";

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
const bot: BotView = { id: "B", name: "Main", role: "main", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 1, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const PLACE = "box/repo";
const host = (state: SatelliteHostView["state"]): SatelliteHostView => ({ place: PLACE, state });

beforeAll(async () => {
  document.body.innerHTML = '<main id="scroller"><div id="messages"></div></main><div id="composer-slot"></div>';
  await import("../../../Web/src/main");
});
afterEach(() => { setLanguage("en"); window.ccb.setState(chatState({ ...bot, subagents: 0 }, { botId: "empty", messages: [], running: null, live: [] }).state); });

describe("the receipt (subagent card) of a satellite worker", () => {
  const receipt = (satellite?: SatelliteHostView): StepView => ({ id: "w-sat", kind: "subagent", tool: "app_handoff", title: "Tester", detail: null, output: null, failed: false, done: false, status: "running", count: 2, ...(satellite ? { satellite } : {}) });
  const show = (satellite?: SatelliteHostView, lang: string | null = null) => {
    const message: MessageView = { id: "m1", role: "bot", text: "Sent it to the box.", time: "2026-12-15T05:00:00Z", steps: [receipt(satellite)] };
    window.ccb.setState(chatState(bot, { botId: "B", messages: [message], running: null, live: [] }, new Date(), null, { lang }).state);
    return document.querySelector<HTMLElement>(".subagent-card")!;
  };

  it("carries the host icon and place after the counts, its words as the tooltip and in the card's label", () => {
    const card = show(host("live"));
    const badge = card.querySelector<HTMLElement>(".subagent-meta .sat-host")!;
    expect(badge.querySelector("svg")).not.toBeNull();
    expect(badge.querySelector(".sat-host-name")?.textContent).toBe(PLACE);
    expect(badge.title).toBe("Runs on box/repo (another machine)");
    expect(badge.querySelector(".sat-host-dot")).toBeNull();
    expect(card.getAttribute("aria-label")).toContain("Runs on box/repo");
    expect(card.querySelector(".subagent-meta")?.textContent).toMatch(/2 tool.* · box\/repo$/);
  });

  it("marks offline and gone on the badge; a local worker's card has no badge", () => {
    expect(show(host("offline")).querySelector(".sat-host.offline .sat-host-dot")).not.toBeNull();
    expect(show(host("gone")).querySelector(".sat-host.gone")?.getAttribute("aria-label")).toContain("removed from this app");
    expect(show().querySelector(".sat-host")).toBeNull();
  });

  it("speaks Traditional Chinese with the page", () => {
    // The page takes its language from the state (Settings), as in the app.
    expect(show(host("offline"), "zh-Hant").querySelector(".sat-host")?.getAttribute("title")).toBe("在 box/repo · 離線：工作在那台機器上繼續，已顯示的內容保留");
  });
});

describe("the satellite worker's own view", () => {
  const child = readSubagent({
    id: "w-sat", description: "Tester", prompt: "Test it on the box.", type: "claude-worker", status: "running", background: true, startedAt: 0, runtime: { engine: "claude" },
    steps: [
      { id: "s1", kind: "text", title: "Looking at the repo.", failed: false, done: true },
      { id: "s2", kind: "tool", tool: "Bash", title: "Run tests", detail: "npm test", failed: false, done: true },
      { id: "s3", kind: "text", title: "All green so far.", failed: false, done: true },
    ],
  })!;
  const show = (satellite: SatelliteHostView | undefined) => {
    const book = new SubagentBook([child]);
    if (satellite) book.satelliteOf = () => satellite;
    window.ccb.setState(subagentState(bot, SubagentView.parse(subagentView(child, bot.name, book, "claude"))).state);
    return document.getElementById("subagent-bar")!;
  };

  it("is drawn like a local worker's, with the host badge after the engine badge", () => {
    const local = show(undefined);
    const localText = document.getElementById("messages")!.textContent;
    expect(local.querySelector(".sat-host")).toBeNull();
    const bar = show(host("live"));
    expect(document.getElementById("messages")!.textContent).toBe(localText);
    expect(bar.querySelector(".engine-badge + .sat-host .sat-host-name")?.textContent).toBe(PLACE);
    expect(bar.querySelector(".satellite-offline")).toBeNull();
  });

  it("offline adds a status line and keeps every line already shown (CS-14)", () => {
    show(host("live"));
    const before = document.getElementById("messages")!.textContent!;
    expect(before).toContain("All green so far.");
    const bar = show(host("offline"));
    expect(document.getElementById("messages")!.textContent).toBe(before);
    const line = bar.querySelector<HTMLElement>(".satellite-offline")!;
    expect(line.getAttribute("role")).toBe("status");
    expect(line.textContent).toContain("box/repo is offline");
    expect(bar.querySelector(".sat-host.offline")).not.toBeNull();
    // Back online: the line goes, the transcript is still the same.
    expect(show(host("live")).querySelector(".satellite-offline")).toBeNull();
    expect(document.getElementById("messages")!.textContent).toBe(before);
  });

  it("an ended run shows no offline line", () => {
    child.status = "completed"; child.endedAt = 5; child.result = "All green.";
    try {
      expect(show(host("offline")).querySelector(".satellite-offline")).toBeNull();
    } finally { child.status = "running"; delete child.endedAt; delete child.result; }
  });
});

describe("the satellite worker's row (left column, static markup)", () => {
  const NOW = new Date(2026, 11, 15, 5, 0).getTime();
  const row = (over: Partial<SubagentRowView> & { id: string }): SubagentRowView => ({
    title: over.id, status: "running", head: "claude", startedAt: NOW - 60_000, endedAt: null, unsettledAt: null, settled: false, prompt: "do it", ...over,
  });
  const marks: RailMarks = { viewed: { legacy: new Set(), legacyBefore: 0, completions: new Map() }, since: 0, watching: null, folded: new Set(), all: new Set() };
  const actions: RailWorkerActions = { onOpen() {}, onSettle() {}, onAll() {}, onToggleJob() {} };
  const draw = (rows: SubagentRowView[], lang: string | null) => {
    const owner = { ...bot, id: "botling", name: "botling", subagentRows: rows } as BotView;
    return renderToStaticMarkup(createElement(RailWorkerList, { botId: "botling", list: railWorkers(owner, [owner], NOW, marks), name: "botling", now: NOW, lang, actions }));
  };

  it("shows the host badge before the state, offline marked, its words in the row's label", () => {
    const out = draw([row({ id: "Tester", satellite: host("offline") }), row({ id: "Local" })], null);
    expect(out).toContain('class="sat-badge offline rail-wk-machine"');
    expect(out).toContain('<span class="sat-badge-name" aria-hidden="true">box/repo</span>');
    expect(out).toContain('<span class="sat-badge-dot" aria-hidden="true"></span>');
    expect(out).toContain("Tester, On box/repo · offline: its work goes on there; what is shown stays, Running");
    expect(out.match(/sat-badge /g)).toHaveLength(1);
  });

  it("words for every state in both languages, the place as given", () => {
    for (const lang of ["en", "zh-Hant"] as const) {
      const words = (["live", "offline", "gone"] as const).map((state) => satelliteBadgeText(host(state), lang));
      expect(new Set(words).size).toBe(3);
      for (const text of words) expect(text).toContain(PLACE);
    }
    expect(satelliteBadgeText(host("gone"), "zh-Hant")).toBe("在 box/repo · 已從此 App 移除：不再追蹤它的執行");
    expect(renderToStaticMarkup(createElement(SatelliteBadge, { satellite: undefined }))).toBe("");
    const gone = renderToStaticMarkup(createElement(SatelliteBadge, { satellite: host("gone"), lang: "en", className: "wk-host" }));
    expect(gone).toContain('data-state="gone"');
    expect(gone).toContain('role="img"');
  });
});
