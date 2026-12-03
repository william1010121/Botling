import { titleBarMode } from "./title-bar";
import { useComposerBar, useComposerBarView } from "./ComposerBar";
// The app page: React chrome around the reused chat page, drawn inside shell/ShellFrame (the chat column is botling.chat's contribution to `app/main`).
// The left column lists the bots (as the Swift app's sidebar); the chat area hosts Web/src's chat page in a same-origin
// frame (chat-frame/), fed with the state ChatPayload.swift would build (payload.ts). The frame posts what the user does
// (send, a pick on an approval, Stop); this page turns that into contract commands. Only this page has the bridge to main.
// Its state lives in the hooks of app/ (use-*.ts), called here in the order the code stood; what it draws is cut into the regions of app/
// (MainRegion, SideRegion, BottomRegion, LegacyShell, AppDialogs), each given what it reads as props.
import { ShellFrame } from "./shell/ShellFrame";
import { RailSlot } from "./SidebarRail";
import { RAIL_SLOT } from "./sidebar-names";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { commandBindings } from "../contract/shortcuts";
import { setShortcutLabels } from "./shortcut-labels";
import { isMaintainer } from "../contract";
import { Client } from "./client";
import { WorkspaceStore } from "./store";
import { keybindingsOf } from "./plugin-commands";
import { useBrowserSlotsVersion } from "./browser-slot";
import { useChatSlotsVersion } from "./chat-slot";
import { readViewedWorkers } from "./rail-workers";
import { useAppKeys, useBottomControls, useBuiltinRunner } from "./app-hooks";
import { failureText, useWhiteboardChoice, type WebChrome } from "./app-shared";
export type { WebChrome } from "./app-shared";
import { useRailState } from "./app/use-rail-state";
import { useRailDialogs, useSettingsSheet } from "./app/use-page-dialogs";
import { useRightPanel } from "./app/use-right-panel";
import { useWorkersState } from "./app/use-workers-state";
import { useRailActions } from "./app/use-rail-actions";
import { useHeaderNav, useSubBotState } from "./app/use-sub-bot-nav";
import { useShownView } from "./app/use-shown-view";
import { useCameBack } from "./app/use-came-back";
import { useBotActions, useSubagentActions } from "./app/use-bot-actions";
import { useShownWorker } from "./app/use-shown-worker";
import { useBotSettingsPanel } from "./app/use-bot-settings-panel";
import { useOpenTabRequest, useReadUnread, useShownReport } from "./app/use-page-sync";
import { useBrowserPane, useToggleBrowser } from "./app/use-browser-pane";
import { useNoteDock } from "./app/use-note-dock";
import { AppDialogs } from "./app/AppDialogs";
import { Alerts } from "./app/Alerts";
import { BotCardTrigger } from "./app/BotCardTrigger";
import { BottomRegion } from "./app/BottomRegion";
import { ChatHeader } from "./app/ChatHeader";
import { ChatTopBar } from "./app/ChatTopBar";
import { LegacyShell } from "./app/LegacyShell";
import { DispatchTab } from "./DispatchTab";
import { MainRegion } from "./app/MainRegion";
import { StoragePage, WorkerBar } from "./app/parts";
import { WorkerOverview } from "./WorkerOverview";
import { useWorkerOverview } from "./app/use-worker-overview";
import { SideRegion } from "./app/SideRegion";
import { SwitchBar } from "./app/SwitchBar";
import { runPluginCommand } from "./rail-parts";
export { BotRow, focusComposer, railMatches, RailStrip, rowTarget, runPluginCommand, SubBotTitle } from "./rail-parts";
import { useMinuteClock } from "./Rail";
import { useApprovalSheet } from "./ApprovalSheet";

