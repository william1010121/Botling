import { useCallback, useMemo } from "react";
import { resultLinks, type ResultView } from "../../contract";
import { failureText, type WebChrome } from "../app-shared";
import { chatMainTabs } from "../chat-slot";
import type { Client } from "../client";
import { DISPATCH_TAB, mainTabsFor, shownTab, STORAGE_TAB } from "../main-tabs";
import type { WorkspaceStore, WorkspaceView } from "../store";
import { tabLayoutFor } from "../../contract/tab-layout";
import { resourceBridge } from "../DispatchSummary";
import { useTabPicks } from "../app-hooks";

/**
 * What the main area shows for the bot on screen: its chat, the worker watched, the plugin takeover, the main tabs and the one picked (a
 * plugin's tab, Storage or Chat). `chatSlots` is the `main/tab` slot's version: the tabs are read again when it changes.
 */
export function useShownView(client: Client, store: WorkspaceStore, view: WorkspaceView, web: WebChrome | undefined, chatSlots: number,
  setError: (message: string | null) => void) {
  const chat = view.chat;
  const results = useMemo<ResultView[]>(() => (chat ? resultLinks(chat.messages) : []), [chat]);
  const watching = view.subagent?.id ?? null;
  const bot = useMemo(() => view.bots.find((candidate) => candidate.id === chat?.botId) ?? null, [view.bots, chat?.botId]);
  // A plugin's page that a program part opened in the right panel's place (`ui.takeover`), while that bot's chat is shown.
  const takeover = !web && !watching && bot && view.plugins?.takeover?.botId === bot.id ? view.plugins.takeover : null;
  const takeoverView = takeover ? view.plugins?.takeovers?.find((entry) => entry.plugin === takeover.plugin && entry.id === takeover.view) ?? null : null;
  // A plugin's tab in the main area (plan W2), the one this bot showed last.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const tabs = useMemo(() => (bot && !web ? mainTabsFor(chatMainTabs(view.plugins), bot) : []), [bot, web, view.plugins, chatSlots]);
  const tabLayout = tabLayoutFor(view.settings?.tabLayouts, bot?.id);
  const tabPicks = useTabPicks(client, store, useCallback((failure: unknown) => setError(failureText(failure)), []),
    bot?.id, web ? null : view.settings ? tabLayout.defaultTab : undefined);
  const openingTab = tabPicks.openingTab;
  const shownKey = openingTab ?? (bot ? tabPicks.shown(bot.id) : null);
  const remembered = bot && !watching ? shownTab(tabs, shownKey ?? undefined) : null;
  const storageOn = !!bot && !web && !watching && shownKey === STORAGE_TAB;
  // Resource dispatch reads this Mac's CPU and memory, so only the desktop shell (its resources bridge) offers the tab.
  const dispatchOffered = !web && !!resourceBridge();
  const dispatchOn = !!bot && dispatchOffered && !watching && shownKey === DISPATCH_TAB;
  const tab = dispatchOn || storageOn ? null : remembered;
  return { chat, results, watching, bot, takeover, takeoverView, tabPicks, tab, dispatchOn, dispatchOffered, storageOn, tabs, tabLayout };
}
