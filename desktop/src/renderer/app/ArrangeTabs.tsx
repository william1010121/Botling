import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { CHAT_TAB, TAB_LABEL_MAX } from "../../contract/tab-layout";
import { Icon, isIconName } from "../icons";
import { say } from "../shortcut-labels";
import type { HeaderTab } from "./tab-arrangement";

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

export function ArrangeTabs({ tabs, lang, defaultTab, dragging, renaming, onRename, onSave, onCancel, onVisibility, onDefault, onReset, onDrag, onMove }: {
  tabs: (HeaderTab & { visible: boolean })[];
  lang: Lang;
  defaultTab: string | null;
  dragging: string | undefined;
  renaming: string | null;
  onRename: (key: string) => void;
  onSave: (key: string, text: string | null) => void;
  onCancel: () => void;
  onVisibility: (key: string, shown: boolean) => void;
  onDefault: (key: string) => void;
  onReset: () => void;
  onDrag: (event: PointerEvent<HTMLElement>, key: string) => void;
  onMove: (key: string, direction: -1 | 1) => void;
}) {
  const reset = say(lang, "tabs.resetOrder");
  return <>
    <div className="tab-arrange-title">
      {say(lang, "tabs.arrange")}
      <button type="button" aria-label={reset} title={reset} onClick={onReset}><Icon name="refresh" size={13} /></button>
    </div>
    <div className="tab-arrange-list" data-tab-drag-surface="vertical">
      {tabs.map((tab) => {
        const fixed = tab.key === CHAT_TAB;
        const handle = say(lang, fixed ? "tabs.chatFixed" : "tabs.reorder", { name: tab.title });
        const home = say(lang, defaultTab === tab.key ? "tabs.default" : "tabs.setDefault", { name: tab.title });
        const visibility = say(lang, fixed ? "tabs.chatFixed" : tab.visible ? "tabs.hide" : "tabs.show", { name: tab.title });
        return <div key={tab.key} data-arrange-key={tab.key} data-dragging={dragging === tab.key} className="tab-arrange-row">
          <button type="button" className="tab-arrange-grip" disabled={fixed} aria-label={handle} title={handle}
            onPointerDown={(event) => onDrag(event, tab.key)} onKeyDown={(event) => {
              if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
              event.preventDefault();
              onMove(tab.key, event.key === "ArrowUp" ? -1 : 1);
            }}><Icon name="grip" size={13} /></button>
          {renaming === tab.key ? <RenameTab tab={tab} lang={lang} onSave={(text) => onSave(tab.key, text)} onCancel={onCancel} />
            : <button type="button" className="tab-arrange-name" data-visible={tab.visible} disabled={fixed}
                title={fixed ? tab.title : say(lang, "tabs.renameNamed", { name: tab.title })} onClick={() => onRename(tab.key)}><TabLabel tab={tab} /></button>}
          <button type="button" className="tab-arrange-home" aria-label={home} title={home} aria-pressed={defaultTab === tab.key}
            onClick={() => onDefault(tab.key)}><Icon name="home" size={13} /></button>
          <button type="button" className="tab-arrange-toggle" role="switch" aria-label={visibility} title={visibility} aria-checked={tab.visible}
            disabled={fixed} onClick={() => onVisibility(tab.key, !tab.visible)}><span /></button>
        </div>;
      })}
    </div>
    <p className="tab-more-note">{say(lang, "tabs.arrangeHint")}</p>
  </>;
}
