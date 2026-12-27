// The left column (Rail.tsx's parts, rail-parts.tsx's rows, RailWorkers.tsx's worker lists), moved out of App.tsx unchanged (M7-05a).
// The sidebar plugin (plugins/sidebar/index.ts) contributes `SidebarRail` to the shell's `app/rail` slot; App draws the slot where the
// column always was (inside its own layout, `RailSlot`), and hands the column what it needs through a React context: the column is a
// component of the page, so its state and its handlers are the page's, not a copy.
//   - the plugin is up: `app/rail` is drawn by KernelSlot (the plugin's entry, and any other plugin's beside it);
//   - the shell's host refused or lost the plugin: the shell's one "unavailable" line in the column's place (fail closed, as Settings);
//   - the host never touched it (a page without the shell, a component test, the first draw before the shell's host started): the
//     column is drawn directly, which is exactly the markup the slot draws (the same component).
import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { switchPerf, type SwitchTrace } from "../../../Web/src/switch-perf";
import { isMaintainer, type BotView, type SubagentRowView } from "../contract";
import type { Client } from "./client";
import type { WorkspaceView } from "./store";
import type { WebChrome } from "./app-shared";
import { Icon } from "./icons";
import { NewBotForm } from "./Rail";
import { PluginsButton } from "./Plugins";
import { RailWorkerList, type RailWorkerActions } from "./RailWorkers";
import { botCounts, canIdle, idleCounts, railSplit } from "./rail-idle";
import { BotRow, focusComposer, RailStrip, RailToggle, searchHits } from "./rail-parts";
import { railWords, railWorkers, readOpenJobs, readRailFold, readRailSince, toggleOpenJob, toggleRailFold, type RailFold, type RailMarks } from "./rail-workers";
import { rendererKernel, slotsVersion, subscribeSlots } from "./renderer-kernel";
import { inPageHost } from "./shell/inpage-host";
import { KernelSlot } from "./shell/KernelSlot";
import { shortcutLabel } from "./shortcut-labels";
import { SidebarSettings } from "./SidebarSettings";
import type { SettingsSection } from "./Settings";
import { UpdateButton, useUpdate } from "./UpdateEntry";
import { chromeWords, type ChromeWords } from "./chrome-text";
import { RAIL_SLOT, SIDEBAR_PLUGIN } from "./sidebar-names";

/** What the column needs from the page: the page's data and its handlers (App.tsx builds it, `RailSlot` provides it). */
export interface SidebarRailProps {
  switchTrace?: SwitchTrace;
  client: Client;
  view: WorkspaceView;
  web: WebChrome | undefined;
  /** The minute clock the time-based rows go by. */
  now: number;
  collapsed: boolean;
  pinned: string[];
  idle: string[];
  /** The bot whose chat is on screen, the bot (or the parent's) it belongs to for the highlight, and the worker watched (null: none). */
  chatBotId: string | null;
  bot: BotView | null;
  watching: string | null;
  query: string;
  setQuery: (query: string) => void;
  search: RefObject<HTMLInputElement | null>;
  makingBot: boolean;
  setMakingBot: (making: boolean) => void;
  creating: boolean;
  viewedWorkers: RailMarks["viewed"];
  settingsOpen: boolean;
  onOpenSettings: (section?: SettingsSection) => void;
  onCreateBot: (made: { name: string; job: string } | null) => void;
  onSelectBot: (botId: string) => void;
  onAddProject: () => void;
  onToggleRail: (collapse?: boolean) => void;
  onTogglePin: (botId: string) => void;
  onSetIdle: (botId: string, away: boolean) => void;
  onMenu: (bot: BotView, x: number, y: number) => void;
  onOpenSubagent: (botId: string, row: Pick<SubagentRowView, "id" | "subBot">) => void;
  onSettleSubagent: (botId: string, row: SubagentRowView, settled: boolean) => void;
  onStopSubagent: (botId: string, row: SubagentRowView) => void;
  /** After a plugin install is asked of the maintainer, and "show the main bot" of the plugins popover. */
  onAsked: () => void;
  onShowMain: () => void;
}

