import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { CHAT_TAB, type TabLayout, type TabLayoutEdit } from "../../contract/tab-layout";
import type { BotView } from "../../contract";
import { EngineMark, engineNames } from "../engine-mark";
import { Icon } from "../icons";
import { DISPATCH_TAB, STORAGE_TAB, tabKey, type MainTab, type NativeTab } from "../main-tabs";
import { say, shortcutLabel } from "../shortcut-labels";
import { ShellOverlay } from "../ShellOverlay";
import { MoreTabs } from "../TabMore";
import { ArrangeTabs, RenameTab, TabLabel } from "./ArrangeTabs";
import { arrangeTabs, moveTab, tabCatalog, type HeaderTab } from "./tab-arrangement";
import { useTabDrag } from "./use-tab-drag";
import { useTabFit } from "./use-tab-fit";
import type { TabShortcut } from "../../contract/shortcuts";
import { TAB_SHORTCUT_EVENT } from "../tab-shortcuts";

type Edit = Omit<TabLayoutEdit, "botId" | "catalog">;
type Popup = { kind: "arrange"; recent: boolean } | { kind: "context"; key: string; x: number; y: number };
type Pick = MainTab | NativeTab | null;

interface Props {
  lang: Parameters<typeof say>[0];
  tabs: MainTab[];
  layout: TabLayout;
  current: string;
  history: string[];
  boardTab: MainTab | null;
  desktop: boolean;
  /** Whether the Resource dispatch tab is offered (the desktop shell, with its resources bridge). */
  dispatch: boolean;
  customizable: boolean;
  onChoose: (tab: Pick) => void;
  onEdit: (catalog: string[], edit: Edit) => Promise<void>;
  tabBotMenu: ReactNode;
  tabEngine: (tab: MainTab) => BotView["heads"][number] | undefined;
}

