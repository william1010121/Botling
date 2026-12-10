import { expect, it } from "vitest";
import { EMPTY_TAB_LAYOUT, tabLayoutFor } from "../../src/contract/tab-layout";
import { NOTE_PLUGIN, STORAGE_TAB, tabKey, WHITEBOARD_PLUGIN, type MainTab } from "../../src/renderer/main-tabs";
import { arrangeTabs, moveTab, tabCatalog } from "../../src/renderer/app/tab-arrangement";

const note: MainTab = { plugin: NOTE_PLUGIN, id: "note", title: "Note", forRole: "any" };
const board: MainTab = { plugin: WHITEBOARD_PLUGIN, id: "board", title: "Whiteboard", forRole: "main" };
const bench: MainTab = { plugin: "card-bench", id: "bench.tab", title: "Bench", forRole: "any" };
const review: MainTab = { plugin: "card-bench", id: "review.tab", title: "Review", forRole: "any" };
const coach: MainTab = { plugin: "reading-coach", id: "coach.paper", title: "Reading", forRole: "marked" };
const catalog = tabCatalog([note, board, bench, review, coach], "Storage");

it("keeps registry order and default visibility until the bot has an arrangement", () => {
  const { bar, more } = arrangeTabs(catalog, EMPTY_TAB_LAYOUT, [], "chat");
  expect(bar.map((tab) => tab.key)).toEqual(["chat", tabKey(note), tabKey(board), tabKey(coach), STORAGE_TAB]);
  expect(more.map((tab) => tab.key)).toEqual([tabKey(bench), tabKey(review), tabKey(coach)]);
});

it("applies explicit visibility and labels, skips unavailable tabs and appends new tabs", () => {
  const layout = { ...EMPTY_TAB_LAYOUT, shown: [tabKey(bench)], hidden: [tabKey(note), tabKey(coach)],
    labels: { [tabKey(bench)]: "Results" } };
  const order = [STORAGE_TAB, tabKey(note), "removed/view", tabKey(bench), tabKey(bench), tabKey(coach), "chat"];
  const { all, bar, more } = arrangeTabs(catalog, layout, order, "chat");
  expect(all.map((tab) => tab.key)).toEqual(["chat", STORAGE_TAB, tabKey(note), tabKey(bench), tabKey(coach), tabKey(board), tabKey(review)]);
  expect(bar.map((tab) => tab.title)).toEqual(["Chat", "Storage", "Results", "Whiteboard"]);
  expect(more.map((tab) => tab.title)).toEqual(["Note", "Results", "Reading", "Review"]);
});

it("temporarily puts only the exact tab opened under + in the bar", () => {
  const layout = { ...EMPTY_TAB_LAYOUT, hidden: [tabKey(note)] };
  const keys = (current: string) => arrangeTabs(catalog, layout, [], current).bar.map((tab) => tab.key);
  expect(keys(tabKey(bench))).toEqual(["chat", tabKey(board), tabKey(coach), STORAGE_TAB, tabKey(bench)]);
  expect(keys(tabKey(note))).toEqual(["chat", tabKey(board), tabKey(coach), STORAGE_TAB, tabKey(note)]);
  expect(keys("chat")).toEqual(["chat", tabKey(board), tabKey(coach), STORAGE_TAB]);
});

it("moves bar tabs through visible slots, keeping Chat and hidden slots in place", () => {
  const order = ["chat", tabKey(note), tabKey(bench), STORAGE_TAB];
  const bar = ["chat", tabKey(note), STORAGE_TAB];
  expect(moveTab(order, bar, STORAGE_TAB, 0)).toEqual(["chat", STORAGE_TAB, tabKey(bench), tabKey(note)]);
  expect(moveTab(order, bar, "chat", 1)).toBe(order);
  expect(moveTab(order, bar, STORAGE_TAB, 2)).toBe(order);
});

it("reads layout ids as own keys", () => {
  expect(tabLayoutFor({}, "constructor")).toBe(EMPTY_TAB_LAYOUT);
  expect(tabLayoutFor({}, "__proto__")).toBe(EMPTY_TAB_LAYOUT);
});