export const RailContext = createContext<SidebarRailProps | null>(null);

/** The left column, from the page's context (nothing without it). */
export function SidebarRail() {
  const props = useContext(RailContext);
  return props ? <Column {...props} /> : null;
}

/** The column's place in the page: the slot while the sidebar plugin is up, the shell's "unavailable" line when it was refused or lost, else the column itself. */
export function RailSlot({ value }: { value: SidebarRailProps }) {
  const version = useSyncExternalStore(subscribeSlots, slotsVersion, slotsVersion);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const up = useMemo(() => rendererKernel.entries(RAIL_SLOT).some(({ plugin }) => plugin === SIDEBAR_PLUGIN), [version]);
  const away = !up && inPageHost.unavailable(SIDEBAR_PLUGIN);
  return (
    <RailContext.Provider value={value}>
      {up ? <KernelSlot slot={RAIL_SLOT} />
        : away ? <aside className="rail rail-unavailable"><p className="settings-hint settings-unavailable" role="status">The sidebar is unavailable.</p>
          {value.web && <div className="rail-settings web-rail-footer">{value.web.railFooter}</div>}</aside>
        : <Column {...value} />}
    </RailContext.Provider>
  );
}

function Column(props: SidebarRailProps) {
  const { client, view, web, now, collapsed, pinned, idle, chatBotId, bot, watching, query, setQuery, search, makingBot, setMakingBot, creating, viewedWorkers, settingsOpen } = props;
  const { onOpenSettings, onCreateBot, onSelectBot, onAddProject, onToggleRail, onTogglePin, onSetIdle, onMenu, onOpenSubagent, onSettleSubagent, onStopSubagent } = props;
  const trace = props.switchTrace;
  useEffect(() => {
    if (!trace || !chatBotId || watching) return;
    const frame = requestAnimationFrame(() => switchPerf("switch.railPaint", trace, chatBotId));
    return () => cancelAnimationFrame(frame);
  }, [trace, chatBotId, watching]);
  const selectedBot = bot?.id === chatBotId ? bot : view.bots.find(candidate => candidate.id === chatBotId);
  const [idleOpen, setIdleOpen] = useState(false);
  // The worker list under each bot row (rail-workers.ts): the list's first start (older ones count as opened), the fold (kept across
  // restarts) and the bots whose "N more" is open (this window only).
  const [railSince] = useState(() => readRailSince(Date.now()));
  const [railFold, setRailFold] = useState<RailFold>(() => readRailFold());
  const [railAll, setRailAll] = useState<ReadonlySet<string>>(() => new Set());
  const [openJobs, setOpenJobs] = useState<ReadonlySet<string>>(() => readOpenJobs());
  const look = view.settings?.botLook ?? "original";
  const lang = view.settings?.effectiveLanguage ?? null;
  const words = chromeWords(lang);
  // Asked here, not in the button: a download goes on while the column is folded, and "New" shrinks while there is one.
  const update = useUpdate(client, !web);
  const updating = update.entry.kind !== "none";
  if (collapsed) {
    return (
      <RailStrip bots={view.bots} pinned={pinned} idle={idle} look={look} shown={!watching ? chatBotId : null}
        waiting={(id) => view.waiting.items.some((item) => item.botId === id)}
        onSelect={onSelectBot} onMenu={onMenu}
        onExpand={() => onToggleRail(false)} onAddProject={onAddProject} onNewBot={() => { onToggleRail(false); setMakingBot(true); }}
        updateControl={updating ? <UpdateButton update={update} lang={lang} compact /> : null}
        settingsControl={web ? null : <SidebarSettings compact client={client} settings={view.settings} plugins={view.plugins} doctor={view.doctor} settingsOpen={settingsOpen} onOpen={onOpenSettings} />} />
    );
  }
  return (
    <aside className="rail">
      <div className="rail-top drag">
        <RailToggle collapsed={false} onToggle={() => onToggleRail(true)} />
        {/* Search is an icon and ⇧⌘K in the traffic-light row; focusing it (a click, ⇧⌘K) opens the field. */}
        <label className={`rail-search${query ? " has-query" : ""}`} title={`${words.search} (${shortcutLabel("search")})`}>
          <Icon name="search" size={13} className="rail-search-icon" />
          <input ref={search} type="search" placeholder={words.search} aria-label="Search bots" value={query} onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") { event.preventDefault(); setQuery(""); search.current?.blur(); focusComposer(); }
              if (event.key === "Enter") { const first = searchHits(view.bots, pinned, query)[0]; if (first) { onSelectBot(first.id); setQuery(""); focusComposer(); } }
            }} />
          {!query && <span className="rail-search-key" aria-hidden="true">{shortcutLabel("search")}</span>}
        </label>
      </div>
      <nav className="bots" aria-label="Bots">
        {query.trim() ? (() => {
          const hits = searchHits(view.bots, pinned, query);
          if (!hits.length) return <div className="rail-empty">No bots match</div>;
          return hits.map((candidate) => (
            <div key={candidate.id} className="bot-entry">
                <BotRow bot={candidate} look={look} selected={candidate.id === chatBotId && !watching}
                  waiting={view.waiting.items.some((item) => item.botId === candidate.id)}
                  counts={botCounts(candidate, view.bots, view.waiting, candidate.id === chatBotId && !watching)}
                  onSelect={() => { onSelectBot(candidate.id); setQuery(""); focusComposer(); }} />
            </div>
          ));
        })() : (
          <>
            {(() => {
              const split = railSplit(view.bots, pinned, idle);
              const shownId = !watching ? chatBotId : null;
              const rail = railWords(lang);
              const workerMarks: RailMarks = { viewed: viewedWorkers, since: railSince, watching: watching && chatBotId ? { botId: chatBotId, id: watching } : null,
                folded: new Set(railFold.folded), all: railAll, jobsOpen: openJobs };
              const workerActions: RailWorkerActions = {
                onOpen: onOpenSubagent,
                onSettle: (ownerId, workerRow) => onSettleSubagent(ownerId, workerRow, true),
                onStopWait: onStopSubagent,
                onAll: (key) => setRailAll((current) => { const next = new Set(current); if (!next.delete(key)) next.add(key); return next; }),
                onToggleJob: (key) => setOpenJobs(toggleOpenJob(key)),
              };
              const row = (candidate: BotView, away: boolean) => {
                const counts = botCounts(candidate, view.bots, view.waiting, candidate.id === shownId);
                const list = railWorkers(candidate, view.bots, now, workerMarks);
                return (<>
                  <BotRow
                    bot={candidate}
                    look={look}
                    selected={(candidate.id === chatBotId || candidate.id === selectedBot?.parent) && !watching}
                    inside={selectedBot?.parent === candidate.id && !watching ? selectedBot.name : undefined}
                    waiting={view.waiting.items.some((item) => item.botId === candidate.id)}
                    counts={counts}
                    // A click opens the chat; its workers are listed under the row (no card on hover any more).
                    onSelect={() => onSelectBot(candidate.id)}
                    workers={list.total > 0 ? {
                      total: list.total, unread: list.unread, folded: list.folded, unreadTip: rail.unread(list.unread),
                      label: list.folded ? rail.unfold(candidate.name, list.total) : rail.fold(candidate.name),
                      onToggle: () => setRailFold(toggleRailFold(candidate.id)),
                    } : undefined}
                    pinned={!away && canIdle(candidate) ? pinned.includes(candidate.id) : undefined}
                    onTogglePin={() => onTogglePin(candidate.id)}
                    idle={canIdle(candidate) ? { away, onToggle: () => onSetIdle(candidate.id, !away) } : undefined}
                    onMenu={candidate.role !== "main" && !isMaintainer(candidate) ? (x, y) => onMenu(candidate, x, y) : undefined}
                  />
                  {list.items.length > 0 && <RailWorkerList botId={candidate.id} list={list} name={candidate.name} now={now} lang={lang} actions={workerActions} />}
                </>);
              };
              const idleNumbers = idleCounts(split.idle, view.bots, view.waiting);
              return <>
                {split.rows.map(({ bot: candidate, section }) => (
                  <div key={candidate.id} className="bot-entry">
                    {section === "pinned" && <h4 className="rail-section">Pinned</h4>}
                    {section === "rest" && split.rows.some((entry) => entry.section === "pinned") && <div className="rail-rule" />}
                    {row(candidate, false)}
                  </div>
                ))}
                {split.idle.length > 0 && <div className="rail-idle">
                  <button type="button" className="rail-idle-row" aria-expanded={idleOpen} onClick={() => setIdleOpen(!idleOpen)}
                    aria-label={`Idle, ${idleNumbers.bots} bot${idleNumbers.bots === 1 ? "" : "s"}`}>
                    <span className={`rail-idle-chevron${idleOpen ? " open" : ""}`} aria-hidden="true"><Icon name="chevronLeft" size={11} /></span>
                    <span>Idle</span>
                    <span className="bot-gap" />
                    <span className="rail-idle-count">{idleNumbers.bots} bot{idleNumbers.bots === 1 ? "" : "s"}</span>
                  </button>
                  {idleOpen && split.idle.map((candidate) => <div key={candidate.id} className="bot-entry">{row(candidate, true)}</div>)}
                </div>}
              </>;
            })()}
          </>
        )}
      </nav>
      {web ? <div className="rail-settings web-rail-footer">{web.railFooter}</div> : <>
      {makingBot && <NewBotForm onDone={onCreateBot} busy={creating} />}
      {/* One row: "+ New ▾" (Add project, New bot; with an update, the Update button and New as a small +), then the Plugins, Settings and quick settings icons. */}
      <div className="rail-foot">
        {updating && <UpdateButton update={update} lang={lang} />}
        <NewMenu compact={updating} words={words} making={makingBot} onAddProject={onAddProject} onNewBot={() => setMakingBot(!makingBot)} />
        <span className="bot-gap" />
        <PluginsButton icon client={client} plugins={view.plugins} bots={view.bots} lang={lang} onAsked={props.onAsked}
          onShowMain={props.onShowMain} />
        <SidebarSettings client={client} settings={view.settings} plugins={view.plugins} doctor={view.doctor} settingsOpen={settingsOpen} onOpen={onOpenSettings} lang={lang} />
      </div>
      </>}
    </aside>
  );
}

