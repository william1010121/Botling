import { useCallback, useState } from "react";
import type { BotView } from "../../contract";
import type { Client } from "../client";
import type { MainTab, NativeTab } from "../main-tabs";
import type { WorkspaceStore } from "../store";

type ChooseTab = (botId: string, next: MainTab | NativeTab | null) => void;

/**
 * The 4A worker wall (WorkerOverview.tsx) in the chat's place: opened from a big job's row or a bot's overview button in the left column.
 * It shows only while nothing else holds the main area (`covered`: a worker watched, a plugin tab, Storage, Resource dispatch); a tab pick
 * through `choose` closes it. A transient page with no tab of its own: opening it picks Chat underneath (which is remembered like any
 * pick), so closing it shows the chat.
 */
export function useWorkerOverview({ client, store, bot, covered, chooseTab, setWhiteboardOn, setError }: {
  client: Client; store: WorkspaceStore; bot: BotView | null; covered: boolean; chooseTab: ChooseTab;
  setWhiteboardOn: (on: boolean) => void; setError: (message: string | null) => void;
}) {
  const [current, setCurrent] = useState<{ botId: string; job: string | null } | null>(null);
  const on = !!bot && !covered && current?.botId === bot.id;
  const open = useCallback((botId: string, job: string | null) => {
    setError(null);
    setWhiteboardOn(false);
    setCurrent({ botId, job });
    store.watch(null);
    if (store.getView().chat?.botId !== botId) void store.select(botId);
    chooseTab(botId, null);
  }, [store, chooseTab, setWhiteboardOn, setError]);
  const close = useCallback(() => setCurrent(null), []);
  const choose = useCallback<ChooseTab>((botId, next) => { setCurrent(null); chooseTab(botId, next); }, [chooseTab]);
  const load = useCallback((botId: string, subagentId: string) => client.request({ type: "subagent.view", botId, subagentId }).then((result) => result.subagent), [client]);
  /** A rail pick of a bot: a workflow sub bot of the wall's project keeps the wall (its chat docks beside it); any other bot closes it. */
  const keepFor = useCallback((target: BotView | undefined, web: boolean) => {
    if (web || !target?.workflow || target.parent !== current?.botId) setCurrent(null);
  }, [current?.botId]);
  return { current, on, open, close, choose, load, keepFor };
}
