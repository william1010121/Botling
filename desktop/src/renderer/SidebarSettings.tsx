import { ShellOverlay } from "./ShellOverlay";
// The sidebar's bottom icons (compact chrome): the Settings gear and the ☀ quick settings popover. The popover opens on the plugins'
// blocks (the usage rings), then the engine setup alert and a failed change. "More switches…" shows the value+▾ rows (chat style,
// appearance, title bar: `QuickRow`), developer mode and the plugin pages; with no usage block to show, the rows are there from the start.
// The link to all settings is at the foot. Permissions remain the engine's own.
import { shortcutLabel } from "./shortcut-labels";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { DoctorView, PluginsView, SettingsView } from "../contract";
import { Client, RequestFailed } from "./client";
import type { SettingsSection } from "./Settings";
import { Icon, type IconName } from "./icons";
import { SlotFrame } from "./Plugins";
import { FRAME_ESCAPE } from "./TicketReport";
import { usePluginSettings } from "./settings-feed";
import { chromeWords } from "./chrome-text";
import type { SettingsChange } from "../contract";

/** One quick setting: its label on the left, its current value with ▾ on the right (a native menu opens on click), on a shared two-column grid. */
export function QuickRow<V extends string>({ label, value, options, disabled, onChange }: {
  label: string; value: V; options: readonly { value: V; label: string; icon?: IconName }[]; disabled?: boolean; onChange: (value: V) => void;
}) {
  const current = options.find((option) => option.value === value) ?? options[0]!;
  return (
    <label className="qs-row">
      <span className="qs-label">{label}</span>
      <span className="qs-value">
        {/* An option with an icon shows the icon in the row; the menu that opens still lists the words. Its name is the tooltip of the
            select, which lies over the whole value (opacity 0, 07-compact-chrome.css): a title on the icon itself is never hovered. */}
        {current.icon
          ? <span className="qs-current" aria-hidden="true"><Icon name={current.icon} size={14} /></span>
          : <span className="qs-current" aria-hidden="true">{current.label}</span>}
        <Icon name="chevronDown" size={11} className="qs-caret" />
        <select aria-label={label} title={current.icon ? current.label : undefined} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value as V)}>
          {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </span>
    </label>
  );
}

