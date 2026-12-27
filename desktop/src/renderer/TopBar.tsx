// The title bar over the chat (compact chrome, part A): a thin strip that is always there, and the full bar that fades in over the chat while
// the pointer is at the top edge (title-bar.ts has the rules). The full bar overlays, it never pushes the chat down; while it is shown it is a shell
// overlay (the chat can be a native view laid over the page, ShellOverlay.tsx). "Always shown" (settings `titleBar`) puts the full bar in the flow.
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { BotView } from "../contract";
import { faceURL } from "./avatars";
import { chromeWords } from "./chrome-text";
import { Icon } from "./icons";
import { ShellOverlay } from "./ShellOverlay";
import { attentionChips, createHoverGate, engineDots, fullBarShown, popoverHeld, type AttentionChip, type HoverGate, type TitleBarMode } from "./title-bar";

/** Focus the keyboard put on something (not the focus a mouse click leaves on a button). */
function focusVisible(el: Element): boolean {
  try { return el.matches(":focus-visible"); } catch { return false; }
}

/** How far the full bar's shadow (07-compact-chrome.css `.topbar-full` box-shadow 0 6px 18px) reaches below it. */
const BAR_SHADOW_PX = 24;

/** The box the shown full bar covers, in page CSS px: the bar and its shadow below (null until it is laid out). */
function coveredBox(element: HTMLElement | null) {
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height + BAR_SHADOW_PX } : null;
}

/** The strip and the full bar. `strip`: what the thin strip shows; `children`: the full bar's controls. */
export function TopBar({ mode, strip, children }: { mode: TitleBarMode; strip: ReactNode; children: ReactNode }) {
  const [hover, setHover] = useState(false);
  const [held, setHeld] = useState(false);
  const [focus, setFocus] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const full = useRef<HTMLDivElement>(null);
  const gate = useRef<HoverGate | null>(null);
  gate.current ??= createHoverGate(setHover);
  useEffect(() => () => gate.current?.cancel(), []);
  // The bar stays while a popover opened from it is open: its trigger says so (`aria-expanded`), whoever draws the popover.
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const read = () => setHeld(popoverHeld(element));
    read();
    const observer = new MutationObserver(read);
    observer.observe(element, { subtree: true, attributes: true, attributeFilter: ["aria-expanded"], childList: true });
    return () => observer.disconnect();
  }, []);
  const always = mode === "always";
  const barArea = () => coveredBox(full.current);
  const open = fullBarShown({ mode, hover, held, focusWithin: focus });
  return (
    <div ref={root} className={`topbar${always ? " always" : ""}`} data-mode={mode} data-open={open ? "1" : "0"}
      onPointerEnter={(event) => { if (event.pointerType !== "touch") gate.current?.enter(); }}
      onPointerLeave={(event) => { if (event.pointerType !== "touch") gate.current?.leave(); }}
      onFocus={(event) => { if (focusVisible(event.target as Element)) setFocus(true); }}
      onBlur={(event) => { if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setFocus(false); }}>
      {!always && <div className="topbar-strip">{strip}</div>}
      {/* No reveal-at-once: the native chat stays on screen until its picture is painted under the bar (editor-host.ts), so a hover never
          blanks the chat; and the bar covers only its own box, so the browser page beside the chat column stays on screen. */}
      <ShellOverlay hover active={!always && open} area={barArea}>
        <div ref={full} className={`topbar-full${always ? " drag" : ""}`}>{children}</div>
      </ShellOverlay>
    </div>
  );
}

const chipText = (chip: AttentionChip, lang: string | null | undefined): string => {
  const words = chromeWords(lang);
  return chip.kind === "waiting" ? words.waitingOnYou : chip.kind === "running" ? words.running(chip.count) : chip.count > 1 ? `${words.failed} ${chip.count}` : words.failed;
};

/** The chips that always show: waiting on you, workers running, failed workers. A click on a worker chip opens the workers list. */
export function AttentionChips({ bot, waitingItems, now, seenFailed, lang, onWorkers }: {
  bot: BotView; waitingItems: number; now: number; seenFailed: ReadonlySet<string>; lang: string | null | undefined; onWorkers?: () => void }) {
  const chips = attentionChips(bot, waitingItems, now, seenFailed);
  if (!chips.length) return null;
  return <>
    {chips.map((chip) => chip.kind === "waiting"
      ? <span key={chip.kind} className="attn-chip" data-kind={chip.kind}>{chipText(chip, lang)}</span>
      : <button key={chip.kind} type="button" className="attn-chip" data-kind={chip.kind} onClick={onWorkers}>{chipText(chip, lang)}</button>)}
  </>;
}

/** The thin strip's content: the bot's face and name, its status, the unread count, then the attention chips. */
export function TitleStrip({ bot, look, statusKey, statusText, waitingItems, now, seenFailed, lang, onWorkers }: {
  bot: BotView; look: "original" | "cute"; statusKey: string; statusText: string; waitingItems: number; now: number; seenFailed: ReadonlySet<string>;
  lang: string | null | undefined; onWorkers?: () => void }) {
  const asleep = bot.phase === "asleep" && !bot.working;
  return <>
    <img className="strip-avatar" src={faceURL(bot, look, { asleep, working: bot.working, waiting: bot.approvals > 0 })} alt="" />
    <span className="strip-name">{bot.name}</span>
    <span className="strip-status" data-status={statusKey}><span className="now-dot" data-status={statusKey} aria-hidden="true" />{statusText}</span>
    {bot.unread > 0 && <span className="strip-count">{chromeWords(lang).unread(bot.unread)}</span>}
    <AttentionChips bot={bot} waitingItems={waitingItems} now={now} seenFailed={seenFailed} lang={lang} onWorkers={onWorkers} />
  </>;
}

/** The engines a bot's heads use, as dots with their names as tooltips (an icon, not "Cl / Cx / Ag"). */
export function EngineDots({ heads, lang }: { heads: BotView["heads"]; lang: string | null | undefined }) {
  const dots = engineDots(heads);
  return (
    <span className="chat-heads" data-heads={heads.join(" ")} title={`${chromeWords(lang).engines}: ${dots.map((dot) => dot.name).join(" & ")}`}>
      {dots.map((dot) => <i key={dot.engine} className="engine-dot" data-engine={dot.engine} title={dot.name} role="img" aria-label={dot.name} />)}
    </span>
  );
}

/** An icon button of the title bar (Browser): the icon with its name as the tooltip. */
export function BarIcon({ icon, label, pressed, title, onClick }: { icon: Parameters<typeof Icon>[0]["name"]; label: string; pressed?: boolean; title?: string; onClick: () => void }) {
  return (
    <button type="button" className={`header-button bar-icon${pressed ? " on" : ""}`} aria-label={label} aria-pressed={pressed} title={title ?? label} onClick={onClick}>
      <Icon name={icon} size={15} />
    </button>
  );
}