/** "+ New ▾": the menu of the two ways to add something to the column (Add project, New bot). */
export function NewMenu({ words, making, onAddProject, onNewBot, compact = false }: { words: ChromeWords; making: boolean; onAddProject: () => void; onNewBot: () => void; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); setOpen(false); } };
    document.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", away, true); window.removeEventListener("keydown", key); };
  }, [open]);
  return (
    <div ref={root} className="rail-new">
      <button type="button" className={`rail-new-button${compact ? " icon" : ""}${open || making ? " on" : ""}`} aria-haspopup="menu" aria-expanded={open}
        aria-label={compact ? words.add : undefined} title={compact ? words.add : undefined} onClick={() => setOpen(!open)}>
        <Icon name="plus" size={13} />{!compact && <>{words.add}<Icon name="chevronDown" size={10} /></>}
      </button>
      {open && (
        <div className="rail-new-menu" role="menu">
          <button type="button" role="menuitem" className="rail-button" onClick={() => { setOpen(false); onAddProject(); }}><Icon name="plus" size={13} />{words.addProject}</button>
          <button type="button" role="menuitem" className={`rail-button new-bot-button${making ? " on" : ""}`} title={words.newBotHint} onClick={() => { setOpen(false); onNewBot(); }}><Icon name="sparkles" size={13} />{words.newBot}</button>
        </div>
      )}
    </div>
  );
}
