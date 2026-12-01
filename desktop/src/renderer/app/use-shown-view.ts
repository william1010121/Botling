import { useCallback, useMemo } from "react";
import { resultLinks, type ResultView } from "../../contract";
import { failureText, type WebChrome } from "../app-shared";
import { chatMainTabs } from "../chat-slot";
import type { Client } from "../client";
import { alwaysShown, mainTabsFor, pinnedFor, shownTab, STORAGE_TAB, visibleTabs, WHITEBOARD_PLUGIN } from "../main-tabs";
import type { WorkspaceStore, WorkspaceView } from "../store";
import { useTabPicks } from "../app-hooks";

/**
 * What the main area shows for the bot on screen: its chat, the worker watched, the plugin takeover, the main tabs and the one picked (a
 * plugin's tab, Storage, the whiteboard or Chat). `chatSlots` is the `main/tab` slot's version: the tabs are read again when it changes.
 */
export function useShownView(client: Client, store: WorkspaceStore, view: WorkspaceView, web: WebChrome | undefined, chatSlots: number, whiteboardOn: boolean,
  setError: (message: string | null) => void) {
  const chat = view.chat;
  const results = useMemo<ResultView[]>(() => (chat ? resultLinks(chat.messages) : []), [chat]);
  const watching = view.subagent?.id ?? null;
  const bot = useMemo(() => view.bots.find((candidate) => candidate.id === chat?.botId) ?? null, [view.bots, chat?.botId]);
  // A plugin's page that a program part opened in the right panel's place (`ui.takeover`), while that bot's chat is shown.
  const takeover = !web && !watching && bot && view.plugins?.takeover?.botId === bot.id ? view.plugins.takeover : null;
  const takeoverView = takeover ? view.plugins?.takeovers?.find((entry) => entry.plugin === takeover.plugin && entry.id === takeover.view) ?? null : null;
  // A plugin's tab in the main area (plan W2), the one this bot showed last; it takes the whiteboard's place too.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const tabs = useMemo(() => (bot && !web ? mainTabsFor(chatMainTabs(view.plugins), bot) : []), [bot, web, view.plugins, chatSlots]);
  // botling.whiteboard's tab; with that plugin off there is no whiteboard.
  const boardTab = bot?.role === "main" ? tabs.find((candidate) => candidate.plugin === WHITEBOARD_PLUGIN) ?? null : null;
  // Each bot's tab: the pick at once, settings.json's when none of ours is on its way (useTabPicks).
  const tabPicks = useTabPicks(client, store, useCallback((failure: unknown) => setError(failureText(failure)), []));
  const shownKey = bot ? tabPicks.shown(bot.id) : null;
  const remembered = bot && !watching ? shownTab(tabs, shownKey ?? undefined) : null;
  // The app's own Storage tab (StorageTab.tsx), right of the plugins' tabs; not in Botling Web.
  const storageOn = !!bot && !web && !watching && shownKey === STORAGE_TAB;
  // The main bot opens on the whiteboard unless you last picked Chat (or Storage): the choice is kept for the next start.
  const tab = storageOn ? null : remembered ?? (boardTab && whiteboardOn && !watching ? boardTab : null);
  // Dynamic tabs: the header draws Note and the Whiteboard, the tabs this bot pinned, the one on screen and the ones a plugin marked it for;
  // the "More tabs" menu offers the rest (main-tabs.ts `visibleTabs`).
  const pinnedKeys = pinnedFor(view.settings?.pinnedTabs, bot?.id ?? "");
  const { shown: headerTabs } = useMemo(() => visibleTabs(tabs, { pinned: pinnedKeys, current: tab }), [tabs, pinnedKeys, tab]);
  const menuTabs = useMemo(() => tabs.filter((candidate) => !alwaysShown(candidate)), [tabs]);
  return { chat, results, watching, bot, takeover, takeoverView, boardTab, tabPicks, tab, storageOn, pinnedKeys, headerTabs, menuTabs };
}
