import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { BotView } from "../../contract";
import type { Client } from "../client";
import { WEB } from "../chat-frame/protocol";
import type { WorkspaceStore, WorkspaceView } from "../store";
import { useReadUnread } from "./use-page-sync";

const WORKFLOW_CHAT = "botling:workflow-chat";
type Selection = { store: WorkspaceStore; botId: string };

function coordinator(view: WorkspaceView, id: string): BotView | undefined {
  return view.bots.find(bot => bot.id === id && bot.parent && bot.workflow);
}

/** Card and sidebar entry point. The shell remains on the parent. */
export function openWorkflowChat(store: WorkspaceStore, botId: string, fail: (error: unknown) => void): boolean {
  const parent = !WEB && coordinator(store.getView(), botId)?.parent;
  if (!parent) return false;
  const open = () => {
    if (store.selected !== parent || store.getView().chat?.botId !== parent) return;
    window.dispatchEvent(new CustomEvent<Selection>(WORKFLOW_CHAT, { detail: { store, botId } }));
  };
  if (store.selected === parent && store.getView().chat?.botId === parent) {
    if (store.getView().subagent) store.watch(null);
    open();
  } else void store.select(parent).then(open, fail);
  return true;
}

export function useWorkflowChat(client: Client, store: WorkspaceStore, view: WorkspaceView, fail: (error: unknown) => void) {
  const [id, setId] = useState<string>();
  const pane = useMemo(() => store.chatPane(), [store, id]);
  const selected = useCallback(() => pane.getView().chat?.botId, [pane]);
  const childId = useSyncExternalStore(pane.subscribe, selected);
  const target = id ? coordinator(view, id) : undefined;
  const bot = target && target.parent === view.chat?.botId && !view.subagent ? target : undefined;
  useEffect(() => {
    const receive = (event: Event) => {
      const { store: origin, botId } = (event as CustomEvent<Selection>).detail;
      if (store === origin) setId(botId);
    };
    window.addEventListener(WORKFLOW_CHAT, receive);
    return () => window.removeEventListener(WORKFLOW_CHAT, receive);
  }, [store]);
  useEffect(() => {
    if (!bot) { setId(undefined); return; }
    const off = client.onEvent(pane.receive.bind(pane));
    let current = true;
    void pane.select(bot.id).catch(error => { if (current) { setId(undefined); fail(error); } });
    return () => { current = false; off(); };
  }, [bot?.id, client, pane, fail]);
  const shown = bot && childId === bot.id ? bot : null;
  useReadUnread(client, shown);
  return { bot: shown, store: pane, close: () => setId(undefined) };
}