export function App({ client, store, web }: { client: Client; store: WorkspaceStore; web?: WebChrome }) {
  const view = useSyncExternalStore(store.subscribe, store.getView);
  const chatSlots = useChatSlotsVersion(); // the main tabs come from the kernel's `main/tab` slot (chat-slot.ts `chatMainTabs`): draw again when it changes
  useBrowserSlotsVersion(); // the pane's toolbar buttons come from the kernel's `browser/tab` slot (browser-slot.ts): draw again when it changes
  const { layout, readLayout, changeLayout, railCollapsed, toggleRail } = useRailState(client, view, web);
  const [error, setError] = useState<string | null>(null);
  const [bottomControls, setBottomControls] = useBottomControls();
  const settings = useSettingsSheet();
  const { openSettings } = settings;
  const dialogs = useRailDialogs();
  const now = useMinuteClock();
  /** The main bot's main view: its chat, or the whiteboard plugin's tab (kept for the next start). */
  const [whiteboardOn, setWhiteboardOn] = useWhiteboardChoice();
  const { collapsed, toggleRight, rightPinned, botCard, setBotCard, pinPanel, toggleRightKey } = useRightPanel(client, store, view, web);
  const { workersMenu, setWorkersMenu, workersMenuPending, seenFailed, seeWorker, askAbout, setAskAbout, toggleWorkers } = useWorkersState(store);
  const toggleBrowser = useToggleBrowser(store, web);
  const { query, setQuery, search, startSearch, pinned, togglePin, idle, setIdle } = useRailActions(store, view, layout, readLayout, changeLayout, toggleRail);
  // Finished workers you opened (the left column's worker lists, rail-workers.ts).
  const [viewedWorkers, setViewedWorkers] = useState(readViewedWorkers);
  const { subBotsOpen, setSubBotsOpen, lastRooms, toggleSubBots, stepRoom, pinnedSubBots, setPinnedSubBots, openPinned, subBotRoutines, setSubBotRoutines } = useSubBotState(client, store,
    view, setError);
  // The app's keys (Settings > Shortcuts): ⌘, Settings, ⌃⌘I the right panel, ⌃⌘S the left column, ⇧⌘K its search, by default.
  const shortcutBindings = useMemo(() => setShortcutLabels(view.settings?.shortcuts), [view.settings?.shortcuts]);
  // Plugin commands' keys (plugin-platform.md §3.3), after the app's: the same table the chat page relays.
  const pluginKeys = useMemo(() => commandBindings(keybindingsOf(view.plugins), view.settings?.shortcuts), [view.plugins, view.settings?.shortcuts]);
  const runCommand = useCallback((id: string, args: string[] = [], caller?: { from: "frame"; name: string }) => {
    runPluginCommand(client, store.getView().plugins, id, args, (failure) => setError(failureText(failure)), caller);
  }, [client, store]);
  const forwardKey = useAppKeys({ openSettings, toggleRight: toggleRightKey, toggleWorkers, toggleBrowser, toggleRail, startSearch, toggleSubBots, stepRoom, openPinned, shortcutBindings,
    pluginKeys, runCommand });
  const { chat, results, watching, bot, takeover, takeoverView, boardTab, tabPicks, dispatch, tab, storageOn, tabs, tabLayout } = useShownView(client, store, view, web, chatSlots,
    whiteboardOn, setError);
  const nav = useHeaderNav(client, view, bot, web, now, subBotsOpen, subBotRoutines, setSubBotRoutines);
  const { cameBack, cameFrom } = useCameBack(view, bot, chat, lastRooms, setSubBotsOpen);

  const fail = useCallback((failure: unknown) => setError(failureText(failure)), []);
  // A card's command waiting for your OK (from the chat page or a plugin's right panel): this page's own sheet asks.
  const approval = useApprovalSheet(client, view.settings?.effectiveLanguage ?? null, fail);
  const { selectBot: selectBotBase, addProject, closeSubBot, newSubBot, createBot, removeBot, openResult } = useBotActions({ client, store, fail, setError, chat, setSubBotsOpen, ...dialogs });
  const selectBot = useCallback((id: string, fullChat = false) => {
    dispatch.close();
    selectBotBase(id, fullChat);
  }, [dispatch.close, selectBotBase]);
  const { openSubagent, settleSubagent, moveSubagent, openAgentMenu, messageSubagent, stopSubagent } = useSubagentActions({ client, store, fail, setError, ...dialogs });
  const { shownWorker, askOwner } = useShownWorker({ store, bot: dispatch.current ? null : bot, chat, watching, subagent: view.subagent, viewedWorkers, setViewedWorkers,
    seeWorker, setWorkersMenu, workersMenuPending,
    setAskAbout, selectBot });

  // The 4A worker wall in the chat's place (use-worker-overview.ts); a tab pick closes it.
  const overview = useWorkerOverview({ client, store, bot, covered: !!watching || !!tab || storageOn || !!dispatch.current,
    chooseTab: tabPicks.choose, setWhiteboardOn, setError });
  /** Shows a plugin tab for a bot, the Storage tab (`STORAGE_TAB`), or none (Chat), at once, and keeps it for next time. */
  const chooseTab = overview.choose;
  // Botling's own commands a plugin frame may run: a bot's chat (its Chat tab), one of a bot's results.
  const runBuiltin = useBuiltinRunner({ client, store, fail, setError, chooseTab, setWhiteboardOn, selectBot, dockNow: () => quoteNow.current });
  useOpenTabRequest(store, web, view, runBuiltin);
  // A plugin's view at the right end of the row above the input box (`composerBar`), drawn in the chat page.
  useComposerBar({ client, view: useComposerBarView(view.plugins, bot && !web ? bot : null), botId: bot?.id ?? null, onBuiltin: runBuiltin, components: view.components, bots: view.bots,
    ask: approval.ask });
  const { botSettings, setBotSettings, openingBotSettings, openBotSettings } = useBotSettingsPanel(store, bot, rightPinned, collapsed, toggleRight, setBotCard);
  useShownReport(client, web, view, dispatch.current ? null : bot, watching, tab, storageOn, fail);
  const pane = useBrowserPane(web, bot, chat, collapsed, toggleRight);
  const { rightFolded, toggleRightHere } = pane;
  const { noteKey, noteOpen, noteDocked, openNoteChat, noteArea, quoteNow } = useNoteDock(web, bot, view.bots, tab, watching, pane.browserFull, pane.floatMemory);
  useReadUnread(client, dispatch.current ? null : bot);

  const lang = view.settings?.effectiveLanguage ?? null;
  const titleMode = titleBarMode(view.settings?.titleBar);
  // What the bot's panel reads from the page: the right column and the bot card hold the same contents (app/panel-props.tsx).
  const panel = bot ? { client, view, bot, results, watching, botSettings, setBotSettings, fail, runBuiltin, selectBot, openResult, openSubagent, settleSubagent, openAgentMenu,
    openBotSettings, openSettings } : null;

  // The regions of the page that are slots of the shell (shell/regions.tsx): drawn where the page places its `<RegionSlot>`.
  const bottomRegion = web ? null : <BottomRegion client={client} view={view} botId={bot?.id} toggleHost={bottomControls} pluginKeys={pluginKeys} onBuiltin={runBuiltin} onKey={forwardKey}
    ask={approval.ask} />;
  const sideRegion = panel && <SideRegion {...panel} takeover={takeover} takeoverView={takeoverView} rightPinned={rightPinned} rightFolded={rightFolded} pinPanel={pinPanel}
    toggleRightHere={toggleRightHere} ask={approval.ask} />;

  // The parts of the chat column that the shell's fallback screen keeps when `botling.chat` is away (shell/Fallback.tsx, M7-07c): drawn in the column below, and
  // handed to the fallback as `regions.away.parts`, so the tab switch (Storage stays reachable), the alert lines, the worker bar and the error bar go on without the plugin.
  const bottomControlsSlot = !web ? <span className="bottom-controls" ref={setBottomControls} /> : null;
  const switchBar = bot && chat && !watching ? (
    <SwitchBar client={client} fail={fail} bot={bot} view={view} web={web} seenFailed={seenFailed} workersMenu={workersMenu} setWorkersMenu={setWorkersMenu} openSubagent={openSubagent}
      nav={nav} subBotsOpen={subBotsOpen} setSubBotsOpen={setSubBotsOpen} selectBot={id => {
        const ref = view.bots.find(candidate => candidate.id === id)?.tab;
        if (ref) runBuiltin(ref.source.plugin, { id: "botling.openTab", botId: ref.owner, plugin: ref.source.plugin, view: ref.source.view });
        else selectBot(id);
      }} cameFrom={cameFrom} cameFlash={!!cameFrom && !!cameBack?.flash}
      pinnedSubBots={pinnedSubBots} setPinnedSubBots={setPinnedSubBots} newSubBot={newSubBot} setClosingSubBot={dialogs.setClosingSubBot}
      tab={tab} boardTab={boardTab} dispatchOn={!!dispatch.current} overviewOn={overview.on} storageOn={storageOn} tabs={tabs} tabLayout={tabLayout}
      setWhiteboardOn={setWhiteboardOn} chooseTab={chooseTab} />
  ) : null;
  const alerts = <Alerts client={client} view={view} bot={bot} chat={chat} fail={fail} />;
  const workerBar = bot && shownWorker && view.subagent ? <WorkerBar key={shownWorker.id} client={client} bot={bot} worker={shownWorker} subagent={view.subagent} onAsk={askOwner}
    fail={fail} /> : null;
  const nativePage = dispatch.current
    ? <DispatchTab view={view} client={client} root={dispatch.current.root} memory={dispatch.current.memory} open={dispatch.open} close={dispatch.close} />
    : overview.on && bot ? <WorkerOverview key={`${bot.id}/${overview.current?.job ?? ""}`} bot={bot} bots={view.bots} job={overview.current?.job ?? null} now={now} lang={lang}
      load={overview.load} onOpen={openSubagent} onClose={overview.close} />
    : storageOn && bot ? <StoragePage client={client} bot={bot} lang={view.settings?.effectiveLanguage} onError={fail} /> : null;
  const errorBar = error && error !== bot?.problem ? <div className="banner bottom" role="alert">{error}</div> : null;
  const botCardButton = (bare: boolean) => panel ? (
    <BotCardTrigger {...panel} bare={bare} lang={lang} open={botCard} onPin={web ? undefined : () => pinPanel(true)}
      onOpenChange={(open) => { setBotCard(open); if (!open && !rightPinned) setBotSettings(false); }} />
  ) : null;
  const header = (
    <ChatHeader client={client} view={view} web={web} bot={bot} chat={chat} lang={lang} titleMode={titleMode} now={now} seenFailed={seenFailed} botCardButton={botCardButton}
      bottomControlsSlot={bottomControlsSlot} paneOpen={pane.paneOpen} toggleBrowser={toggleBrowser} selectBot={selectBot} runBuiltin={runBuiltin} ask={approval.ask} />
  );
  const mainRegion = (
    <MainRegion client={client} store={store} view={view} bot={bot} tab={tab} storageOn={!!nativePage} paneOpen={pane.paneOpen}
      topBar={<ChatTopBar mode={titleMode} bot={bot} view={view} now={now} seenFailed={seenFailed} lang={lang} workersMenu={workersMenu} setWorkersMenu={setWorkersMenu} header={header}
        switchBar={switchBar} />}
      alerts={alerts} storagePage={nativePage} workerBar={workerBar} errorBar={errorBar}
      noteKey={noteKey} noteOpen={noteOpen} noteDocked={noteDocked} openNoteChat={openNoteChat} noteArea={noteArea} stripLine={pane.stripLine} floatMemory={pane.floatMemory}
      runBuiltin={runBuiltin} ask={approval.ask} fail={fail} setError={setError} askAbout={askAbout} setAskAbout={setAskAbout} />
  );
  const rail = (
    <RailSlot value={{
      client, view, web, now, collapsed: railCollapsed, pinned, idle, bot, watching,
      chatBotId: store.selected ?? null, switchTrace: store.railTrace,
      query, setQuery, search, makingBot: dialogs.makingBot, setMakingBot: dialogs.setMakingBot, creating: dialogs.creating, viewedWorkers, settingsOpen: settings.settingsOpen,
      onOpenSettings: openSettings, onCreateBot: createBot, onDispatch: web ? undefined : dispatch.open,
      onSelectBot: (botId) => { overview.keepFor(view.bots.find((candidate) => candidate.id === botId), !!web); selectBot(botId); },
      onAddProject: addProject, onToggleRail: toggleRail, onTogglePin: togglePin, onSetIdle: setIdle,
      onMenu: (candidate, x, y) => dialogs.setMenu({ bot: candidate, x, y }), onOpenSubagent: (id, row) => { dispatch.close(); openSubagent(id, row); },
      onOpenOverview: overview.open, onSettleSubagent: settleSubagent,
      onAsked: () => { const maintainer = store.getView().bots.find(isMaintainer); if (maintainer) { dispatch.close(); void store.select(maintainer.id); } },
      onShowMain: () => { const main = view.bots.find((one) => one.role === "main"); if (main) { dispatch.close(); void store.select(main.id); } },
    }} />
  );
  // The Settings sheet's "Open" on a bot: its own settings panel (the bot on screen: here; another: after its chat is shown).
  const openBot = (botId: string) => {
    if (botId === bot?.id) openBotSettings();
    else { openingBotSettings.current = botId; if (rightPinned && collapsed) toggleRight(); selectBot(botId); }
  };

  return <ShellFrame plugins={view.plugins} client={client} regions={{ main: mainRegion, side: sideRegion, bottom: bottomRegion, away: { source: { client, store },
    parts: { lead: web?.headerLead, header: <>{botCardButton(false)}{bottomControlsSlot}</>, bar: switchBar, alerts, page: nativePage, worker: workerBar, error: errorBar } } }}
    inline={[RAIL_SLOT]} legacy={(
    <LegacyShell client={client} store={store} view={view} web={web} bot={bot} rail={rail} railCollapsed={railCollapsed} rightFolded={rightFolded} takeover={takeover} pane={pane}
      runBuiltin={runBuiltin} ask={approval.ask} fail={fail}>
      <AppDialogs client={client} view={view} bot={bot} dialogs={dialogs} settings={settings} subagent={{ moveSubagent, messageSubagent, stopSubagent }} pinned={pinned} togglePin={togglePin}
        runCommand={runCommand} closeSubBot={closeSubBot} removeBot={removeBot} fail={fail} setError={setError} approvalSheet={approval.sheet} onOpenBot={openBot} />
    </LegacyShell>
  )} />;
}

export { railOrder } from "./rail-idle";
