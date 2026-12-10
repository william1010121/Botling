// Open a tab temporarily or keep it in this bot’s tab bar.
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { Lang } from "../../../Web/src/i18n";
import { Icon } from "./icons";
import { TabLabel } from "./app/ArrangeTabs";
import type { HeaderTab } from "./app/tab-arrangement";
import { ShellOverlay } from "./ShellOverlay";
import { say } from "./shortcut-labels";

export function MoreTabs({ tabs, pinned, lang, onOpen, onPin }: {
  tabs: HeaderTab[]; pinned: string[]; lang: Lang | null | undefined; onOpen: (tab: HeaderTab) => void; onPin: (tab: HeaderTab, pinned: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const slot = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => { if (!(event.target instanceof Node && slot.current?.contains(event.target))) setOpen(false); };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [open]);
  const keys = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setOpen(false); } };
  const label = say(lang, "tabs.more");
  return (
    <span className="tab-more-slot" ref={slot} onKeyDown={keys}>
      <button type="button" className="main-tab-more" aria-label={label} title={label} aria-haspopup="true" aria-expanded={open} onClick={() => setOpen(!open)}><Icon name="plus" size={13} /></button>
      {open && (
        <ShellOverlay><div className="tab-more-menu" role="dialog" aria-label={label}>
          {tabs.map((tab) => {
            const key = tab.key;
            const on = pinned.includes(key);
            const pinLabel = say(lang, on ? "tabs.unpin" : "tabs.pin", { name: tab.title });
            return (
              <div key={key} className="tab-more-item">
                <button type="button" className="tab-more-row" data-tab={key} onClick={() => { setOpen(false); onOpen(tab); }}>
                  <TabLabel tab={tab} />
                </button>
                <button type="button" className="tab-more-pin" data-tab={key} aria-pressed={on} aria-label={pinLabel} title={pinLabel} onClick={() => onPin(tab, !on)}><Icon name="pin" size={13} /></button>
              </div>
            );
          })}
          <p className="tab-more-note">{say(lang, "tabs.pinHint")}</p>
        </div></ShellOverlay>
      )}
    </span>
  );
}
