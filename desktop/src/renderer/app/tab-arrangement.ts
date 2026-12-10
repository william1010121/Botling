import { CHAT_TAB, type TabLayout } from "../../contract/tab-layout";
import { NOTE_PLUGIN, STORAGE_TAB, tabKey, WHITEBOARD_PLUGIN, type MainTab } from "../main-tabs";

export interface HeaderTab {
  key: string;
  title: string;
  icon?: string;
  pluginTab?: MainTab;
}

const CHAT: HeaderTab = { key: CHAT_TAB, title: "Chat", icon: "bubble" };
const isBuiltInTab = (tab: MainTab) => tab.plugin === NOTE_PLUGIN || tab.plugin === WHITEBOARD_PLUGIN;

export function tabCatalog(tabs: MainTab[], storageTitle: string): HeaderTab[] {
  return [
    CHAT,
    ...tabs.map((tab): HeaderTab => ({ key: tabKey(tab), title: tab.title, icon: tab.icon, pluginTab: tab })),
    { key: STORAGE_TAB, title: storageTitle, icon: "tray" },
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

export function arrangeTabs(catalog: HeaderTab[], layout: TabLayout, order: string[], current: string, dragKey?: string) {
  const hidden = new Set(layout.hidden);
  const shown = new Set(layout.shown);
  const all = orderTabs(catalog, order).map((tab) => ({
    ...tab,
    title: Object.hasOwn(layout.labels, tab.key) ? layout.labels[tab.key]! : tab.title,
    visible: tab.key === CHAT_TAB || (!hidden.has(tab.key) && (shown.has(tab.key) ||
      !tab.pluginTab || isBuiltInTab(tab.pluginTab) || tab.pluginTab.forRole === "marked")),
  }));
  const bar = all.filter((tab) => tab.visible || tab.key === dragKey);
  const temporary = all.find((tab) => !tab.visible && tab.key === current);
  if (temporary && temporary.key !== dragKey) bar.push(temporary);
  const more = all.filter((tab) => !tab.visible || (tab.pluginTab && !isBuiltInTab(tab.pluginTab)));
  return { all, bar, more };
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
