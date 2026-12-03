import { useCallback, useRef, type ComponentProps, type ReactNode } from "react";
import type { BotView } from "../../contract";
import { ChatFrame } from "../chat-frame/ChatFrame";
import type { Client } from "../client";
import type { useApprovalSheet } from "../ApprovalSheet";
import { FloatingChat, type useFloatMemory } from "../FloatingChat";
import { useSecondChat } from "./use-second-chat";
import { tabChild, tabKey, type MainTab } from "../main-tabs";
import { ColumnDivider } from "../ColumnDivider";
import { ChatBody } from "../NoteDock";
import { MainTabFrame, type BuiltinRunner } from "../Plugins";
import { RegionSlot } from "../shell/regions";
import { openWorkflowChat, useWorkflowChat } from "./use-workflow-chat";
import type { WorkspaceStore, WorkspaceView } from "../store";

export interface MainRegionProps {
  client: Client;
  store: WorkspaceStore;
  view: WorkspaceView;
  bot: BotView | null;
  tab: MainTab | null;
  storageOn: boolean;
  /** The title bar (header, switch bar), the alert lines, the Storage page, the worker bar and the error bar: each drawn by the page, as the fallback screen draws them too. */
  topBar: ReactNode;
  alerts: ReactNode;
  storagePage: ReactNode;
  workerBar: ReactNode;
  errorBar: ReactNode;
  paneOpen: boolean;
  noteKey: string | null;
  noteOpen: boolean;
  noteDocked: boolean;
  openNoteChat: (open: boolean) => void;
  noteArea: ComponentProps<typeof FloatingChat>["area"];
  stripLine: ComponentProps<typeof FloatingChat>["line"];
  floatMemory: ReturnType<typeof useFloatMemory>;
  runBuiltin: BuiltinRunner;
  ask: ReturnType<typeof useApprovalSheet>["ask"];
  fail: (failure: unknown) => void;
  setError: (message: string | null) => void;
  askAbout: ComponentProps<typeof ChatFrame>["askAbout"];
  setAskAbout: (about: null) => void;
}

/** The chat column (header, Chat / tab / Storage switch, the tab or Storage page, the chat frame): `botling.chat`'s contribution to `app/main`. */
export function MainRegion({ client, store, view, bot, tab, storageOn, topBar, alerts, storagePage, workerBar, errorBar, paneOpen,
  noteKey, noteOpen, noteDocked: parentNoteDocked, openNoteChat, noteArea, stripLine,
  floatMemory, runBuiltin, ask, fail, setError, askAbout, setAskAbout }: MainRegionProps) {
  const column = useRef<HTMLDivElement>(null);
  const workflowArea = useCallback(() => column.current, []);
  const workflow = useWorkflowChat(client, store, view, fail);
  const child = noteKey ? tabChild(view.bots, bot?.id, tab) : undefined;
  const tabChat = useSecondChat(client, store, noteOpen && !workflow.bot ? child : null, fail);
  const active = workflow.bot ? workflow : tabChat;
  // A docked workflow chat gets its own divider (workflowChat); the Note's divider is only for the Note's chats.
  const workflowDocked = !!workflow.bot && floatMemory.workflow.docked;
  const noteDocked = workflow.bot ? false : child ? noteOpen && floatMemory.tab.docked : parentNoteDocked;
  const onOpenChat = (botId: string, messageId?: string) => {
    if (!messageId && openWorkflowChat(store, botId, fail)) return;
    runBuiltin("page", { id: "botling.openChat", botId, ...(messageId ? { messageId } : {}) });
  };
  return (
    <section className="chat-pane">
      <div ref={column} className={`chat-column${tab || storageOn ? " main-tab-on" : ""}`}>
      {topBar}
      {alerts}
      <ChatBody docked={noteDocked} workflowDocked={workflowDocked}>
      {tab && bot ? <MainTabFrame key={`${bot.id}/${tabKey(tab)}`} client={client} plugin={tab.plugin} view={tab.id} title={tab.title} botId={bot.id} onBuiltin={runBuiltin}
        components={view.components} bots={view.bots} ask={ask} quoteBotId={child?.id}
        overlay={noteKey && !workflow.bot ? <FloatingChat place={child ? "tab" : "note"} bot={child ?? bot} look={view.settings?.botLook ?? "original"}
          open={noteOpen && (!child || !!tabChat.bot)} onOpen={openNoteChat} line={child ? "" : stripLine} area={noteArea} /> : null} />
        : storagePage}
      {/* Under a plugin's tab the chat page stays loaded (hidden), so going back to Chat is instant. */}
      <>
      {active.bot && <ChatFrame passive client={client} store={store} onError={fail}
        onSent={() => setError(null)} onAsk={ask} onOpenChat={onOpenChat} />}
      {workflowDocked && <ColumnDivider column="workflowChat" />}
      <ChatFrame client={client} store={active.bot ? active.store : store} onError={fail} onSent={() => setError(null)} onAsk={ask}
        onOpenChat={onOpenChat}
        bubbleBot={!active.bot && bot && !paneOpen && (!(tab || storageOn) || noteDocked || !floatMemory.preview.docked) ? bot : null}
        look={view.settings?.botLook ?? "original"} stripLine={stripLine}
        askAbout={active.bot ? null : askAbout} onAskDone={() => setAskAbout(null)} />
      {workflow.bot && <FloatingChat place="workflow" bot={workflow.bot} look={view.settings?.botLook ?? "original"}
        open onOpen={workflow.close} line="" area={workflowArea} />}
      </>
      </ChatBody>
      {workerBar}
      {/* The bottom panels: drawn from `app/bottom` (shell/regions.tsx), where the page hands them in (`regions.bottom`). */}
      <RegionSlot region="bottom" />
      </div>
      {errorBar}
    </section>
  );
}
