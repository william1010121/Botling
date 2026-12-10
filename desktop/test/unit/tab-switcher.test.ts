import { expect, it } from "vitest";
import { actionForEvent, bindingsFor, findConflict } from "../../src/contract/shortcuts";
import { EMPTY_TAB_LAYOUT } from "../../src/contract/tab-layout";
import { arrangeTabs, fitPinnedTabs, fitTabBar, searchTabs, tabCatalog } from "../../src/renderer/app/tab-arrangement";

const catalog = tabCatalog([
  { plugin: "work-planner", id: "gantt", title: "甘特圖", forRole: "marked" },
  { plugin: "lab", id: "lab.eeg", title: "腦波", forRole: "any" },
], "檔案庫");

it("keeps marked tabs visible and finds tabs by title, view id, plugin id or built-in alias", () => {
  const { all, bar } = arrangeTabs(catalog, EMPTY_TAB_LAYOUT, [], "work-planner/gantt");
  expect(bar.map((tab) => tab.key)).toEqual(["chat", "work-planner/gantt", "botling/storage"]);
  for (const term of ["甘特", "GANTT", "work-planner"]) {
    expect(searchTabs(all, term).map((tab) => tab.key)).toEqual(["work-planner/gantt"]);
  }
  expect(searchTabs(all, "storage").map((tab) => tab.key)).toEqual(["botling/storage"]);
});

it("shows only whole buttons and restores tabs in pinned order when space returns", () => {
  const widths = [60, 84, 108, 36];
  expect(fitPinnedTabs(widths, 300, 2)).toBe(4);
  expect(fitPinnedTabs(widths, 249, 2)).toBe(2);
  expect(fitPinnedTabs(widths, 146, 2)).toBe(2);
  expect(fitPinnedTabs(widths, 145, 2)).toBe(1);
  expect(fitTabBar(widths, 145, 2, 3)).toEqual({ count: 1, activeWidth: 36 });
  expect(fitTabBar(widths, 110, 2, 2)).toEqual({ count: 1, activeWidth: 48 });
  expect(fitTabBar(widths, 300, 2, 2)).toEqual({ count: 4, activeWidth: null });
});

it("reserves the switcher and visible-tab shortcuts through the shared bindings", () => {
  const event = (key: string, shiftKey = false, altKey = false) => ({ key, code: "", metaKey: true, ctrlKey: false, altKey, shiftKey });
  const bindings = bindingsFor({});
  expect(actionForEvent(event("k"), bindings)).toBe("tabSwitcher");
  expect(actionForEvent(event("k", true), bindings)).toBe("search");
  expect(actionForEvent(event("3"), bindings)).toBe("mainTab3");
  expect(actionForEvent(event("3", false, true), bindings)).toBe("pinnedSubBot3");
  expect(findConflict("plugin.command", "Mod+3", {})).toEqual({ kind: "shortcut", id: "mainTab3" });
});
