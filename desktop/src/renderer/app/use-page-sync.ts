import { useEffect } from "react";
import type { BotView } from "../../contract";
import type { WebChrome } from "../app-shared";
import type { Client } from "../client";
import { shownChat, tabKey, type MainTab } from "../main-tabs";
import type { BuiltinRunner } from "../Plugins";
import type { WorkspaceStore, WorkspaceView } from "../store";

/**
 * A plugin's program part asked to show a bot with one of its tabs (`ui.showTab(…, { open: true })`): as its frame's openTab would.
 * Said once per request (`seq`).
 */
export function useOpenTabRequest(store: WorkspaceStore, web: WebChrome | undefined, view: WorkspaceView, runBuiltin: BuiltinRunner) {
  const openTabSeq = view.openTab?.seq ?? 0;
  useEffect(() => {
    const asked = store.getView().openTab;
    if (web || !asked) return;
    runBuiltin(asked.plugin, { id: "botling.openTab", botId: asked.botId, plugin: asked.plugin, view: asked.view });
  }, [openTabSeq]);
}

/**
 * The core learns what the main window shows, for plugins' `workspace.current`; said again after every snapshot
 * (a restarted core knows nothing). Botling Web's page never says it: it is not the main window.
 */
export function useShownReport(client: Client, web: WebChrome | undefined, view: WorkspaceView, bot: BotView | null,
  watching: string | null, tab: MainTab | null, storageOn: boolean, dispatchOn: boolean, fail?: (error: unknown) => void) {
  const shownTabKey = tab ? tabKey(tab) : null;
  const declared = tab?.tabBot === true;
  useEffect(() => {
    if (web || !view.ready) return;
    void client.request(shownChat(bot?.id ?? null, { subagent: !!watching, tab, storage: storageOn, dispatch: dispatchOn })).catch(error => { if (declared) fail?.(error); });
  }, [client, web, view.ready, view.resyncs, bot?.id, watching, shownTabKey, declared, storageOn, dispatchOn, fail]);
}

/** Reading a chat clears its unread count. */
export function useReadUnread(client: Client, bot: BotView | null) {
  useEffect(() => {
    if (bot && bot.unread > 0) void client.request({ type: "chat.read", botId: bot.id }).catch(() => {});
  }, [client, bot]);
}
