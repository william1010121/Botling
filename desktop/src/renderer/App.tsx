import { BottomPanels } from "./BottomPanels";
import { ChatHeaderViews } from "./ChatHeaderViews";
import { BotCardButton } from "./BotCard";
import { chromeWords } from "./chrome-text";
import { AttentionChips, BarIcon, EngineDots, TitleStrip, TopBar } from "./TopBar";
import { titleBarMode } from "./title-bar";
import { useComposerBar, useComposerBarView } from "./ComposerBar";
// The app page: React chrome around the reused chat page, drawn inside shell/ShellFrame (the chat column is botling.chat's contribution to `app/main`).
// The left column lists the bots (as the Swift app's sidebar); the chat area hosts Web/src's chat page in a same-origin
// frame (chat-frame/), fed with the state ChatPayload.swift would build (payload.ts). The frame posts what the user does
// (send, a pick on an approval, Stop); this page turns that into contract commands. Only this page has the bridge to main.
// Its state lives in the hooks of app/ (use-*.ts), called here in the order the code stood.
import { ShellFrame } from "./shell/ShellFrame";
import { RailSlot } from "./SidebarRail";
import { RAIL_SLOT } from "./sidebar-names";
import { RegionSlot } from "./shell/regions";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { status, statusText } from "../contract/bot-status";
import { commandBindings, formatCombo } from "../contract/shortcuts";
import { say, setShortcutLabels, shellPlatform, shortcutLabel } from "./shortcut-labels";
import { isMaintainer } from "../contract";
import { Client } from "./client";
import { WorkspaceStore } from "./store";
import { browserTabActions, browserTabAddress, keybindingsOf, menuItems } from "./plugin-commands";
import { browserPlugins, useBrowserSlotsVersion } from "./browser-slot";
import { useChatSlotsVersion } from "./chat-slot";
import { MainTabFrame, PanelFrame, SlotFrame } from "./Plugins";
import { TakeoverPage } from "./TakeoverPage";
import { alwaysShown, rightPanelSectionsFor, STORAGE_TAB, tabKey, type MainTab } from "./main-tabs";
import { MoreTabs } from "./TabMore";
import { StorageTab } from "./StorageTab";
import { BotSettings, SettingsSheet } from "./Settings";
import { TaskDetails } from "./TaskDetails";
import { readViewedWorkers } from "./rail-workers";
import { SubBotNav } from "./SubBotNav";
import { movePinned, togglePinned } from "./sub-bot-nav";
import { useAppKeys, useBottomControls, useBuiltinRunner } from "./app-hooks";
import { failureText, PINNED_KEYS, useWhiteboardChoice, type WebChrome } from "./app-shared";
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
import { ChatFrame } from "./chat-frame/ChatFrame";
import { focusComposer, runPluginCommand, SubBotTitle } from "./rail-parts";
export { BotRow, focusComposer, railMatches, RailStrip, rowTarget, runPluginCommand, SubBotTitle } from "./rail-parts";
import { closeDialogProps } from "./discuss";
import { AgentMenu, BotMenu, CloseSubBotDialog, RemoveDialog, SubBotMenu, useMinuteClock, type AgentTargets } from "./Rail";
import { Icon, isIconName } from "./icons";
import { useApprovalSheet } from "./ApprovalSheet";
import { WorkerAskBar, WorkersBadge, WorkersMenu } from "./Workers";
import { filesChanged } from "./worker-panel";
import { BrowserPane } from "./BrowserPane";
import { ColumnDivider } from "./ColumnDivider";
import { FloatingChat } from "./FloatingChat";
import { ChatBody } from "./NoteDock";

