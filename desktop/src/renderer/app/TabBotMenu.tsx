import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import type { BotView, Engine as EngineSchema } from "../../contract";
import type { Client } from "../client";
import { Icon } from "../icons";
import type { MainTab } from "../main-tabs";
import { EngineMark, engineNames } from "../pilot/composer";
import { ShellOverlay } from "../ShellOverlay";

type Engine = z.infer<typeof EngineSchema>;
const engines: Engine[] = ["claude", "codex", "agy"];

export function TabBotMenu({ client, owner, tab, child, chinese, fail }: {
  client: Client; owner: BotView; tab: MainTab; child?: BotView; chinese: boolean; fail: (error: unknown) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const slot = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => {
      if (!(event.target instanceof Node) || !slot.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [open]);
  async function bind(mode: "owner" | "own", engine?: Engine) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      await client.request({ type: "tabs.bind", owner: owner.id, source: { kind: "view", plugin: tab.plugin, view: tab.id },
        mode, engine, requestId: crypto.randomUUID() });
      setOpen(false);
    } catch (error) { fail(error); }
    finally { pending.current = false; setBusy(false); }
  }
  const label = chinese ? "這個分頁的 bot" : "Bot for this tab";
  const active = child?.heads[0];
  return <span ref={slot} className="tab-more-slot" onKeyDown={event => {
    if (event.key === "Escape") { event.stopPropagation(); setOpen(false); }
  }}>
    <button type="button" className="main-tab-more" aria-expanded={open} aria-haspopup="dialog" aria-label={label} title={label}
      onClick={() => setOpen(!open)} disabled={busy}><Icon name="more" size={13} /></button>
    {open && <ShellOverlay><div className="tab-more-menu" role="dialog" aria-label={label}>
      <button type="button" className="tab-more-row" aria-pressed={!child} disabled={busy} onClick={() => void bind("owner")}>
        <Icon name="bubble" size={13} />{chinese ? "共用 Chat bot" : "Use Chat bot"}
      </button>
      <div className="tab-more-item">
        <span>{chinese ? "專屬 bot" : "Dedicated bot"}</span>
        {engines.map(engine => <button type="button" className="tab-more-pin" key={engine} aria-label={engineNames[engine]} title={engineNames[engine]}
          aria-pressed={active === engine} disabled={busy} onClick={() => void bind("own", engine)}><EngineMark engine={engine} /></button>)}
      </div>
    </div></ShellOverlay>}
  </span>;
}
