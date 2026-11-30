// The bot card (compact chrome, part A): the right panel's contents as a popover opened from "botling ▾" in the title bar: the bot's head
// (face, name, engines, status, its settings), what it is doing now, its plugin sections (botling.git's Worktrees with "+ New"), what waits on you
// (the main bot), RESULTS and the settled workers, and "Pin as right panel", which brings the old right column back (RightPanel.tsx keeps all of
// its code). The bot's settings page opens one level in, with Back, as it does in the panel.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { settledRows, type BotView, type ResultView, type SubagentRowView, type WaitingItemView, type WaitingView } from "../contract";
import { faceURL } from "./avatars";
import { chromeWords } from "./chrome-text";
import { botSettingsWords } from "./bot-settings-text";
import { Icon } from "./icons";
import { PANEL_UNAVAILABLE, type PanelBlock } from "./panel-names";
import { usePanelState } from "./panel-slot";
import { panelWaiting, ResultRow, SettledList, WaitingList } from "./RightPanel";
import { ShellOverlay } from "./ShellOverlay";
import { EngineDots } from "./TopBar";

export interface BotCardProps {
  bot: BotView;
  bots: BotView[];
  waiting: WaitingView;
  look: "original" | "cute";
  status: { key: string; text: string };
  results: ResultView[];
  watching: string | null;
  lang: string | null | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (botId: string) => void;
  onIgnore: (item: WaitingItemView) => void;
  onOpenResult: (result: ResultView) => void;
  onOpenSubagent: (row: Pick<SubagentRowView, "id" | "subBot">) => void;
  onUnsettle: (row: SubagentRowView) => void;
  onAgentMenu?: (row: SubagentRowView, at: { x: number; y: number }) => void;
  /** The bot's settings (their page replaces the card's body while `showingSettings`). */
  onSettings: () => void;
  showingSettings: boolean;
  settingsPage?: ReactNode;
  onCloseSettings: () => void;
  /** The plugins' blocks under the Now line (`rightPanel.section` views: Worktrees). */
  pluginSections?: ReactNode;
  /** Pins the contents as the right column; absent (Botling Web, which has no column): no pin button. */
  onPin?: () => void;
}

/**
 * Where the bot's settings open: in the pinned right column (unfolded first when it is folded), or, with no column pinned, in the bot card,
 * opened for it. Called from the Settings sheet's "Open" and the bot card / column slider buttons.
 */
export function openBotSettingsIn(pinned: boolean, collapsed: boolean, act: { unfold: () => void; openCard: () => void; showSettings: () => void }): void {
  if (pinned) { if (collapsed) act.unfold(); } else act.openCard();
  act.showSettings();
}

/** What the card's "RESULTS" row shows: the newest result straight, the rest behind "+N". */
export function resultSplit<T>(results: readonly T[]): { first: T | null; more: T[] } {
  return { first: results[0] ?? null, more: results.slice(1, 12) };
}

/** The trigger in the title bar ("botling ▾") and, while open, the card under it. `children` replace the face and name (a sub bot's title
 * already shows them): the trigger is then named by its label. */
export function BotCardButton(props: BotCardProps & { children?: ReactNode }) {
  const { bot, look, lang, open, onOpenChange, children } = props;
  const box = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const words = chromeWords(lang);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (event.target instanceof Node && !box.current?.contains(event.target)) onOpenChange(false); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onOpenChange(false); trigger.current?.focus(); } };
    // A click inside the chat frame does not bubble to this page: the page losing focus to it closes the card.
    const frameFocus = () => { if (document.activeElement instanceof HTMLIFrameElement) onOpenChange(false); };
    document.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", frameFocus);
    return () => { document.removeEventListener("pointerdown", away, true); window.removeEventListener("keydown", key); window.removeEventListener("blur", frameFocus); };
  }, [open, onOpenChange]);
  const asleep = bot.phase === "asleep" && !bot.working;
  return (
    <span ref={box} className="botcard-anchor">
      <button ref={trigger} type="button" className={`botcard-trigger${open ? " on" : ""}`} aria-haspopup="dialog" aria-expanded={open} title={words.botCard}
        {...(children !== undefined ? { "aria-label": `${bot.name} ${words.botCard}` } : {})} onClick={() => onOpenChange(!open)}>
        {children ?? <>
          <img className="botcard-face" src={faceURL(bot, look, { asleep, working: bot.working, waiting: bot.approvals > 0 })} alt="" />
          <span className="botcard-name">{bot.name}</span>
        </>}
        <Icon name="chevronDown" size={11} className="botcard-caret" />
      </button>
      {open && <ShellOverlay revealImmediately><BotCard {...props} /></ShellOverlay>}
    </span>
  );
}

