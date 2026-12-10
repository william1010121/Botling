import { useCallback, type Dispatch, type SetStateAction } from "react";
import type { BotView, ResultView, SubagentRowView } from "../../contract";
import type { Client } from "../client";
import { confirmClose } from "../discuss";
import { openReport } from "../report-opener";
import { rowTarget } from "../rail-parts";
import type { AgentMoveTo } from "../Rail";
import { openWorkflowChat } from "./use-workflow-chat";
import { newSubBotAsk } from "../sub-bot-nav";
import type { WorkspaceStore, WorkspaceView } from "../store";

export interface BotActionsInput {
  client: Client;
  store: WorkspaceStore;
  fail: (failure: unknown) => void;
  setError: (message: string | null) => void;
  chat: WorkspaceView["chat"];
  setClosingSubBot: (bot: BotView | null) => void;
  setSubBotsOpen: (open: boolean) => void;
  setMakingBot: (making: boolean) => void;
  setCreating: (creating: boolean) => void;
  setRemoving: (bot: BotView | null) => void;
}

/** What a click on a bot does: show its chat, add a project, close a sub bot, ask for a new one, make a bot, remove one, open a result. */
export function useBotActions({ client, store, fail, setError, chat, setClosingSubBot, setSubBotsOpen, setMakingBot, setCreating, setRemoving }: BotActionsInput) {
  /** A bot's chat again. */
  const selectBot = useCallback((botId: string, fullChat = false) => {
    setError(null);
    if (fullChat || !openWorkflowChat(store, botId, fail)) void store.select(botId).catch(fail);
  }, [store, fail, setError]);

  // "Add project": main's folder picker; the new (or existing) project's chat is shown.
  const addProject = useCallback(() => {
    setError(null);
    void client.request({ type: "projects.pick" }).then((result) => { if (result.botId) void store.select(result.botId); }, fail);
  }, [client, store, fail]);

  // "Close sub bot": its agents go back to their host; then its project bot's chat is shown again.
  const closeSubBot = useCallback((target: BotView, deleteFiles?: boolean) => {
    void confirmClose(target, deleteFiles, { client, store, fail, setError, closeDialog: () => setClosingSubBot(null) });
  }, [client, store, fail]);

  // "+ New sub bot…" (Navigation v5): only a project bot opens sub bots, so it is asked in its chat, as you would yourself.
  const newSubBot = useCallback(async (projectId: string, name: string, purpose: string) => {
    await client.request({ type: "chat.send", botId: projectId, text: newSubBotAsk(name, purpose) });
    setSubBotsOpen(false);
    if (store.getView().chat?.botId !== projectId) void store.select(projectId);
  }, [client, store]);

  // "New bot": made, set up (it writes its routines and says hello), and shown.
  const createBot = useCallback((made: { name: string; job: string } | null) => {
    if (!made) { setMakingBot(false); return; }
    setError(null);
    setCreating(true);
    void client.request({ type: "bots.create", name: made.name.slice(0, 400), job: made.job.slice(0, 4_000) })
      .then((result) => { setMakingBot(false); void store.select(result.botId); }, fail)
      .finally(() => setCreating(false));
  }, [client, store, fail]);
  const removeBot = useCallback((target: BotView) => {
    setRemoving(null);
    setError(null);
    void client.request({ type: "bots.remove", botId: target.id }).catch(fail);
  }, [client, fail]);

  // A result opens in the browser, the app's Markdown preview or with its own app; main checks it is one of this chat's links.
  const openResult = useCallback((result: ResultView) => {
    if (!chat) return;
    setError(null);
    // A Markdown result comes back as a report page (main never hands .md to the system's app).
    const botId = chat.botId;
    void client.request({ type: "result.open", botId, url: result.url })
      .then((opened) => { if (opened.previewURL) openReport(botId, opened.previewURL); }).catch(fail);
  }, [client, chat, fail]);
  return { selectBot, addProject, closeSubBot, newSubBot, createBot, removeBot, openResult };
}

export interface SubagentActionsInput {
  client: Client;
  store: WorkspaceStore;
  fail: (failure: unknown) => void;
  setError: (message: string | null) => void;
  setAgentMenu: (menu: { botId: string; row: SubagentRowView; x: number; y: number } | null) => void;
  picking: { botId: string; ids: string[] } | null;
  setPicking: Dispatch<SetStateAction<{ botId: string; ids: string[] } | null>>;
}

/** A subagent's row: open it, settle it, move it, message it, stop it, pick several of a bot's rows and group them under a new sub bot. */
export function useSubagentActions({ client, store, fail, setError, setAgentMenu, picking, setPicking }: SubagentActionsInput) {
  // A subagent's row (left column or Settled): its conversation in the chat's place (its bot's chat first).
  const openSubagent = useCallback((botId: string, row: Pick<SubagentRowView, "id" | "subBot">) => {
    setError(null);
    // A sub bot is a bot of its own: its chat opens, with the input box (a subagent's view is read-only).
    const target = rowTarget(row);
    if (target.kind === "bot") { void store.select(target.botId); return; }
    const show = () => client.request({ type: "subagent.view", botId, subagentId: row.id })
      .then((result) => { if (store.getView().chat?.botId === botId) store.watch(result.subagent); }, fail);
    if (store.getView().chat?.botId === botId) void show();
    else void store.select(botId).then(show);
  }, [client, store, fail]);
  const settleSubagent = useCallback((botId: string, row: SubagentRowView, settled: boolean) => {
    void client.request({ type: "subagent.settle", botId, subagentId: row.id, settled }).catch(fail);
  }, [client, fail]);
  // "Move to…": it keeps running where it is; its row and reports go to the other bot (the chats say so).
  const moveSubagent = useCallback((botId: string, row: SubagentRowView, to: AgentMoveTo) => {
    setAgentMenu(null);
    setError(null);
    void client.request({ type: "agent.move", botId, subagentId: row.id, to }).catch(fail);
  }, [client, fail]);
  const openAgentMenu = useCallback((botId: string, row: SubagentRowView, at: { x: number; y: number }) => setAgentMenu({ botId, row, ...at }), []);
  // Its owner's follow-up and stop: through its host, whatever engine runs it (the chat says what happened).
  const messageSubagent = useCallback((botId: string, row: SubagentRowView, text: string) => {
    setAgentMenu(null);
    setError(null);
    void client.request({ type: "agent.message", botId, subagentId: row.id, text: text.slice(0, 64_000) }).catch(fail);
  }, [client, fail]);
  const stopSubagent = useCallback((botId: string, row: SubagentRowView) => {
    setAgentMenu(null);
    setError(null);
    void client.request({ type: "agent.stop", botId, subagentId: row.id }).catch(fail);
  }, [client, fail]);
  const togglePick = useCallback((botId: string, row: SubagentRowView) => setPicking((current) => {
    if (!current || current.botId !== botId) return { botId, ids: [row.id] };
    return { botId, ids: current.ids.includes(row.id) ? current.ids.filter((id) => id !== row.id) : [...current.ids, row.id].slice(0, 20) };
  }), []);
  const groupSubagents = useCallback((botId: string, name: string) => {
    const ids = picking?.botId === botId ? picking.ids : [];
    if (!ids.length) return;
    setPicking(null);
    setError(null);
    void client.request({ type: "agent.group", botId, subagentIds: ids, name: name.slice(0, 400) })
      .then((result) => { void store.select(result.ownerBotId); }, fail);
  }, [client, store, fail, picking]);
  return { openSubagent, settleSubagent, moveSubagent, openAgentMenu, messageSubagent, stopSubagent, togglePick, groupSubagents };
}