export function SidebarSettings({ client, settings, plugins, doctor, compact = false, settingsOpen, onOpen, lang = null }: {
  client: Client; settings: SettingsView | null; plugins: PluginsView | null; compact?: boolean;
  doctor?: DoctorView | null; settingsOpen: boolean; onOpen: (section?: SettingsSection) => void;
  lang?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [more, setMore] = useState(false);
  const words = chromeWords(lang ?? settings?.effectiveLanguage);
  const [shown, setShown] = useState(settings);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [position, setPosition] = useState({ left: 12, top: 12 });
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  // The plugins' blocks and page links are what the settings plugin's slots hold (settings-feed.ts), not `plugins.quickSettings`.
  const { pages: pluginPages, quick: quickBlocks } = usePluginSettings();
  useEffect(() => { setShown(settings); }, [settings]);
  useEffect(() => { if (settingsOpen) setOpen(false); }, [settingsOpen]);
  useEffect(() => { if (!open) setMore(false); }, [open]);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const button = trigger.current!.getBoundingClientRect();
      const popup = panel.current!.getBoundingClientRect();
      setPosition({
        left: Math.max(12, Math.min(compact ? button.right + 8 : button.left, window.innerWidth - popup.width - 12)),
        top: Math.max(12, Math.min(button.top - popup.height - 8, window.innerHeight - popup.height - 12)),
      });
    };
    place();
    // Quota loading/error text can change height after the popup is positioned.
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    if (panel.current) observer?.observe(panel.current);
    window.addEventListener("resize", place);
    return () => { observer?.disconnect(); window.removeEventListener("resize", place); };
  }, [open, compact, problem]);
  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLElement>("select:not(:disabled), input:not(:disabled), button")?.focus();
    const outside = (event: PointerEvent) => { if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false); };
    // Pointer events inside the chat iframe do not bubble to the shell.
    // A plugin block's own frame is inside the popover: a press in it (the rings' retry) does not close it.
    const frameFocus = () => { if (document.activeElement instanceof HTMLIFrameElement && !root.current?.contains(document.activeElement)) setOpen(false); };
    const close = () => { setOpen(false); trigger.current?.focus(); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close();
    };
    // From inside a block's frame this page hears no key (main says so), and no event when focus goes on to another frame.
    const watch = setInterval(frameFocus, 250);
    window.addEventListener(FRAME_ESCAPE, close);
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", frameFocus);
    return () => {
      clearInterval(watch); window.removeEventListener(FRAME_ESCAPE, close);
      document.removeEventListener("pointerdown", outside, true); window.removeEventListener("keydown", escape); window.removeEventListener("blur", frameFocus);
    };
  }, [open]);

  const openSection = (section?: SettingsSection) => { setOpen(false); onOpen(section); };
  const change = async (change: SettingsChange) => {
    setSaving(true);
    setProblem(null);
    try {
      setShown(await client.request({ type: "settings.set", change }));
    } catch (failure) {
      setProblem(failure instanceof RequestFailed ? failure.error.message : String((failure as Error)?.message ?? failure));
    } finally { setSaving(false); }
  };
  const developer = (value: boolean) => change({ key: "developerMode", value });

  const attention = doctor?.needsAttention === true;
  // Another plugin's block alone does not fold the rows away: only the usage rings take their place.
  const usage = quickBlocks.some((block) => block.plugin === "botling.usage");
  return (
    <div className={`sidebar-settings${compact ? " compact" : ""}`} ref={root}>
      {!compact && <button type="button" className={`strip-gear settings-gear${settingsOpen ? " on" : ""}`} title={`${words.settings} (${shortcutLabel("settings")})`} aria-label={words.settings}
        aria-pressed={settingsOpen} onClick={() => openSection()}><Icon name="cog" size={15} /></button>}
      <button ref={trigger} type="button" className={`strip-gear${open ? " on" : ""}`} style={{ position: "relative" }} title={words.quickSettings}
        aria-label="Quick settings" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>
        <Icon name="sun" size={15} />
        {attention && <span className="doctor-dot" role="img" aria-label="Claude Code needs attention" style={{ position: "absolute", right: 2, top: 2, width: 7, height: 7, borderRadius: "50%", background: "var(--error)", pointerEvents: "none" }} />}
      </button>
      {open && <ShellOverlay revealImmediately><div ref={panel} id={id} className="sidebar-settings-popover quick-settings" role="dialog" aria-label="Quick settings" style={position}>
        {quickBlocks.length > 0 && <div className="qs-blocks">
          {quickBlocks.map((block) => <SlotFrame key={`${block.plugin}/${block.id}`} client={client} plugin={block.plugin} view={block.id} title={block.title} fontSize={14} />)}
        </div>}
        {(more || !usage) && <>
          <QuickRow label={words.chatStyle} value={shown?.chatStyle ?? "bubble"} disabled={!shown || saving} onChange={(value) => void change({ key: "chatStyle", value })}
            options={[{ value: "bubble", label: words.bubble, icon: "bubble" }, { value: "board", label: words.board, icon: "grid" }]} />
          <QuickRow label={words.appearance} value={shown?.appTheme ?? "dark"} disabled={!shown || saving} onChange={(value) => void change({ key: "appTheme", value })}
            options={[{ value: "dark", label: words.dark }, { value: "light", label: words.light }, { value: "system", label: words.system }]} />
          <QuickRow label={words.titleBar} value={shown?.titleBar ?? "auto"} disabled={!shown || saving} onChange={(value) => void change({ key: "titleBar", value })}
            options={[{ value: "auto", label: words.titleAuto }, { value: "always", label: words.titleAlways }]} />
        </>}
        {attention && <div className="sidebar-settings-links qs-links qs-attention"><button type="button" style={{ color: "var(--error)" }} onClick={() => openSection("setup")}>Claude Code needs attention<span>Engine setup ›</span></button></div>}
        {problem && <p className="settings-problem" role="alert">{problem}</p>}
        {more && <div className="qs-more">
          <label className="sidebar-settings-switch">
            <span>Develop Botling itself</span>
            <input type="checkbox" role="switch" aria-label="Develop Botling itself" checked={shown?.developerMode ?? false} disabled={!shown || saving}
              onChange={(event) => void developer(event.target.checked)} />
          </label>
          <div className="sidebar-settings-links qs-links">
            <button type="button" aria-label="Plugins" onClick={() => openSection("plugins")}><span>Plugins</span><span aria-hidden="true">{plugins ? `${plugins.plugins.filter(plugin => plugin.enabled).length} on` : "›"}</span></button>
            {pluginPages.filter((page) => page.link).map((page) => <button key={`${page.plugin}/${page.id}`} type="button" onClick={() => openSection(`${page.plugin}/${page.id}`)}>{page.link}<span aria-hidden="true">›</span></button>)}
            <button type="button" onClick={() => openSection("developer")}>Developer settings…<span aria-hidden="true">›</span></button>
          </div>
        </div>}
        <div className="qs-foot">
          <button type="button" className="qs-more-toggle" aria-expanded={more} onClick={() => setMore(!more)}>{words.moreSwitches}</button>
          <button type="button" className="all-settings" onClick={() => openSection()}>{words.allSettings}<span aria-hidden="true">{shortcutLabel("settings")}</span></button>
        </div>
      </div></ShellOverlay>}
    </div>
  );
}
