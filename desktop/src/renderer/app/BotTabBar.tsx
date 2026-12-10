import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { CHAT_TAB, type TabLayout, type TabLayoutEdit } from "../../contract/tab-layout";
import type { BotView } from "../../contract";
import { EngineMark, engineNames } from "../engine-mark";
import { Icon } from "../icons";
import { STORAGE_TAB, tabKey, type MainTab } from "../main-tabs";
import { say } from "../shortcut-labels";
import { ShellOverlay } from "../ShellOverlay";
import { MoreTabs } from "../TabMore";
import { ArrangeTabs, RenameTab, TabLabel } from "./ArrangeTabs";
import { arrangeTabs, moveTab, tabCatalog } from "./tab-arrangement";
import { useTabDrag } from "./use-tab-drag";

type Edit = Omit<TabLayoutEdit, "botId" | "catalog">;
type Popup = { kind: "arrange" } | { kind: "context"; key: string; x: number; y: number };
type Pick = MainTab | typeof STORAGE_TAB | null;

interface Props {
  lang: Parameters<typeof say>[0];
  tabs: MainTab[];
  layout: TabLayout;
  current: string;
  boardTab: MainTab | null;
  desktop: boolean;
  customizable: boolean;
  onChoose: (tab: Pick) => void;
  onEdit: (catalog: string[], edit: Edit) => Promise<void>;
  tabBotMenu: ReactNode;
  tabEngine: (tab: MainTab) => BotView["heads"][number] | undefined;
}

