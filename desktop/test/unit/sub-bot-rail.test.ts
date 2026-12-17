// A child chat in the app page: not a row of the left column, listed under its project bot as a row of
// its own kind, opening as a bot's chat (with the input box) titled "project bot › child chat".
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BotRow, railOrder, rowTarget, SubBotTitle } from "../../src/renderer/App";
import { SubagentRows } from "../../src/renderer/Rail";
import type { BotView, SubagentRowView } from "../../src/contract";

const base: BotView = { id: "p1", name: "botling", role: "manager", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const subRow: SubagentRowView = { id: "s1", title: "Settings page", status: "running", head: "claude", startedAt: 1, endedAt: null, unsettledAt: null, settled: false, prompt: "Continue", subBot: "s1" };
const plainRow: SubagentRowView = { id: "toolu_1", title: "Fix API", status: "running", head: "claude", startedAt: 2, endedAt: null, unsettledAt: null, settled: false, prompt: "Fix" };
const parent: BotView = { ...base, subagentRows: [subRow, plainRow] };
const sub: BotView = { ...base, id: "s1", name: "Settings page", role: "bot", job: "Continue", parent: "p1" };
const main: BotView = { ...base, id: "m", name: "Main bot", role: "main" };

describe("left column", () => {
  it("lists no row for a child chat, in the column or in a search", () => {
    const ids = railOrder([main, parent, sub], []).map((entry) => entry.bot.id);
    expect(ids).toEqual(["m", "p1"]);
    expect(railOrder([main, parent, sub], ["s1"]).map((entry) => entry.bot.id)).toEqual(["m", "p1"]);
  });
  it("lists it under its project bot as a child chat row, with no settle button", () => {
    const markup = renderToStaticMarkup(createElement(SubagentRows, { bot: parent, now: Date.now(), watching: null, onOpen() {}, onSettle() {} }));
    expect(markup).toContain('data-sub-bot="s1"');
    expect(markup).toContain("Chat in botling: Settings page");
    expect(markup).toContain(">chat<");
    expect(markup).not.toContain("Settle subagent Settings page");
    // A plain subagent keeps its settle button and has no kind tag.
    expect(markup).toContain("Settle subagent Fix API");
    expect(markup.match(/subagent-kind/g)).toHaveLength(1);
  });
  it("lists a child chat's own subagents nested under its row (project bot > child chat > subagent), and not under the project bot's own list", () => {
    const child: SubagentRowView = { ...plainRow, id: "toolu_child", title: "Check layout" };
    const sub2: BotView = { ...sub, subagentRows: [child] };
    const markup = renderToStaticMarkup(createElement(SubagentRows, { bot: parent, bots: [parent, sub2], now: Date.now(), watching: null, onOpen() {}, onSettle() {} }));
    expect(markup).toContain('data-subagent="toolu_child"');
    expect(markup).toContain("Subagent of Settings page");
    expect(markup).toContain("Settle subagent Check layout");
    expect(markup).toContain('subagent-rows nested" data-bot="s1"');
    // Order: the child chat's row, then its child directly under it.
    const at = (text: string) => markup.indexOf(text);
    expect(at('data-subagent="s1"')).toBeLessThan(at('data-subagent="toolu_child"'));
    // Without the bots list nothing is nested.
    expect(renderToStaticMarkup(createElement(SubagentRows, { bot: parent, now: Date.now(), watching: null, onOpen() {}, onSettle() {} }))).not.toContain("toolu_child");
  });
  it("lists child chats first, then workers; \"Show N more\" counts and hides only workers", () => {
    const worker = (id: string, startedAt: number): SubagentRowView => ({ ...plainRow, id, title: id, startedAt });
    const subAt = (id: string, startedAt: number): SubagentRowView => ({ ...subRow, id, title: id, subBot: id, startedAt });
    // Book order interleaves them (as the user saw): worker, child chat, child chat, worker, then more workers.
    const many: BotView = { ...base, subagentRows: [worker("w1", 10), subAt("tla", 9), subAt("specs", 8), worker("w2", 7), worker("w3", 6), worker("w4", 5), worker("w5", 4), worker("w6", 3)] };
    const render = (extra = {}) => renderToStaticMarkup(createElement(SubagentRows, { bot: many, now: Date.now(), watching: null, onOpen() {}, onSettle() {}, ...extra }));
    const ids = (markup: string) => [...markup.matchAll(/data-subagent="([^"]+)"/g)].map((match) => match[1]);
    const markup = render();
    const order = ids(markup);
    expect(order.slice(0, 2).sort()).toEqual(["specs", "tla"]);
    expect(order.slice(2)).toHaveLength(4);
    expect(order.slice(2).every((id) => id.startsWith("w"))).toBe(true);
    expect(markup).toContain("Show 2 more");
  });
  it("marks the row selected while the child chat's chat is on screen", () => {
    const shown = renderToStaticMarkup(createElement(SubagentRows, { bot: parent, now: Date.now(), watching: null, shownBot: "s1", onOpen() {}, onSettle() {} }));
    expect(shown).toMatch(/subagent-row selected[^"]*" data-subagent="s1"/);
    const other = renderToStaticMarkup(createElement(SubagentRows, { bot: parent, now: Date.now(), watching: null, shownBot: "p1", onOpen() {}, onSettle() {} }));
    expect(other).not.toMatch(/subagent-row selected[^"]*" data-subagent="s1"/);
  });
});

describe("opening a row", () => {
  it("a child chat row opens the bot's own chat (it has the input box); a subagent row its read-only view", () => {
    expect(rowTarget(subRow)).toEqual({ kind: "bot", botId: "s1" });
    expect(rowTarget(plainRow)).toEqual({ kind: "subagent", id: "toolu_1" });
  });
  it("its title says which project bot it belongs to, with a way back", () => {
    const markup = renderToStaticMarkup(createElement(SubBotTitle, { bot: sub, parent: base, onOpenParent() {} }));
    expect(markup).toContain(">botling</button>");
    expect(markup).toContain(">Settings page</span>");
    // "[S] Settings page · in botling".
    expect(markup).toContain('class="sbn-face"');
    expect(markup).toContain("in <button");
    expect(markup.indexOf("Settings page")).toBeLessThan(markup.indexOf("in <button"));
  });
  it("while a child chat is on screen, its project bot's row stays selected and says which one (navigation v5)", () => {
    const markup = renderToStaticMarkup(createElement(BotRow, { bot: base, selected: true, inside: "Settings page", look: "original", waiting: false, onSelect() {} }));
    expect(markup).toContain('class="bot-inside">› Settings page<');
    expect(markup).toContain("in Settings page");
    expect(markup).toContain('aria-current="page"');
    expect(renderToStaticMarkup(createElement(BotRow, { bot: base, selected: false, look: "original", waiting: false, onSelect() {} }))).not.toContain("bot-inside");
  });
});

describe("agents moved in (A1)", () => {
  const moved: SubagentRowView = { ...plainRow, id: "task-9", title: "Research the API", head: "codex", agentId: "ag-0123456789abcdef01234567", host: { botId: "p1", name: "botling" }, movable: { ok: true, reason: null } };
  it("a child chat's moved-in row, nested under it, shows where it runs and its ⋯ menu", () => {
    const sub2: BotView = { ...sub, subagentRows: [moved] };
    const opened: string[] = [];
    const markup = renderToStaticMarkup(createElement(SubagentRows, { bot: parent, bots: [parent, sub2], now: Date.now(), watching: null, onOpen() {}, onSettle() {}, onAgentMenu: (botId: string, row: SubagentRowView) => { opened.push(`${botId}/${row.id}`); } }));
    expect(markup).toContain('subagent-rows nested" data-bot="s1"');
    expect(markup).toMatch(/class="subagent-kind subagent-host"[^>]*>on botling</);
    expect(markup).toContain('aria-label="More for Research the API"');
    // Only rows that say whether they can move (agentMoves on) get the menu; a row with no host gets no chip.
    expect(markup).not.toContain('aria-label="More for Fix API"');
    expect(markup.match(/subagent-host/g)).toHaveLength(1);
  });
  it("without a menu handler there is no ⋯", () => {
    const markup = renderToStaticMarkup(createElement(SubagentRows, { bot: { ...parent, subagentRows: [moved] }, now: Date.now(), watching: null, onOpen() {}, onSettle() {} }));
    expect(markup).toContain(">on botling<");
    expect(markup).not.toContain("More for");
  });
});