export function App({ client, store, web }: { client: Client; store: WorkspaceStore; web?: WebChrome }) {
  const view = useSyncExternalStore(store.subscribe, store.getView);
  const chatSlots = useChatSlotsVersion(); // the main tabs come from the kernel's `main/tab` slot (chat-slot.ts `chatMainTabs`): draw again when it changes
  useBrowserSlotsVersion(); // the pane's toolbar buttons come from the kernel's `browser/tab` slot (browser-slot.ts): draw again when it changes
  const { layout, readLayout, changeLayout, railCollapsed, toggleRail } = useRailState(client, view, web);
  const [error, setError] = useState<string | null>(null);
  const [bottomControls, setBottomControls] = useBottomControls();
  const { settingsOpen, setSettingsOpen, settingsSection, openSettings } = useSettingsSheet();
  const { makingBot, setMakingBot, creating, setCreating, menu, setMenu, agentMenu, setAgentMenu, removing, setRemoving, subBotMenu, setSubBotMenu, closingSubBot, setClosingSubBot, picking, setPicking } = useRailDialogs();
  const now = useMinuteClock();
  /** The main bot's main view: its chat, or the whiteboard plugin's tab (kept for the next start). */
  const [whiteboardOn, setWhiteboardOn] = useWhiteboardChoice();
  const { collapsed, toggleRight, rightPinned, botCard, setBotCard, pinPanel, toggleRightKey } = useRightPanel(client, store, view, web);
  const { workersMenu, setWorkersMenu, workersMenuPending, seenFailed, seeWorker, askAbout, setAskAbout, toggleWorkers } = useWorkersState(store);
  const toggleBrowser = useToggleBrowser(store, web);
  const { query, setQuery, search, startSearch, pinned, togglePin, idle, setIdle } = useRailActions(store, view, layout, readLayout, changeLayout, toggleRail);
  // Finished workers you opened (the left column's worker lists, rail-workers.ts).
  const [viewedWorkers, setViewedWorkers] = useState(readViewedWorkers);
  const { subBotsOpen, setSubBotsOpen, lastRooms, toggleSubBots, stepRoom, pinnedSubBots, setPinnedSubBots, openPinned, subBotRoutines, setSubBotRoutines } = useSubBotState(client, store, view, setError);
  // The app's keys (Settings > Shortcuts): ⌘, Settings, ⌃⌘I the right panel, ⌃⌘S the left column, ⌘K its search, by default.
  const shortcutBindings = useMemo(() => setShortcutLabels(view.settings?.shortcuts), [view.settings?.shortcuts]);
  // Plugin commands' keys (plugin-platform.md §3.3), after the app's: the same table the chat page relays.
  const pluginKeys = useMemo(() => commandBindings(keybindingsOf(view.plugins), view.settings?.shortcuts), [view.plugins, view.settings?.shortcuts]);
  const runCommand = useCallback((id: string, args: string[] = [], caller?: { from: "frame"; name: string }) => {
    runPluginCommand(client, store.getView().plugins, id, args, (failure) => setError(failureText(failure)), caller);
  }, [client, store]);
  const forwardKey = useAppKeys({ openSettings, toggleRight: toggleRightKey, toggleWorkers, toggleBrowser, toggleRail, startSearch, toggleSubBots, stepRoom, openPinned, shortcutBindings, pluginKeys, runCommand });
  const { chat, results, watching, bot, takeover, takeoverView, boardTab, tabPicks, tab, storageOn, pinnedKeys, headerTabs, menuTabs } = useShownView(client, store, view, web, chatSlots, whiteboardOn, setError);
  const nav = useHeaderNav(client, view, bot, web, now, subBotsOpen, subBotRoutines, setSubBotRoutines);
  const { cameBack, cameFrom } = useCameBack(view, bot, chat, lastRooms, setSubBotsOpen);

  const fail = useCallback((failure: unknown) => setError(failureText(failure)), []);
  // A card's command waiting for your OK (from the chat page or a plugin's right panel): this page's own sheet asks.
  const approval = useApprovalSheet(client, view.settings?.effectiveLanguage ?? null, fail);
  const { selectBot, addProject, closeSubBot, newSubBot, createBot, removeBot, openResult } = useBotActions({ client, store, fail, setError, chat, setClosingSubBot, setSubBotsOpen, setMakingBot, setCreating, setRemoving });
  const { openSubagent, settleSubagent, moveSubagent, openAgentMenu, messageSubagent, stopSubagent } = useSubagentActions({ client, store, fail, setError, setAgentMenu, picking, setPicking });
  const { shownWorker, askOwner } = useShownWorker({ store, bot, chat, watching, subagent: view.subagent, viewedWorkers, setViewedWorkers, seeWorker, setWorkersMenu, workersMenuPending, setAskAbout, selectBot });

  /** Shows a plugin tab for a bot, the Storage tab (`STORAGE_TAB`), or none (Chat), at once, and keeps it for next time. */
  const chooseTab = tabPicks.choose;
  /** Pins a plugin tab for a bot (it then always shows in that bot's header) or unpins it. */
  const pinTab = useCallback((botId: string, next: MainTab, pinned: boolean) => {
    void client.request({ type: "settings.set", change: { key: "pinTab", value: { botId, tab: tabKey(next), pinned } } }).catch(fail);
  }, [client, fail]);
  // Botling's own commands a plugin frame may run: a bot's chat (its Chat tab), one of a bot's results.
  const runBuiltin = useBuiltinRunner({ client, store, fail, setError, chooseTab, setWhiteboardOn, selectBot, dockNow: () => quoteNow.current });
  useOpenTabRequest(store, web, view, runBuiltin);
  // A plugin's view at the right end of the row above the input box (`composerBar`), drawn in the chat page.
  useComposerBar({ client, view: useComposerBarView(view.plugins, bot && !web ? bot : null), botId: bot?.id ?? null, onBuiltin: runBuiltin, components: view.components, bots: view.bots, ask: approval.ask });
  const { botSettings, setBotSettings, openingBotSettings, openBotSettings } = useBotSettingsPanel(store, bot, rightPinned, collapsed, toggleRight, setBotCard);
  useShownReport(client, web, view, bot, watching, tab, storageOn);
  const { browserState, paneOpen, browserFull, miniChat, setMiniChat, floatMemory, browserDocked, browserFloat, stripLine, rightFolded, toggleRightHere } = useBrowserPane(web, bot, chat, collapsed, toggleRight);
  const { noteKey, noteOpen, noteDocked, openNoteChat, noteArea, quoteNow } = useNoteDock(web, bot, tab, watching, browserFull, floatMemory);
  useReadUnread(client, bot);

  // The regions of the page that are slots of the shell (shell/regions.tsx): drawn where the page places its `<RegionSlot>`.
  const bottomRegion = web ? null : (
    <BottomPanels client={client} panels={view.plugins?.bottomPanels ?? []} toggleHost={bottomControls} onHide={focusComposer} botId={bot?.id} botIds={view.bots.map(b => b.id)}
      shortcutFor={(command) => (command && pluginKeys[command] ? formatCombo(pluginKeys[command]!, shellPlatform()) : "")} onBuiltin={runBuiltin} onKey={forwardKey} components={view.components} bots={view.bots} ask={approval.ask} />
  );
  const sideRegion = (
    <>
    {bot && takeover && takeoverView && (
      <TakeoverPage key={`${takeover.plugin}/${takeover.view}/${bot.id}`} client={client} plugin={takeover.plugin} view={takeover.view} title={takeoverView.title} wide={takeover.wide} botId={bot.id}
        plugins={view.plugins} onError={fail} onAsk={approval.ask} />
    )}
    {bot && rightPinned && !(takeover && takeoverView) && (
      <TaskDetails
        onUnpin={() => pinPanel(false)} unpinLabel={chromeWords(view.settings?.effectiveLanguage).unpinPanel}
        onDrawerSettings={() => setBotSettings(true)} lang={view.settings?.effectiveLanguage}
        bot={bot} bots={view.bots} waiting={view.waiting} look={view.settings?.botLook ?? "original"}
        status={{ key: status(bot), text: statusText(bot) }}
        results={results} watching={watching} collapsed={rightFolded}
        onSelect={selectBot}
        onIgnore={(item) => void client.request(item.messageId ? { type: "chat.ignoreQuestion", botId: item.botId, messageId: item.messageId } : { type: "waiting.ignore", botId: item.botId, text: item.text }).catch(fail)}
        onOpenResult={openResult}
        onOpenSubagent={(row) => openSubagent(bot.id, row)}
        onUnsettle={(row) => settleSubagent(bot.id, row, false)}
        onAgentMenu={(row, at) => openAgentMenu(bot.id, row, at)}
        onSettings={openBotSettings}
        showingSettings={botSettings}
        settingsPage={botSettings ? <BotSettings client={client} bot={bot} settings={view.settings} onOpenAppSettings={() => openSettings("models")} onOpenSkills={() => openSettings("skills")} /> : undefined}
        pluginSections={rightPanelSectionsFor(view.plugins, bot).map((block) => <SlotFrame key={`${bot.id}/${block.plugin}/${block.id}`} client={client} plugin={block.plugin} view={block.id} title={block.title} fontSize={13} botId={bot.id} onBuiltin={runBuiltin} />)}
        onCloseSettings={() => setBotSettings(false)}
        onExpand={toggleRightHere}
      />
    )}
    </>
  );

  // The parts of the chat column that the shell's fallback screen keeps when `botling.chat` is away (shell/Fallback.tsx, M7-07c): drawn in the column below, and
  // handed to the fallback as `regions.away.parts`, so the tab switch (Storage stays reachable), the alert lines, the worker bar and the error bar go on without the plugin.
  const bottomControlsSlot = !web ? <span className="bottom-controls" ref={setBottomControls} /> : null;
  // The Chat / tabs switch (1.x's BoardSwitch bar): its own centered bar above the messages.
  const switchBar = bot && chat && !watching ? (
    <div className="board-switch-bar">
      <span className="workers-badge-slot">
        <WorkersBadge bot={bot} bots={view.bots} seen={seenFailed} on={workersMenu === bot.id} onClick={() => setWorkersMenu(workersMenu === bot.id ? null : bot.id)} />
        {workersMenu === bot.id && <WorkersMenu bot={bot} bots={view.bots} onClose={() => setWorkersMenu(null)} onOpen={(ownerId, row) => { setWorkersMenu(null); openSubagent(ownerId, row); }} />}
      </span>
      {/* Navigation v5: sub bots left of the switch; the workers' badge sits at the right. */}
      <div className="board-switch-left">
        <SubBotNav nav={nav} open={subBotsOpen} onOpenChange={setSubBotsOpen} onOpen={selectBot}
          flash={!!cameFrom && !!cameBack?.flash} forward={cameFrom ? { name: cameFrom.name } : null}
          keys={{ menu: shortcutLabel("subBots"), back: shortcutLabel("roomBack"), forward: shortcutLabel("roomForward") }}
          pinned={pinnedSubBots} pinKeys={PINNED_KEYS.map((id) => shortcutLabel(id))}
          onPin={(botId) => setPinnedSubBots((now) => togglePinned(now, botId))} onMovePin={(botId, to) => setPinnedSubBots((now) => movePinned(now, botId, to))}
          canAdd={bot.role === "manager" && !bot.parent}
          onNew={(name, purpose) => newSubBot(bot.parent ?? bot.id, name, purpose)}
          onArchive={(botId) => { const target = view.bots.find((candidate) => candidate.id === botId); if (target) setClosingSubBot(target); }} />
      </div>
      <div className="board-switch" role="group" aria-label="Chat views">
        <button type="button" aria-pressed={!tab && !storageOn} onClick={() => { setWhiteboardOn(false); chooseTab(bot.id, null); }}><Icon name="bubble" size={13} />Chat</button>
        {headerTabs.map((candidate) => (
          <button key={tabKey(candidate)} type="button" className={`main-tab-switch${candidate === boardTab ? " whiteboard-switch" : ""}`} data-tab={tabKey(candidate)} aria-pressed={tab === candidate}
            onClick={() => { setWhiteboardOn(candidate === boardTab); chooseTab(bot.id, candidate); }}
            // A right-click pins or unpins a plugin's tab (Note and the Whiteboard are always there).
            onContextMenu={alwaysShown(candidate) ? undefined : (event) => { event.preventDefault(); pinTab(bot.id, candidate, !pinnedKeys.includes(tabKey(candidate))); }}>
            {candidate.icon && isIconName(candidate.icon) && <Icon name={candidate.icon} size={13} />}{candidate.title}
            {!alwaysShown(candidate) && pinnedKeys.includes(tabKey(candidate)) && <Icon name="pin" size={11} className="tab-pinned" />}
          </button>
        ))}
        {!web && <button type="button" className="main-tab-switch storage-switch" data-tab={STORAGE_TAB} aria-pressed={storageOn}
          onClick={() => { setWhiteboardOn(false); chooseTab(bot.id, STORAGE_TAB); }}><Icon name="tray" size={13} />{say(view.settings?.effectiveLanguage, "storage.tab")}</button>}
        {menuTabs.length > 0 && <MoreTabs tabs={menuTabs} pinned={pinnedKeys} botId={bot.id} lang={view.settings?.effectiveLanguage}
          onOpen={(next) => { setWhiteboardOn(false); chooseTab(bot.id, next); }} onPin={(next, pinned) => pinTab(bot.id, next, pinned)} />}
      </div>
    </div>
  ) : null;
  const alerts = (
    <>
      {view.coreSwap && <div className="core-swap" role="status" data-phase={view.coreSwap}>{view.coreSwap === "draining" ? "Updating Botling's core: finishing replies under way…" : "Updating Botling's core…"}</div>}
      {bot?.problem && <div className="banner" role="alert">{bot.problem}</div>}
      {bot && chat?.heads?.rounds && (
        // The rounds line over the input box (1.x: "Review round 1 of 2 · Stop now"). The chat page
        // in this checkout gets the same data (`rounds`, `handoffs`) but does not draw it.
        <div className="rounds-bar" role="status">
          <span>{chat.heads.rounds.text}</span>
          <button type="button" onClick={() => void client.request({ type: "rounds.stop", botId: bot.id }).catch(fail)}>Stop now</button>
        </div>
      )}
    </>
  );
  const workerBar = bot && shownWorker && view.subagent ? (
    <WorkerAskBar key={shownWorker.id} owner={bot} worker={shownWorker} files={filesChanged(view.subagent.steps)} onAsk={askOwner}
      onOpenFile={(path) => { void client.request({ type: "worker.file", botId: bot.id, subagentId: shownWorker.id, path }).catch(fail); }} />
  ) : null;
  const storagePage = storageOn && bot ? (
    <div className="main-tab storage-main" role="region" aria-label={say(view.settings?.effectiveLanguage, "storage.tab")}>
      <StorageTab key={bot.id} client={client} botId={bot.id} botName={bot.name} lang={view.settings?.effectiveLanguage} onError={fail} />
    </div>
  ) : null;
  const errorBar = error && error !== bot?.problem ? <div className="banner bottom" role="alert">{error}</div> : null;

  const lang = view.settings?.effectiveLanguage ?? null;
  const titleMode = titleBarMode(view.settings?.titleBar);
  // "botling ▾": the bot card (the right panel's contents as a popover). `bare`: only the ▾ (after a sub bot's title, which already shows its
  // face and name).
  const botCardButton = (bare: boolean) => bot ? (
    <BotCardButton bot={bot} bots={view.bots} waiting={view.waiting} look={view.settings?.botLook ?? "original"} status={{ key: status(bot), text: statusText(bot) }}
      results={results} watching={watching} lang={lang} open={botCard} onOpenChange={(open) => { setBotCard(open); if (!open && !rightPinned) setBotSettings(false); }}
      onSelect={selectBot} onIgnore={(item) => void client.request(item.messageId ? { type: "chat.ignoreQuestion", botId: item.botId, messageId: item.messageId } : { type: "waiting.ignore", botId: item.botId, text: item.text }).catch(fail)}
      onOpenResult={openResult} onOpenSubagent={(row) => openSubagent(bot.id, row)} onUnsettle={(row) => settleSubagent(bot.id, row, false)}
      onAgentMenu={(row, at) => openAgentMenu(bot.id, row, at)} onSettings={openBotSettings} showingSettings={botSettings}
      settingsPage={botSettings ? <BotSettings client={client} bot={bot} settings={view.settings} onOpenAppSettings={() => openSettings("models")} onOpenSkills={() => openSettings("skills")} /> : undefined}
      onCloseSettings={() => setBotSettings(false)}
      pluginSections={rightPanelSectionsFor(view.plugins, bot).map((block) => <SlotFrame key={`${bot.id}/${block.plugin}/${block.id}`} client={client} plugin={block.plugin} view={block.id} title={block.title} fontSize={13} botId={bot.id} onBuiltin={runBuiltin} />)}
      onPin={web ? undefined : () => pinPanel(true)}>{bare ? <></> : undefined}</BotCardButton>
  ) : null;

  // The chat column (header, Chat / tab / Storage switch, the tab or Storage page, the chat frame): `botling.chat`'s contribution to `app/main`.
  const mainRegion = (
    <section className="chat-pane">
      <div className={`chat-column${tab || storageOn ? " main-tab-on" : ""}`}>
      {/* Compact chrome: the thin strip is always there; the full title bar (this header and the switch bar, in one row) fades in over the chat on hover. */}
      <TopBar mode={titleMode}
        strip={bot ? <TitleStrip bot={bot} look={view.settings?.botLook ?? "original"} statusKey={status(bot)} statusText={statusText(bot)}
          waitingItems={view.waiting.items.filter((item) => item.botId === bot.id).length} now={now} seenFailed={seenFailed} lang={lang}
          onWorkers={() => setWorkersMenu(workersMenu === bot.id ? null : bot.id)} /> : null}>
        <header className="chat-header">
          {web?.headerLead}
          {bot && (bot.parent
            ? <span className="chat-title"><SubBotTitle bot={bot} parent={view.bots.find((candidate) => candidate.id === bot.parent) ?? null} onOpenParent={selectBot} />{botCardButton(true)}</span>
            : <span className="chat-title">{botCardButton(false)}</span>)}
          {bot && bot.heads.length > 0 && <EngineDots heads={bot.heads} lang={lang} />}
          {bot && <span className="chat-status" data-status={status(bot)}>{statusText(bot)}</span>}
          {bot && titleMode === "always" && <span className="topbar-chips"><AttentionChips bot={bot} waitingItems={view.waiting.items.filter((item) => item.botId === bot.id).length} now={now} seenFailed={seenFailed} lang={lang} /></span>}
          {bottomControlsSlot}
          {bot && chat && !web && (
            <span className="chat-actions">
              <BarIcon icon="globe" pressed={paneOpen} onClick={toggleBrowser} label={say(view.settings?.effectiveLanguage, "browser.header")}
                title={`${say(view.settings?.effectiveLanguage, "browser.headerHint")} (${shortcutLabel("toggleBrowser")})`} />
              <ChatHeaderViews client={client} views={view.plugins?.chatHeaderViews ?? []} botId={bot.id} onBuiltin={runBuiltin} components={view.components} bots={view.bots} ask={approval.ask} />
            </span>
          )}
        </header>
        {switchBar}
      </TopBar>
      {alerts}
      <ChatBody docked={noteDocked}>
      {tab && bot ? <MainTabFrame key={`${bot.id}/${tabKey(tab)}`} client={client} plugin={tab.plugin} view={tab.id} title={tab.title} botId={bot.id} onBuiltin={runBuiltin} components={view.components} bots={view.bots} ask={approval.ask}
        overlay={noteKey ? <FloatingChat place="note" bot={bot} look={view.settings?.botLook ?? "original"} open={noteOpen} onOpen={openNoteChat} line={stripLine} area={noteArea} /> : null} />
        : storagePage}
      {/* Under a plugin's tab the chat page stays loaded (hidden), so going back to Chat is instant. */}
      <ChatFrame client={client} store={store} onError={fail} onSent={() => setError(null)} onAsk={approval.ask}
        onOpenChat={(botId, messageId) => runBuiltin("page", { id: "botling.openChat", botId, ...(messageId ? { messageId } : {}) })}
        bubbleBot={bot && !paneOpen && (!(tab || storageOn) || noteDocked || !floatMemory.preview.docked) ? bot : null} look={view.settings?.botLook ?? "original"} stripLine={stripLine}
        askAbout={askAbout} onAskDone={() => setAskAbout(null)} />
      </ChatBody>
      {workerBar}
      {/* The bottom panels: drawn from `app/bottom` (shell/regions.tsx), where the page hands them in (`regions.bottom`). */}
      <RegionSlot region="bottom" />
      </div>
      {errorBar}
    </section>
  );

  return <ShellFrame plugins={view.plugins} client={client} regions={{ main: mainRegion, side: sideRegion, bottom: bottomRegion, away: { source: { client, store }, parts: { lead: web?.headerLead, header: <>{botCardButton(false)}{bottomControlsSlot}</>, bar: switchBar, alerts, page: storagePage, worker: workerBar, error: errorBar } } }} inline={[RAIL_SLOT]} legacy={(
    <div className={`shell${paneOpen ? " browser-on" : ""}${browserFull ? " browser-full" : ""}${browserDocked ? " browser-mini" : ""}${browserFloat ? " browser-float" : ""}`} data-ready={view.ready ? "1" : "0"}>
      {/* A panel a plugin's program part opened (`ui.openView`). */}
      {!web && view.pluginPanel && (
        <PanelFrame key={`${view.pluginPanel.plugin}/${view.pluginPanel.panel}`} client={client} plugin={view.pluginPanel.plugin} panel={view.pluginPanel.panel}
          title={view.pluginPanel.title} onClose={() => store.closePluginPanel()} onBuiltin={runBuiltin} components={view.components} bots={view.bots} ask={approval.ask} />
      )}
      {/* The left column: the sidebar plugin's contribution to `app/rail` (SidebarRail.tsx), drawn here, inside the page's own layout. */}
      <RailSlot value={{
        client, view, web, now, collapsed: railCollapsed, pinned, idle, chatBotId: chat?.botId ?? null, bot, watching,
        query, setQuery, search, makingBot, setMakingBot, creating, viewedWorkers, settingsOpen,
        onOpenSettings: openSettings, onCreateBot: createBot, onSelectBot: selectBot, onAddProject: addProject, onToggleRail: toggleRail, onTogglePin: togglePin, onSetIdle: setIdle,
        onMenu: (candidate, x, y) => setMenu({ bot: candidate, x, y }), onOpenSubagent: openSubagent, onSettleSubagent: settleSubagent,
        onAsked: () => { const maintainer = store.getView().bots.find(isMaintainer); if (maintainer) void store.select(maintainer.id); },
        onShowMain: () => { const main = view.bots.find((one) => one.role === "main"); if (main) void store.select(main.id); },
      }} />
      {!railCollapsed && <ColumnDivider column="rail" />}
      {/* The chat column: botling.chat's contribution to `app/main` (shell/regions.tsx), handed in as `regions.main`. */}
      <RegionSlot region="main" />
      {paneOpen && bot && !browserFull && <ColumnDivider column="browser" />}
      {paneOpen && bot && (
        <BrowserPane bot={bot} state={browserState ?? { botId: bot.id, tabs: [], active: null }} full={browserFull} look={view.settings?.botLook ?? "original"}
          miniChat={miniChat} onMiniChat={setMiniChat} line={stripLine} layoutKey={`${railCollapsed}/${rightFolded}/${!!takeover}/${floatMemory.browser.docked}`}
          onAskTool={async (text) => { await client.request({ type: "chat.send", botId: bot.id, text }); }}
          tabActions={browserTabActions(browserPlugins(view.plugins), browserTabAddress(browserState?.tabs.find((candidate) => candidate.id === browserState.active) ?? browserState?.tabs[0]), view.settings?.effectiveLanguage)
            .map((action) => ({ ...action, icon: action.icon && isIconName(action.icon) ? <Icon name={action.icon} size={15} /> : undefined }))}
          onTabAction={(command, tab) => { void client.request({ type: "plugins.tabCommand", id: command, botId: bot.id, tabId: tab.id, url: browserTabAddress(tab) ?? tab.url }).catch(fail); }} />
      )}
      {/* The right panel (or a takeover in its place): the column of botling.bot-panel's `app/side` (shell/regions.tsx), handed in as `regions.side`. */}
      <RegionSlot region="side" />
      {menu && <BotMenu bot={menu.bot} at={{ x: menu.x, y: menu.y }} onClose={() => setMenu(null)}
        onRemove={() => { setRemoving(menu.bot); setMenu(null); }}
        pinned={pinned.includes(menu.bot.id)} onTogglePin={() => { togglePin(menu.bot.id); setMenu(null); }}
        lang={view.settings?.effectiveLanguage ?? null} onRestart={() => { const target = menu.bot; setMenu(null); setError(null); void client.request({ type: "bot.restart", botId: target.id }).catch(fail); }}
        commands={menuItems(view.plugins, "bot/context")} onCommand={(id) => { const target = menu.bot; setMenu(null); runCommand(id, [target.id]); }} />}
      {agentMenu && <AgentMenu row={agentMenu.row} at={{ x: agentMenu.x, y: agentMenu.y }} onClose={() => setAgentMenu(null)}
        load={() => client.request({ type: "agent.targets", botId: agentMenu.botId, subagentId: agentMenu.row.id }) as Promise<AgentTargets>}
        onMove={(to) => moveSubagent(agentMenu.botId, agentMenu.row, to)}
        onMessage={(text) => messageSubagent(agentMenu.botId, agentMenu.row, text)}
        onStop={() => stopSubagent(agentMenu.botId, agentMenu.row)}
        onSelectSeveral={() => { setPicking({ botId: agentMenu.botId, ids: [agentMenu.row.id] }); setAgentMenu(null); }} />}
      {subBotMenu && (() => { const target = view.bots.find((candidate) => candidate.id === subBotMenu.botId); return target ? <SubBotMenu name={target.name} at={{ x: subBotMenu.x, y: subBotMenu.y }} onClose={() => setSubBotMenu(null)}
        onCloseSubBot={() => { setClosingSubBot(target); setSubBotMenu(null); }} /> : null; })()}
      {closingSubBot && <CloseSubBotDialog {...closeDialogProps(closingSubBot, view.settings?.effectiveLanguage, () => setClosingSubBot(null), (deleteFiles) => closeSubBot(closingSubBot, deleteFiles))} />}
      {removing && <RemoveDialog bot={removing} onCancel={() => setRemoving(null)} onRemove={() => removeBot(removing)} />}
      {approval.sheet}
      {settingsOpen && <SettingsSheet client={client} settings={view.settings} bot={bot} bots={view.bots} plugins={view.plugins} initialSection={settingsSection} onClose={() => setSettingsOpen(false)}
        onOpenBot={(botId) => { if (botId === bot?.id) openBotSettings(); else { openingBotSettings.current = botId; if (rightPinned && collapsed) toggleRight(); selectBot(botId); } }} />}
    </div>
  )} />;
}

export { railOrder } from "./rail-idle";