export function BotTabBar({ lang, tabs, layout, current, boardTab, desktop, customizable, onChoose, onEdit, tabBotMenu, tabEngine }: Props) {
  const [popup, setPopup] = useState<Popup | null>(null);
  const [renaming, setRenaming] = useState<{ key: string; panel: boolean } | null>(null);
  const [savingOrder, setSavingOrder] = useState<{ order: string[]; showKey?: string } | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const arrangeButton = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const catalog = tabCatalog(tabs, say(lang, "storage.tab"));
  const catalogKeys = catalog.map((tab) => tab.key);
  const save = (edit: Edit) => onEdit(catalogKeys, edit);
  const drag = useTabDrag((order, key, onBar) => {
    const show = onBar && bar.some((tab) => tab.key === key && !tab.visible);
    saveOrder(order, show ? { tab: key, shown: true } : undefined);
  });
  const { all, bar, more } = arrangeTabs(catalog, layout, drag.preview?.order ?? savingOrder?.order ?? layout.order, current,
    drag.preview?.onBar ? drag.preview.key : savingOrder?.showKey);
  const order = all.map((tab) => tab.key);
  const context = popup?.kind === "context" ? bar.find((tab) => tab.key === popup.key) : undefined;
  const index = context ? bar.indexOf(context) : -1;
  const defaultTab = layout.defaultTab;

  function saveOrder(order: string[], visibility?: Edit["visibility"]) {
    const edit = { order, showKey: visibility?.tab };
    setSavingOrder(edit);
    void save({ order, visibility }).finally(() => setSavingOrder((pending) => pending === edit ? null : pending));
  }
  function step(surface: string[], key: string, direction: -1 | 1, show = false) {
    const to = surface.filter((tab) => tab !== CHAT_TAB).indexOf(key) + direction;
    const next = moveTab(order, surface, key, to);
    if (next !== order) saveOrder(next, show ? { tab: key, shown: true } : undefined);
  }
  function changeVisibility(key: string, shown: boolean, leave = true) {
    void save({ visibility: { tab: key, shown } });
    if (!shown && leave && current === key) onChoose(null);
  }
  function rename(key: string, text: string | null) {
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
    panel.current?.focus();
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

  const arrangeLabel = say(lang, "tabs.arrange");
  return <div className="board-switch" role="group" aria-label="Chat views">
    <div className="tab-track" data-tab-drag-surface="horizontal" onClickCapture={(event) => {
      if (event.detail && drag.suppressClick.current) {
        drag.suppressClick.current = false;
        event.stopPropagation();
      }
    }}>
      {bar.filter((tab) => desktop || tab.key === CHAT_TAB).map((tab) => {
        const fixed = tab.key === CHAT_TAB;
        const engine = tab.pluginTab && tabEngine(tab.pluginTab);
        if (renaming?.key === tab.key && !renaming.panel) return <span className="tab-inline-editor" key={tab.key}>
          <RenameTab tab={tab} lang={lang} onSave={(text) => rename(tab.key, text)} onCancel={() => setRenaming(null)} />
        </span>;
        const variant = tab.pluginTab === boardTab ? " whiteboard-switch" : tab.key === STORAGE_TAB ? " storage-switch" : "";
        return <button key={tab.key} type="button" className={fixed ? undefined : `main-tab-switch${variant}`}
          data-tab={fixed ? undefined : tab.key} data-arrange-key={tab.key} data-dragging={drag.preview?.key === tab.key}
          data-reorderable={customizable && !fixed} aria-pressed={current === tab.key} title={tab.title}
          onPointerDown={customizable ? (event) => drag.start(event, tab.key, order) : undefined}
          onContextMenu={customizable ? (event) => openContext(event, tab.key) : undefined}
          onClick={() => onChoose(tab.key === STORAGE_TAB ? STORAGE_TAB : tab.pluginTab ?? null)}>
          <TabLabel tab={tab} />
          {engine && <span title={engineNames[engine]}><EngineMark engine={engine} size={11} /></span>}
        </button>;
      })}
    </div>
    {tabBotMenu}
    {desktop && more.length > 0 && <MoreTabs tabs={more} pinned={layout.shown} lang={lang}
      onOpen={(tab) => onChoose(tab.key === STORAGE_TAB ? STORAGE_TAB : tab.pluginTab ?? null)} onPin={(tab, shown) => changeVisibility(tab.key, shown, false)} />}
    {customizable && <span className="tab-more-slot">
      <button type="button" className="main-tab-more tab-arrange-trigger" ref={arrangeButton} aria-label={arrangeLabel} title={arrangeLabel}
        aria-haspopup="dialog" aria-expanded={popup?.kind === "arrange"} onClick={(event) => {
          opener.current = event.currentTarget;
          setPopup(popup?.kind === "arrange" ? null : { kind: "arrange" });
        }}><Icon name="more" size={13} /></button>
      {popup?.kind === "arrange" && <ShellOverlay><div className="tab-more-menu tab-arrange-panel" ref={panel} role="dialog" tabIndex={-1} aria-label={arrangeLabel}>
        <ArrangeTabs tabs={all} lang={lang} defaultTab={defaultTab} dragging={drag.preview?.key}
          renaming={renaming?.panel ? renaming.key : null} onRename={(key) => setRenaming({ key, panel: true })}
          onSave={rename} onCancel={() => setRenaming(null)} onVisibility={changeVisibility}
          onDefault={(key) => { if (layout.defaultTab !== key) void save({ defaultTab: key }); }}
          onReset={() => saveOrder(catalogKeys)} onDrag={(event, key) => drag.start(event, key, order)}
          onMove={(key, direction) => step(order, key, direction)} />
      </div></ShellOverlay>}
    </span>}
    {context && popup?.kind === "context" && <ShellOverlay>
      <div className="tab-more-menu tab-context-menu" ref={panel} role="dialog" aria-label={context.title} tabIndex={-1} style={{ left: popup.x, top: popup.y + 6 }}>
        {[
          { label: say(lang, context.visible ? "tabs.hide" : "tabs.pin", { name: context.title }), icon: context.visible ? "eyeSlash" : "pin",
            disabled: context.key === CHAT_TAB, act: () => changeVisibility(context.key, !context.visible) },
          { label: say(lang, "tabs.rename"), icon: "pencil", disabled: context.key === CHAT_TAB,
            act: () => setRenaming({ key: context.key, panel: false }) },
          { label: say(lang, "tabs.defaultAction"), icon: "home", checked: defaultTab === context.key,
            act: () => { if (layout.defaultTab !== context.key) void save({ defaultTab: context.key }); } },
          { label: say(lang, "tabs.left"), icon: "chevronLeft", disabled: index <= 1, act: () => step(bar.map((tab) => tab.key), context.key, -1, !context.visible) },
          { label: say(lang, "tabs.right"), icon: "chevronRight", disabled: index === 0 || index === bar.length - 1,
            act: () => step(bar.map((tab) => tab.key), context.key, 1, !context.visible) },
          { label: say(lang, "tabs.resetOrder"), icon: "refresh", act: () => saveOrder(catalogKeys) },
        ].map(({ label, icon, disabled, checked, act }) => <button key={label} className="tab-more-row" type="button" disabled={disabled}
          onClick={() => { setPopup(null); act(); }}>
          <Icon name={icon} size={13} />{label}{checked && <Icon name="check" className="tab-context-check" size={13} />}
        </button>)}
      </div>
    </ShellOverlay>}
  </div>;
}