function ExpandRow({ label, count, children, first }: { label: string; count: number; first?: ReactNode; children: ReactNode }) {
  const [all, setAll] = useState(false);
  return (
    <div className="bc-row bc-block">
      <span className="bc-label">{label}{count > 0 ? ` ${count}` : ""}</span>
      <div className="bc-value">{first}{all && children}</div>
      {count > (first ? 1 : 0) && (
        <button type="button" className="bc-more" aria-expanded={all} aria-label={`${label} ${count}`} onClick={() => setAll(!all)}>
          {first ? `+${count - 1}` : count}<Icon name="chevronDown" size={10} />
        </button>
      )}
    </div>
  );
}

/** The card itself. */
export function BotCard({ bot, bots, waiting, look, status, results, watching, lang, onSelect, onIgnore, onOpenResult, onOpenSubagent, onUnsettle, onAgentMenu, onSettings, showingSettings, settingsPage, onCloseSettings, pluginSections, onPin, onOpenChange }: BotCardProps) {
  const panel = usePanelState();
  const words = chromeWords(lang);
  const asleep = bot.phase === "asleep" && !bot.working;
  const doing = bot.role === "manager" ? waiting.doing[bot.id] : undefined;
  const items = panelWaiting(bot, waiting);
  const settled = settledRows(bot.subagentRows);
  const { first, more } = resultSplit(results);
  const blockOf = (name: PanelBlock): ReactNode => {
    switch (name) {
      case "waiting":
        return items.length > 0 && (
          <div className="bc-row bc-block bc-waiting"><span className="bc-label">{words.waiting} {items.length}</span>
            <div className="bc-value"><WaitingList items={items} bots={bots} look={look} onSelect={(id) => { onOpenChange(false); onSelect(id); }} onIgnore={onIgnore} /></div></div>
        );
      case "results":
        return results.length > 0 && (
          <ExpandRow label={bot.role === "main" ? "Just done" : words.results} count={results.length}
            first={first && <ResultRow key={`${first.label}\u0000${first.url}`} result={first} onOpen={(chosen) => { onOpenChange(false); onOpenResult(chosen); }} />}>
            {more.map((result) => <ResultRow key={`${result.label}\u0000${result.url}`} result={result} onOpen={(chosen) => { onOpenChange(false); onOpenResult(chosen); }} />)}
          </ExpandRow>
        );
      case "settled":
        return settled.length > 0 && (
          <div className="bc-row bc-block bc-settled"><span className="bc-label">Settled {settled.length}</span>
            <div className="bc-value"><SettledList avatar={bot.avatar} botId={bot.id} look={look} rows={settled} watching={watching}
              onOpen={(row) => { onOpenChange(false); onOpenSubagent(row); }} onUnsettle={onUnsettle} onAgentMenu={onAgentMenu} /></div></div>
        );
    }
  };
  if (showingSettings && settingsPage) {
    const settingsWords = botSettingsWords(lang);
    return (
      <div className="botcard" role="dialog" aria-label={`${bot.name} ${words.botCard}`}>
        <div className="bc-head">
          <button type="button" className="panel-back" aria-label={settingsWords.back} onClick={onCloseSettings}><Icon name="chevronLeft" size={14} /></button>
          <span className="bc-name">{settingsWords.heading(bot.name)}</span>
        </div>
        <div className="panel-settings bc-settings">{settingsPage}</div>
      </div>
    );
  }
  return (
    <div className="botcard" role="dialog" aria-label={`${bot.name} ${words.botCard}`}>
      <div className="bc-head">
        <img className="bc-face" src={faceURL(bot, look, { asleep, working: bot.working, waiting: bot.approvals > 0 })} alt="" />
        <span className="bc-name">{bot.name}</span>
        <EngineDots heads={bot.heads} lang={lang} />
        <span className="bc-status" data-status={status.key}><span className="now-dot" data-status={status.key} aria-hidden="true" />{status.text}</span>
        <span className="bot-gap" />
        <button type="button" className="detail-settings" title={words.botSettings} aria-label="Bot settings" onClick={onSettings}><Icon name="sliders" size={15} /></button>
      </div>
      <div className="bc-row bc-now"><span className="bc-label">{words.doing}</span>
        <span className="bc-value">{doing ? doing : bot.working ? status.text : words.nothingUnderWay}</span></div>
      {panel.unavailable ? <p className="panel-unavailable" role="status">{PANEL_UNAVAILABLE}</p> : <>
        {pluginSections}
        {panel.blocks.map((name) => <span key={name} className="bc-block-slot">{blockOf(name)}</span>)}
      </>}
      <div className="bc-foot">
        <button type="button" className="bc-link" onClick={onSettings}><Icon name="sliders" size={12} />{words.fullBotSettings}</button>
        <span className="bot-gap" />
        {onPin && <button type="button" className="bc-link bc-pin" onClick={onPin}><Icon name="sidebarRight" size={12} />{words.pinPanel}</button>}
      </div>
    </div>
  );
}
