import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { CHAT_TAB, TAB_LABEL_MAX } from "../../contract/tab-layout";
import { Icon, isIconName } from "../icons";
import { say } from "../shortcut-labels";
import { searchTabs, type HeaderTab } from "./tab-arrangement";

type Lang = Parameters<typeof say>[0];

export function TabLabel({ tab }: { tab: HeaderTab }) {
  return <>{tab.icon && isIconName(tab.icon) && <Icon name={tab.icon} size={13} />}<span className="tab-label-text">{tab.title}</span></>;
}

export function RenameTab({ tab, lang, onSave, onCancel }: {
  tab: HeaderTab; lang: Lang; onSave: (text: string | null) => void; onCancel: () => void;
}) {
  const [text, setText] = useState(tab.title);
  const input = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useLayoutEffect(() => { input.current?.focus(); input.current?.select(); }, []);
  function finish(save: boolean) {
    if (finished.current) return;
    finished.current = true;
    if (save && text.trim() !== tab.title) onSave(text.trim().replace(/[\p{Cc}\u2028\u2029]/gu, "") || null);
    else onCancel();
  }
  return <input ref={input} className="tab-rename" aria-label={say(lang, "tabs.rename")} value={text} maxLength={TAB_LABEL_MAX}
    onChange={(event) => setText(event.currentTarget.value)} onBlur={() => finish(true)} onKeyDown={(event) => {
      if (event.key !== "Escape" && event.key !== "Enter") return;
      event.stopPropagation();
      event.preventDefault();
      finish(event.key === "Enter");
    }} />;
}

type Arranged = HeaderTab & { pinned: boolean };

interface Props {
  tabs: Arranged[];
  overflow: ReadonlySet<string>;
  recent: string[];
  lang: Lang;
  current: string;
  defaultTab: string | null;
  dragging: string | undefined;
  configurable: boolean;
  onOpen: (tab: HeaderTab) => void;
  onSave: (key: string, text: string | null) => void;
  onVisibility: (key: string, shown: boolean) => void;
  onDefault: (key: string) => void;
  onReset: () => void;
  onDrag: (event: PointerEvent<HTMLElement>, key: string) => void;
  onMove: (group: string[], key: string, direction: -1 | 1) => void;
}

export function ArrangeTabs({ tabs, overflow, recent, lang, current, defaultTab, dragging, configurable, onOpen,
  onSave, onVisibility, onDefault, onReset, onDrag, onMove }: Props) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [renaming, setRenaming] = useState<string | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { search.current?.focus({ preventScroll: true }); }, []);
  const reset = say(lang, "tabs.resetOrder");
  const term = query.trim();
  const others = tabs.filter((tab) => !tab.pinned);
  const pinned = tabs.filter((tab) => tab.pinned);
  const index = new Map(tabs.map((tab) => [tab.key, tab]));
  const recents = recent.flatMap((key) => key !== current && index.has(key) ? [index.get(key)!] : []);
  const results = term ? searchTabs(tabs, term) : [...recents, ...others, ...pinned];
  const active = Math.min(cursor, results.length - 1);
  useEffect(() => { list.current?.querySelector("[data-selected=true]")?.scrollIntoView?.({ block: "nearest" }); }, [active, term]);

  function row(tab: Arranged, position: number, group?: Arranged[]) {
    const fixed = tab.key === CHAT_TAB;
    const handle = say(lang, fixed ? "tabs.chatFixed" : "tabs.reorder", { name: tab.title });
    const home = say(lang, defaultTab === tab.key ? "tabs.default" : "tabs.setDefault", { name: tab.title });
    const pin = say(lang, tab.pinned ? "tabs.unpin" : "tabs.pin", { name: tab.title });
    const open = say(lang, "tabs.open", { name: tab.title });
    const arrange = configurable && !!group;
    return <div key={tab.key} data-arrange-key={tab.key} data-dragging={dragging === tab.key} data-selected={position === active}
      data-current={current === tab.key} className="tab-arrange-row">
      {arrange && <button type="button" className="tab-arrange-grip" disabled={fixed} aria-label={handle} title={handle}
        onPointerDown={(event) => onDrag(event, tab.key)} onKeyDown={(event) => {
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          event.preventDefault();
          onMove(group.map((item) => item.key), tab.key, event.key === "ArrowUp" ? -1 : 1);
        }}><Icon name="grip" size={13} /></button>}
      {arrange && !fixed && <button type="button" className="tab-arrange-open" aria-label={open} title={open} onClick={() => onOpen(tab)}>
        <Icon name={tab.icon && isIconName(tab.icon) ? tab.icon : "arrowUpRight"} size={13} />
      </button>}
      {renaming === tab.key ? <RenameTab tab={tab} lang={lang} onSave={(text) => { setRenaming(null); onSave(tab.key, text); }} onCancel={() => setRenaming(null)} />
        : <button type="button" className="tab-arrange-name" title={arrange && !fixed ? say(lang, "tabs.renameNamed", { name: tab.title }) : open}
            onClick={() => arrange && !fixed ? setRenaming(tab.key) : onOpen(tab)}>
          {arrange && !fixed ? <span className="tab-label-text">{tab.title}</span> : <TabLabel tab={tab} />}
        </button>}
      {overflow.has(tab.key) && <span className="tab-arrange-meta">{say(lang, "tabs.doesNotFit")}</span>}
      {configurable && <button type="button" className="tab-arrange-home" aria-label={home} title={home} aria-pressed={defaultTab === tab.key}
        onClick={() => onDefault(tab.key)}><Icon name="home" size={13} /></button>}
      {configurable && <button type="button" className="tab-arrange-pin" title={fixed ? handle : pin} aria-label={fixed ? handle : pin}
        aria-pressed={tab.pinned} disabled={fixed} onClick={() => onVisibility(tab.key, !tab.pinned)}><Icon name="pin" size={13} /></button>}
    </div>;
  }
  function group(kind: "other" | "pinned", entries: Arranged[], offset: number) {
    return <div data-tab-group={kind} className="tab-arrange-group">
      <div className="tab-arrange-title">
        {say(lang, kind === "other" ? "tabs.other" : "tabs.pinned")}
        {kind === "pinned" && configurable && <button type="button" aria-label={reset} title={reset} onClick={onReset}><Icon name="refresh" size={13} /></button>}
      </div>
      {entries.map((tab, index) => row(tab, offset + index, entries))}
    </div>;
  }

  return <>
    <label className="tab-arrange-search">
      <Icon name="search" size={14} />
      <input ref={search} type="search" value={query} placeholder={say(lang, "tabs.search")} aria-label={say(lang, "tabs.search")}
        onChange={(event) => { setQuery(event.currentTarget.value); setCursor(0); }} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === "Enter" && results[active]) {
            event.preventDefault();
            onOpen(results[active]);
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (results.length) setCursor((active + (event.key === "ArrowDown" ? 1 : results.length - 1)) % results.length);
          }
        }} />
    </label>
    <div className="tab-arrange-list" data-tab-drag-surface="vertical" ref={list}>
      {term ? (results.length ? results.map((tab, index) => row(tab, index)) : <p className="tab-more-note">{say(lang, "tabs.noMatches")}</p>) : <>
        {recents.length > 0 && <div className="tab-arrange-recents">
          <div className="tab-arrange-title">{say(lang, "tabs.recent")}</div>
          {recents.map((tab, index) => row(tab, index))}
        </div>}
        {group("other", others, recents.length)}
        {group("pinned", pinned, recents.length + others.length)}
      </>}
    </div>
    {configurable && <p className="tab-more-note">{say(lang, "tabs.arrangeHint")}</p>}
  </>;
}
