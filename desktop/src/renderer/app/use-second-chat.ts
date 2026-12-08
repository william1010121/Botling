import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { BotView } from "../../contract";
import type { Client } from "../client";
import type { WorkspaceStore } from "../store";
import { useReadUnread } from "./use-page-sync";

export function useSecondChat(client: Client, store: WorkspaceStore, bot: BotView | null | undefined, fail: (error: unknown) => void) {
  const pane = useMemo(() => store.chatPane(), [store, bot?.id]);
  const selected = useCallback(() => pane.getView().chat?.botId, [pane]);
  const childId = useSyncExternalStore(pane.subscribe, selected);
  const botId = bot?.id;
  useEffect(() => {
    if (!botId) return;
    const off = client.onEvent(pane.receive.bind(pane));
    let current = true;
    void pane.select(botId).catch(error => { if (current) fail(error); });
    return () => { current = false; off(); };
  }, [botId, client, pane, fail]);
  const shown = bot && childId === bot.id ? bot : null;
  useReadUnread(client, shown);
  return { bot: shown, store: pane };
}
