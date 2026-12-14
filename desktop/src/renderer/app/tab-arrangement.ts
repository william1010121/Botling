import { CHAT_TAB, type TabLayout } from "../../contract/tab-layout";
import { DISPATCH_TAB, NOTE_PLUGIN, STORAGE_TAB, tabKey, WHITEBOARD_PLUGIN, type MainTab } from "../main-tabs";

export interface HeaderTab {
  key: string;
  title: string;
  icon?: string;
  pluginTab?: MainTab;
  aliases?: string;
}

const CHAT: HeaderTab = { key: CHAT_TAB, title: "Chat", icon: "bubble", aliases: "聊天 對話" };
const isBuiltInTab = (tab: MainTab) => tab.plugin === NOTE_PLUGIN || tab.plugin === WHITEBOARD_PLUGIN;

/** The bar's tabs: Chat, the plugins' tabs, Storage, and (`dispatchTitle`: where it is offered) Resource dispatch. */
export function tabCatalog(tabs: MainTab[], storageTitle: string, dispatchTitle?: string): HeaderTab[] {
  return [
    CHAT,
    ...tabs.map((tab): HeaderTab => ({ key: tabKey(tab), title: tab.title, icon: tab.icon, pluginTab: tab })),
    { key: STORAGE_TAB, title: storageTitle, icon: "tray", aliases: "Storage Files 檔案 檔案庫" },
    ...(dispatchTitle ? [{ key: DISPATCH_TAB, title: dispatchTitle, icon: "chip", aliases: "Resource dispatch CPU quota workers 資源 調度 資源調度 額度" }] : []),
  ];
}

export function orderTabs(catalog: HeaderTab[], order: string[]): HeaderTab[] {
  const left = new Map(catalog.map((tab) => [tab.key, tab]));
  left.delete(CHAT_TAB);
  const ranked = [CHAT];
  for (const key of order) {
    const tab = left.get(key);
    if (tab) ranked.push(tab);
    left.delete(key);
  }
  return [...ranked, ...left.values()];
}

export function arrangeTabs(catalog: HeaderTab[], layout: TabLayout, order: string[], current: string,
  preview?: { key: string; pinned: boolean }) {
  const hidden = new Set(layout.hidden);
  const shown = new Set(layout.shown);
  const all = orderTabs(catalog, order).map((tab) => {
    const pinned = tab.key === CHAT_TAB || (preview?.key === tab.key ? preview.pinned
      : !hidden.has(tab.key) && (shown.has(tab.key) || !tab.pluginTab || isBuiltInTab(tab.pluginTab) || tab.pluginTab.forRole === "marked"));
    return { ...tab, pinned, title: Object.hasOwn(layout.labels, tab.key) ? layout.labels[tab.key]! : tab.title };
  });
  const bar = all.filter((tab) => tab.pinned);
  const temporary = all.find((tab) => tab.key === current && !tab.pinned);
  if (temporary) bar.push(temporary);
  return { all, bar };
}

export function searchTabs<T extends HeaderTab>(tabs: T[], query: string): T[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return tabs.filter((tab) => {
    const words = [tab.title, tab.key, tab.aliases, tab.pluginTab?.title, tab.pluginTab?.terms].filter(Boolean).join(" ").toLocaleLowerCase();
    return terms.every((term) => words.includes(term));
  });
}

/** The first n whole buttons, with the same gap as the rendered track. Chat is always at index zero. */
export function fitPinnedTabs(widths: number[], available: number, gap: number): number {
  let used = 0;
  for (const [index, width] of widths.entries()) {
    used += width + (index ? gap : 0);
    if (index && used > available) return index;
  }
  return widths.length;
}

export function fitTabBar(widths: number[], space: number, gap: number, activeIndex: number) {
  const count = fitPinnedTabs(widths, space, gap);
  if (activeIndex < count || activeIndex <= 0) return { count, activeWidth: null };
  const maximum = Math.max(26, space - (widths[0] ?? 0) - gap);
  const activeWidth = Math.min(maximum, widths[activeIndex] ?? maximum);
  return { count: fitPinnedTabs(widths.slice(0, activeIndex), space - activeWidth - gap, gap), activeWidth };
}

/** Move through the tabs on this surface, keeping the slots of tabs that are out of sight. */
export function moveTab(order: string[], surface: string[], key: string, to: number): string[] {
  const movable = surface.filter((tab) => tab !== CHAT_TAB);
  const from = movable.indexOf(key);
  if (from < 0 || from === to || to < 0 || to >= movable.length) return order;
  const slots = new Set(movable);
  movable.splice(from, 1);
  movable.splice(to, 0, key);
  let index = 0;
  return order.map((tab) => slots.has(tab) ? movable[index++]! : tab);
}