export function BotTabBar({ lang, tabs, layout, current, history, boardTab, desktop, dispatch, customizable, onChoose, onEdit, tabBotMenu, tabEngine }: Props) {
  const [popup, setPopup] = useState<Popup | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [savingOrder, setSavingOrder] = useState<{ order: string[]; visibility?: Edit["visibility"] } | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const arrangeButton = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const catalog = tabCatalog(tabs, say(lang, "storage.tab"), dispatch ? say(lang, "dispatch.tab") : undefined);
  const catalogKeys = catalog.map((tab) => tab.key);
  const save = (edit: Edit) => onEdit(catalogKeys, edit);
  const drag = useTabDrag(({ order, key, pinned }) => saveOrder(order, pinned === undefined ? undefined : { tab: key, shown: pinned }));
  const preview = drag.preview?.pinned !== undefined ? { key: drag.preview.key, pinned: drag.preview.pinned }
    : savingOrder?.visibility && { key: savingOrder.visibility.tab, pinned: savingOrder.visibility.shown };
  const { all, bar: pinnedBar } = arrangeTabs(catalog, layout, drag.preview?.order ?? savingOrder?.order ?? layout.order, current, preview);
  const fit = useTabFit(current);
  const bar = customizable ? pinnedBar.slice(0, fit.fit.count) : pinnedBar;
  const active = fit.fit.activeWidth !== null && pinnedBar.find((tab) => tab.key === current);
  if (active && !bar.includes(active)) bar.push(active);
  const visible = new Set(bar.map((tab) => tab.key));
  const overflow = new Set(all.filter((tab) => tab.pinned && !visible.has(tab.key)).map((tab) => tab.key));
  const count = all.length - bar.length;
  const additionalTabs = all.filter((tab) => !tab.pinned || (tab.pluginTab && tab.pluginTab.forRole === "marked"));
  const order = all.map((tab) => tab.key);
  const context = popup?.kind === "context" ? bar.find((tab) => tab.key === popup.key) : undefined;
  const index = context ? bar.indexOf(context) : -1;
  const defaultTab = layout.defaultTab;

  function saveOrder(order: string[], visibility?: Edit["visibility"]) {
    const edit = { order, visibility };
    setSavingOrder(edit);
    void save({ order, visibility }).finally(() => setSavingOrder((pending) => pending === edit ? null : pending));
  }
  function step(surface: string[], key: string, direction: -1 | 1) {
    const to = surface.filter((tab) => tab !== CHAT_TAB).indexOf(key) + direction;
    const next = moveTab(order, surface, key, to);
    if (next !== order) saveOrder(next);
  }
  function changeVisibility(key: string, shown: boolean, leave = false) {
    void save({ visibility: { tab: key, shown } });
    if (!shown && leave && current === key) onChoose(null);
  }
  function saveLabel(key: string, text: string | null) {
    setRenaming(null);
    void save({ label: { tab: key, text } });
  }

  useEffect(() => {
    if (!popup) return;
    const closeOutside = (event: Event) => {
      if (!(event.target instanceof Node) || (!panel.current?.contains(event.target) && !arrangeButton.current?.contains(event.target))) setPopup(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      setPopup(null);
      opener.current?.focus();
    };
    document.addEventListener("click", closeOutside);
    document.addEventListener("keydown", escape);
    if (popup.kind === "context") panel.current?.focus();
    return () => {
      document.removeEventListener("click", closeOutside);
      document.removeEventListener("keydown", escape);
    };
  }, [popup]);

  function openContext(event: MouseEvent<HTMLButtonElement>, key: string) {
    event.preventDefault();
    opener.current = event.currentTarget;
    const rect = event.currentTarget.getBoundingClientRect();
    setPopup({ kind: "context", key, x: Math.max(8, Math.min(rect.left, innerWidth - 244)), y: rect.bottom });
  }

  const choose = (tab: HeaderTab) => onChoose(tab.key === STORAGE_TAB ? STORAGE_TAB : tab.key === DISPATCH_TAB ? DISPATCH_TAB : tab.pluginTab ?? null);
  useEffect(() => {
    if (!customizable) return;
    const shortcut = (event: Event) => {
      if (fit.slot.current?.closest(".shell.browser-mini")) return;
      const action = (event as CustomEvent<TabShortcut>).detail;
      if (action === "tabSwitcher") {
        event.preventDefault();
        opener.current = arrangeButton.current;
        setPopup({ kind: "arrange", recent: true });
        panel.current?.querySelector("input")?.focus({ preventScroll: true });
        return;
      }
      const tab = bar[action - 1];
      if (tab) { event.preventDefault(); setPopup(null); choose(tab); }
    };
    window.addEventListener(TAB_SHORTCUT_EVENT, shortcut);
    return () => window.removeEventListener(TAB_SHORTCUT_EVENT, shortcut);
  });

  useLayoutEffect(() => {
    if (popup?.kind !== "arrange") return;
    const position = () => {
      const panelBox = panel.current;
      const anchor = arrangeButton.current;
      if (!panelBox || !anchor) return;
      const right = anchor.getBoundingClientRect().right;
      panelBox.style.right = `${Math.min(0, right - panelBox.offsetWidth - 8)}px`;
    };
    position();
    window.addEventListener("resize", position);
    return () => window.removeEventListener("resize", position);
  });

  function labelWithEngine(tab: HeaderTab) {
    const engine = tab.pluginTab && tabEngine(tab.pluginTab);
    return <><TabLabel tab={tab} />{engine && <span title={engineNames[engine]}><EngineMark engine={engine} size={11} /></span>}</>;
  }

  const arrangeLabel = say(lang, "tabs.more");
  return <div className="tab-bar-slot" data-tab-overflow={customizable || undefined} ref={fit.slot}><div className="board-switch" role="group" aria-label="Chat views">
    <div className="tab-track" data-tab-drag-surface="horizontal" onClickCapture={(event) => {
      if (event.detail && drag.suppressClick.current) {
        drag.suppressClick.current = false;
        event.stopPropagation();
      }
    }}>
      {bar.filter((tab) => desktop || tab.key === CHAT_TAB).map((tab) => {
        const fixed = tab.key === CHAT_TAB;
        if (renaming === tab.key) return <span className="tab-inline-editor" key={tab.key}>
          <RenameTab tab={tab} lang={lang} onSave={(text) => saveLabel(tab.key, text)} onCancel={() => setRenaming(null)} />
        </span>;
        const variant = tab.pluginTab === boardTab ? " whiteboard-switch" : tab.key === STORAGE_TAB ? " storage-switch" : tab.key === DISPATCH_TAB ? " dispatch-switch" : "";
        return <button key={tab.key} type="button" className={fixed ? undefined : `main-tab-switch${variant}`}
          data-tab={fixed ? undefined : tab.key} data-arrange-key={tab.key} data-temporary={!tab.pinned || undefined}
          style={active === tab ? { maxWidth: fit.fit.activeWidth ?? undefined } : undefined} data-dragging={drag.preview?.key === tab.key}
          data-reorderable={customizable && !fixed} aria-expanded={context?.key === tab.key ? true : undefined} aria-pressed={current === tab.key} title={tab.title}
          onPointerDown={customizable ? (event) => drag.start(event, tab.key, order) : undefined}
          onContextMenu={customizable ? (event) => openContext(event, tab.key) : undefined}
          onClick={() => choose(tab)}>
          {labelWithEngine(tab)}
        </button>;
      })}
    </div>
    <div className="tab-controls" ref={fit.controls}>
      {tabBotMenu}
      {!customizable && desktop && additionalTabs.length > 0 && <MoreTabs tabs={additionalTabs} pinned={layout.shown} lang={lang}
        onOpen={choose} onPin={(tab, shown) => changeVisibility(tab.key, shown)} />}
      {customizable && <span className="tab-more-slot">
        <button type="button" className="main-tab-more tab-arrange-trigger" ref={arrangeButton} aria-label={arrangeLabel}
          title={[arrangeLabel, shortcutLabel("tabSwitcher")].filter(Boolean).join(" · ")}
          aria-haspopup="dialog" aria-expanded={popup?.kind === "arrange"} onClick={(event) => {
            opener.current = event.currentTarget;
            setPopup(popup?.kind === "arrange" ? null : { kind: "arrange", recent: false });
          }}><Icon name="more" size={13} />{count > 0 && <span className="tab-more-count">{count}</span>}</button>
        {popup?.kind === "arrange" && <ShellOverlay revealImmediately><div className="tab-more-menu tab-arrange-panel" ref={panel} role="dialog" aria-label={say(lang, "tabs.arrange")}>
          <ArrangeTabs tabs={all} overflow={overflow} current={current} recent={popup.recent ? history : []} lang={lang}
            defaultTab={defaultTab} dragging={drag.preview?.key} configurable={customizable} onOpen={(tab) => { choose(tab); setPopup(null); }}
            onSave={saveLabel} onVisibility={changeVisibility} onDefault={(key) => { if (layout.defaultTab !== key) void save({ defaultTab: key }); }}
            onReset={() => saveOrder(catalogKeys)} onDrag={(event, key) => drag.start(event, key, order)} onMove={step} />
        </div></ShellOverlay>}
      </span>}
    </div>
    {customizable && <div className="tab-measure" aria-hidden="true"><div ref={fit.ruler}>
      {pinnedBar.map((tab) => <span key={tab.key} className="tab-size-sample" data-sample={tab.key} data-temporary={!tab.pinned || undefined}>{labelWithEngine(tab)}</span>)}
    </div></div>}
    {context && popup?.kind === "context" && <ShellOverlay>
      <div className="tab-more-menu tab-context-menu" ref={panel} role="dialog" aria-label={context.title} tabIndex={-1} style={{ left: popup.x, top: popup.y + 6 }}>
        {[
          { label: say(lang, context.pinned ? "tabs.hide" : "tabs.pin", { name: context.title }), icon: context.pinned ? "eyeSlash" : "pin",
            disabled: context.key === CHAT_TAB, act: () => changeVisibility(context.key, !context.pinned, true) },
          { label: say(lang, "tabs.rename"), icon: "pencil", disabled: context.key === CHAT_TAB,
            act: () => setRenaming(context.key) },
          { label: say(lang, "tabs.defaultAction"), icon: "home", checked: defaultTab === context.key,
            act: () => { if (layout.defaultTab !== context.key) void save({ defaultTab: context.key }); } },
          { label: say(lang, "tabs.left"), icon: "chevronLeft", disabled: index <= 1, act: () => step(bar.map((tab) => tab.key), context.key, -1) },
          { label: say(lang, "tabs.right"), icon: "chevronRight", disabled: index === 0 || index === bar.length - 1,
            act: () => step(bar.map((tab) => tab.key), context.key, 1) },
          { label: say(lang, "tabs.resetOrder"), icon: "refresh", act: () => saveOrder(catalogKeys) },
        ].map(({ label, icon, disabled, checked, act }) => <button key={label} className="tab-more-row" type="button" disabled={disabled}
          onClick={() => { setPopup(null); act(); }}>
          <Icon name={icon} size={13} />{label}{checked && <Icon name="check" className="tab-context-check" size={13} />}
        </button>)}
      </div>
    </ShellOverlay>}
  </div></div>;
}
