// The in-app browser pane beside the chat (design v4: split view, floating toolbar, full screen with the bot's
// bubble). This page draws the tab strip, the toolbar and the site-tools sheet; the web page itself is a native
// view main lays where `.bp-page` is (browser-host.ts), so nothing of this page may sit over that box: the toolbar
// pushes the page down while it shows, the sheet narrows it, and the ⋯ menu is a native menu.
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { hostOf, type BrowserBotState, type BrowserTabInfo } from "../browser-wire";
import { isMaintainer, type BotView } from "../contract";
import { faceURL } from "./avatars";
import { FloatingChat } from "./FloatingChat";
import { browserStore, postBrowser, useBrowser } from "./browser-state";
import { askForToolText } from "../browser-site-tools";
import { SiteToolsSheet, countedTools } from "./SiteToolsSheet";
import { ToolbarVisibility } from "./browser-toolbar";
import { shellOverlayActive, subscribeShellOverlays } from "./ShellOverlay";

const svg = (size: number, children: ReactNode, fill = false) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill={fill ? "currentColor" : "none"} stroke={fill ? "none" : "currentColor"} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);
const ICONS = {
  back: () => svg(16, <path d="M10 3L5 8l5 5" />),
  lock: () => svg(12, <><rect x="3.5" y="7" width="9" height="6.5" rx="1.5" /><path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" /></>),
  puzzle: () => svg(16, <path d="M3 5h2.3a1.7 1.7 0 1 1 3.4 0H11v2.3a1.7 1.7 0 1 1 0 3.4V13H8.7a1.7 1.7 0 1 0-3.4 0H3v-2.3a1.7 1.7 0 1 0 0-3.4z" />),
  expand: () => svg(15, <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />),
  shrink: () => svg(15, <path d="M6 2.5V6H2.5M13.5 6H10V2.5M10 13.5V10h3.5M2.5 10H6v3.5" />),
  more: () => svg(16, <><circle cx="3.5" cy="8" r="1.3" /><circle cx="8" cy="8" r="1.3" /><circle cx="12.5" cy="8" r="1.3" /></>, true),
  plus: () => svg(13, <path d="M8 3v10M3 8h10" />),
  close: () => svg(9, <path d="M4 4l8 8M12 4l-8 8" />),
};

function TabIcon({ tab }: { tab: BrowserTabInfo }) {
  if (tab.loading) return <span className="bp-tab-spinner" aria-hidden="true" />;
  if (tab.favicon) return <img className="bp-tab-icon" src={tab.favicon} alt="" />;
  const host = hostOf(tab.url);
  return <span className="bp-tab-icon bp-tab-letter" aria-hidden="true">{(host[0] ?? "?").toUpperCase()}</span>;
}

/** "Title · host" as the design's tabs read, or just the host while there is no title. */
export function tabLabel(tab: Pick<BrowserTabInfo, "title" | "url">): string {
  const host = hostOf(tab.url);
  const title = tab.title.trim();
  return title && title !== host && title !== tab.url ? `${title} · ${host}` : host;
}

/** The address as the toolbar shows it at rest: host strong, the rest faint, no scheme. */
function addressParts(url: string): { host: string; rest: string } {
  try { const u = new URL(url); return { host: u.host.replace(/^www\./, ""), rest: `${u.pathname === "/" ? "" : u.pathname}${u.search}${u.hash}` }; } catch { return { host: url, rest: "" }; }
}

/** The on-disk path of a dropped File (the preload's webUtils.getPathForFile); '' when it has none. */
const pathForFile = (file: File): string => {
  const bridge = (window as unknown as { botling?: { pathForFile?: (file: File) => string } }).botling;
  try { return bridge?.pathForFile?.(file) ?? ""; } catch { return ""; }
};
const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");

/** The native page's bounds for the page area's box (page CSS px), or null to hide it: too small, or under a shell overlay that covers
 * this box (an overlay that covers only another box, as the title bar over the chat column, leaves the page on screen). */
export function pageBounds(rect: { x: number; y: number; width: number; height: number }): { x: number; y: number; width: number; height: number } | null {
  const box = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  return box.width >= 2 && box.height >= 2 && !shellOverlayActive(box)
    ? { x: Math.round(box.x), y: Math.round(box.y), width: Math.floor(box.width), height: Math.floor(box.height) } : null;
}

export interface BrowserPaneProps {
  bot: BotView;
  state: BrowserBotState;
  full: boolean;
  look: "original" | "cute";
  /** Full screen: the bot's chat is open, floating over the page or docked beside it (FloatingChat). */
  miniChat: boolean;
  onMiniChat(open: boolean): void;
  /** The bot's newest line, for the strip in the tab row. */
  line: string;
  /** Changes when something around the pane moves it (its bounds are measured again). */
  layoutKey: string;
  /** Sends a message to this bot's chat ("Ask Botling to make a tool for this site"). */
  onAskTool(text: string): Promise<void>;
  /** Plugins' buttons for the tab on screen (menu "browser/tab", `browserTabActions`), and what a click runs. */
  tabActions?: { command: string; title: string; icon?: ReactNode }[];
  onTabAction?(command: string, tab: BrowserTabInfo): void;
}

export function BrowserPane({ bot, state, full, look, miniChat, onMiniChat, line, layoutKey, onAskTool, tabActions = [], onTabAction }: BrowserPaneProps) {
  const botId = bot.id;
  const active = state.tabs.find((tab) => tab.id === state.active) ?? state.tabs[0] ?? null;
  const [toolbar, setToolbar] = useState(false);
  const visibility = useMemo(() => new ToolbarVisibility(setToolbar), []);
  useEffect(() => () => visibility.dispose(), [visibility]);
  const [sheet, setSheet] = useState(false);
  const { tools: catalog, runs } = useBrowser();
  const toolCount = countedTools(catalog, active?.url);
  const [draft, setDraft] = useState<string | null>(null);
  /** The URL bar opens a new tab (the + button) rather than going somewhere in this one. */
  const [newTab, setNewTab] = useState(false);
  const url = useRef<HTMLInputElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const pageArea = useCallback(() => page.current, []);

  useEffect(() => { visibility.sheet(sheet); }, [sheet, visibility]);
  useEffect(() => { setSheet(false); setDraft(null); setNewTab(false); }, [botId]);
  // Opened with no tabs (the Browser button, ⌘⇧B): an empty new tab, the address bar focused.
  const empty = state.tabs.length === 0;
  useEffect(() => { if (empty) focusUrl(true); }, [botId, empty]);

  const focusUrl = (forNewTab = false) => {
    setNewTab(forNewTab);
    setDraft(forNewTab ? "" : active?.url ?? "");
    visibility.focusUrl(true);
    requestAnimationFrame(() => { url.current?.focus(); url.current?.select(); });
  };

  // Main's signals: the page's top edge, ⌘L and Esc pressed in the page, "Close browser" from the ⋯ menu.
  useEffect(() => browserStore.onSignal((signal) => {
    if (signal.botId !== botId) return;
    if (signal.type === "edge") visibility.edge();
    else if (signal.type === "key" && signal.key === "focusUrl") focusUrl();
    else if (signal.type === "key" && signal.key === "escape" && full) browserStore.setFull(false);
  }), [botId, visibility, full, active?.url]);

  // The same keys while this page has the focus.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const mac = /Mac/i.test(navigator.platform);
      if ((mac ? event.metaKey : event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "l") { event.preventDefault(); focusUrl(); }
      else if (event.key === "Escape" && full && !shellOverlayActive() && document.activeElement !== url.current) { event.preventDefault(); browserStore.setFull(false); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [full, active?.url]);

  // Where the page goes: `.bp-page`'s box, in this page's CSS px (main scales it by the zoom). Hidden while a sheet
  // or menu of the app covers the window. The divider beside the pane (ColumnDivider, App.tsx) resizes it live: the
  // page follows, and its grab strip is never under the page (styles.css insets .bp-body).
  useEffect(() => {
    const element = page.current;
    if (!element) return;
    let previous = "";
    const update = () => {
      const bounds = pageBounds(element.getBoundingClientRect());
      const key = JSON.stringify(bounds);
      if (key === previous) return;
      previous = key;
      postBrowser({ type: "layout", botId, bounds });
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    // The pane can move without changing size (the right panel opening, the left column folding).
    for (const sibling of Array.from(element.closest(".shell")?.children ?? [])) observer.observe(sibling);
    const stop = subscribeShellOverlays(update);
    window.addEventListener("resize", update);
    update();
    const settle = setTimeout(update, 250);
    return () => { observer.disconnect(); stop(); window.removeEventListener("resize", update); clearTimeout(settle); postBrowser({ type: "layout", botId: null, bounds: null }); };
  }, [botId, layoutKey, full, miniChat]);

  const submit = () => {
    const text = (draft ?? "").trim();
    if (!text) return;
    postBrowser(newTab || !active ? { type: "navigate", botId, input: text } : { type: "navigate", botId, tabId: active.id, input: text });
    setDraft(null);
    setNewTab(false);
    url.current?.blur();
  };

  // PDFs dropped onto the tab strip, the toolbar or an empty pane open in tabs (browser-pdf.ts); a drop onto the page
  // itself goes to the page (main's native view), which takes it (an upload) or lets main open the PDF.
  const [dropping, setDropping] = useState(false);
  const onDragOver = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setDropping(true);
  };
  const onDrop = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    setDropping(false);
    const paths = Array.from(event.dataTransfer.files).map(pathForFile).filter((path) => /\.pdf$/i.test(path));
    if (paths.length) postBrowser({ type: "openFiles", botId, paths: paths.slice(0, 8) });
  };

  const host = active ? hostOf(active.url) : "";
  const shown = addressParts(active?.url ?? "");

  return (
    <section className={`browser-pane${full ? " full" : ""}${dropping ? " dropping" : ""}`} aria-label="Browser"
      onDragOver={onDragOver} onDrop={onDrop}
      onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false); }}>
      <div className="bp-tabs drag" role="tablist" aria-label="Pages">
        {state.tabs.map((tab) => (
          <div key={tab.id} role="tab" aria-selected={tab.id === active?.id} className={`bp-tab${tab.id === active?.id ? " on" : ""}`} title={tab.url}
            tabIndex={0}
            onClick={() => postBrowser({ type: "select", botId, tabId: tab.id })}
            onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); postBrowser({ type: "select", botId, tabId: tab.id }); } }}
            onAuxClick={(event) => { if (event.button === 1) postBrowser({ type: "close", botId, tabId: tab.id }); }}>
            <TabIcon tab={tab} />
            <span className="bp-tab-label">{tab.crashed ? `${hostOf(tab.url)} (stopped)` : tabLabel(tab)}</span>
            {tab.reading && <span className="bp-tab-reading" title={`${bot.name} is reading this page`}><img src={faceURL(bot, look, { working: true })} alt="" />reading</span>}
            <button type="button" className="bp-tab-close" aria-label={`Close ${hostOf(tab.url)}`} onClick={(event) => { event.stopPropagation(); postBrowser({ type: "close", botId, tabId: tab.id }); }}>{ICONS.close()}</button>
          </div>
        ))}
        {state.tabs.length < 8 && <button type="button" className="bp-new" aria-label="New tab" title="New tab" onClick={() => focusUrl(true)}>{ICONS.plus()}</button>}
        {full && (
          <>
            <span className="bp-gap" />
            <button type="button" className="bp-exit" onClick={() => browserStore.setFull(false)} title="Exit full screen (Esc)">Exit full screen</button>
            {/* The page is a native view nothing can sit over: the strip stays in the tab row, the open chat floats
                over the page (the native chat is above it) or docks beside it. */}
            <FloatingChat place="browser" bot={bot} look={look} open={miniChat} onOpen={onMiniChat} line={line} area={pageArea} inline />
          </>
        )}
      </div>
      <div className="bp-top" onPointerEnter={() => visibility.enter()} onPointerLeave={() => visibility.leave()}>
        {toolbar || empty ? (
          <div className="bp-toolbar-row" style={sheet ? { paddingRight: 0, marginRight: 272 } : undefined}>
            <div className="bp-toolbar" role="toolbar" aria-label="Browser toolbar">
              <button type="button" className="bp-round" aria-label="Back" title="Back (⌘[)" disabled={!active?.canGoBack} onClick={() => postBrowser({ type: "back", botId })}>{ICONS.back()}</button>
              <label className="bp-url">
                <span className="bp-url-lock">{ICONS.lock()}</span>
                <input ref={url} type="text" spellCheck={false} aria-label="Address"
                  placeholder={newTab || !active ? "Type a web address or search" : ""}
                  value={draft ?? ""}
                  onChange={(event) => setDraft(event.target.value)}
                  onFocus={() => { if (draft === null) setDraft(active?.url ?? ""); visibility.focusUrl(true); requestAnimationFrame(() => url.current?.select()); }}
                  onBlur={() => { setDraft(null); setNewTab(!active); visibility.focusUrl(false); }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") { event.preventDefault(); submit(); }
                    if (event.key === "Escape") { event.preventDefault(); setDraft(null); url.current?.blur(); postBrowser({ type: "focus", botId }); }
                  }} />
                {draft === null && <span className="bp-url-shown" aria-hidden="true"><b>{shown.host}</b>{shown.rest}</span>}
              </label>
              {active && tabActions.map((action) => (
                <button key={action.command} type="button" className="bp-round bp-plugin-action" data-command={action.command} aria-label={action.title} title={action.title}
                  onClick={() => onTabAction?.(action.command, active)}>{action.icon ?? <span className="bp-plugin-letter" aria-hidden="true">{action.title.slice(0, 1)}</span>}</button>
              ))}
              <button type="button" className={`bp-round${sheet ? " on" : ""}`} aria-label={toolCount ? `Site tools, ${toolCount} for this site` : "Site tools"} title="Site tools" aria-pressed={sheet} onClick={() => setSheet(!sheet)}>
                {ICONS.puzzle()}
                {toolCount > 0 && <span className="bp-round-badge" aria-hidden="true">{toolCount > 9 ? "9+" : toolCount}</span>}
              </button>
              <button type="button" className={`bp-round${full ? " on" : ""}`} aria-label={full ? "Exit full screen (Esc)" : "Full screen"} title={full ? "Exit full screen (Esc)" : "Full screen"} aria-pressed={full}
                onClick={() => browserStore.setFull(!full)}>{full ? ICONS.shrink() : ICONS.expand()}</button>
              <button type="button" className="bp-round" aria-label="More" aria-haspopup="menu" title="More"
                onClick={(event) => { const box = event.currentTarget.getBoundingClientRect(); postBrowser({ type: "menu", botId, x: box.right - 240, y: box.bottom + 6 }); }}>{ICONS.more()}</button>
            </div>
          </div>
        ) : (
          <div className="bp-edge" title="Move the pointer here for the toolbar"><span className="bp-grip" aria-hidden="true" /></div>
        )}
      </div>
      <div className="bp-body">
        <div ref={page} className="bp-page">
          {/* Shown only while the page itself is hidden (a sheet of the app over the window). */}
          {active ? <span className="bp-page-hint">{host}</span> : (
            <span className="bp-page-hint bp-page-empty">Type a web address or search above, or drop a PDF here to read it. To bring your sign-ins from Arc, use ⋯ › Import logins from Arc.</span>
          )}
        </div>
        {sheet && (
          <SiteToolsSheet botId={botId} botName={bot.name} tab={active} catalog={catalog} runs={runs} onClose={() => setSheet(false)}
            onAsk={onAskTool} askText={(page, request) => askForToolText(page, catalog?.folder ?? "the app's browser-tools folder", catalog?.guide ?? "its README.md", isMaintainer(bot), request)} closeIcon={ICONS.close()} />
        )}
      </div>
    </section>
  );
}
