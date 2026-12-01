import { useCallback, useEffect, useMemo, type Dispatch, type SetStateAction } from "react";
import type { BotView, SubagentView } from "../../contract";
import { focusComposer } from "../rail-parts";
import { markViewed, type RailMarks } from "../rail-workers";
import type { WorkspaceStore, WorkspaceView } from "../store";
import { watchedWorker, workersMenuAfterMove, type AskWorker } from "../worker-panel";

export interface ShownWorkerInput {
  store: WorkspaceStore;
  bot: BotView | null;
  chat: WorkspaceView["chat"];
  watching: string | null;
  subagent: SubagentView | null;
  viewedWorkers: RailMarks["viewed"];
  setViewedWorkers: (viewed: RailMarks["viewed"]) => void;
  seeWorker: (workerId: string) => void;
  setWorkersMenu: (botId: string | null) => void;
  workersMenuPending: { current: string | null };
  setAskAbout: Dispatch<SetStateAction<{ botId: string; worker: AskWorker; ownerName: string } | null>>;
  selectBot: (botId: string) => void;
}

/**
 * A worker in the main area (the watched subagent is one of the shown bot's workers): "Ask <owner>" under it, and opening a failed one counts
 * as seen; opening a finished worker or its owner's chat counts the completion on screen as seen.
 */
export function useShownWorker({ store, bot, chat, watching, subagent, viewedWorkers, setViewedWorkers, seeWorker, setWorkersMenu, workersMenuPending, setAskAbout, selectBot }: ShownWorkerInput) {
  const shownWorker = useMemo(() => watchedWorker(bot, subagent), [bot, subagent]);
  useEffect(() => { if (shownWorker?.status === "failed") seeWorker(shownWorker.id); }, [shownWorker?.id, shownWorker?.status, seeWorker]);
  // Opening a finished worker or its owner's chat counts the completion on screen as seen.
  useEffect(() => {
    if (!bot || (watching && !shownWorker)) return;
    // The owner chat acknowledges reports. A worker explicitly restored to the rail stays there until opened.
    const rows = shownWorker ? [shownWorker] : bot.subagentRows.map((row) => row.unsettledAt === null ? row : { ...row, unsettledAt: null });
    const viewed = markViewed(viewedWorkers, bot.id, rows);
    if (viewed !== viewedWorkers) setViewedWorkers(viewed);
  }, [bot, shownWorker, watching, viewedWorkers]);
  useEffect(() => {
    setWorkersMenu(workersMenuAfterMove(workersMenuPending.current, chat?.botId));
    workersMenuPending.current = null;
  }, [chat?.botId, watching]);
  const askOwner = useCallback((ownerId: string, worker: AskWorker) => {
    const owner = store.getView().bots.find((candidate) => candidate.id === ownerId);
    if (!owner) return;
    setAskAbout({ botId: ownerId, worker, ownerName: owner.name });
    store.watch(null);
    if (store.getView().chat?.botId !== ownerId) selectBot(ownerId);
    setTimeout(focusComposer, 0);
  }, [store, selectBot]);
  return { shownWorker, askOwner };
}
