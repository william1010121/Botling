import { workflowState } from "./workflow-view";
import { ShellOverlay } from "./ShellOverlay";
// The left column's Phase 4b parts (1.x's SidePanels.swift): a bot's subagent rows under it
// (SubagentRows / SubagentRow: running ones and ones that ended in the last 10 minutes, at most 4
// with "Show N more", each with its settle button), the New bot form (NewBotForm), and a row's menu
// with "Remove bot…" (and, in 2.0, "Remove project…") behind a confirmation (1.x's confirmationDialog).
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type FocusEvent } from "react";
import { LISTED_AT_MOST, listedRows, type AgentTargetView, type BotView, type SubagentRowView } from "../contract";
import { Icon, SubagentMark } from "./icons";
import { SatelliteBadge } from "./satellite-badge";
import { CloseDialogBody } from "./DiscussionDialog";
import { faceURL, type Look } from "./avatars";
import { formatDuration } from "../contract/duration";
import type { peekCard } from "./rail-idle";
import { BUILTIN_BOT_MENU, type BotMenuItemId } from "./bot-menu-items";
import { useBotMenuSource } from "./bot-menu-slot";

/** The clock the column's time-based rows go by: a tick every 30 s (1.x's TimelineView). */
export function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** 1.x's SubagentOwnerMark: the parent's face, with its head identified in either look. */
export function OwnerMark({ head, avatar, botId, look = "original" }: { head: "claude" | "codex" | "agy" | null; avatar: string; botId?: string; look?: Look }) {
  if (!head) return null;
  // At this size the Cute face drops its character badge (avatars.ts), so both looks name the head with a letter.
  return <span className="subagent-owner" title={head === "agy" ? "Antigravity" : head === "codex" ? "Codex" : "Claude"} aria-hidden="true">
    <img src={faceURL({ id: botId, avatar }, look, { engine: head })} alt="" />
    <span className="subagent-owner-badge">{head === "agy" ? "A" : head === "codex" ? "X" : "C"}</span>
  </span>;
}

export function SubagentRows({ bot, bots, nested = false, chat = null, look = "original", now, watching, shownBot = null, onOpen, onSettle, onOpenIn, onSettleIn, onAgentMenu, onSubBotMenu, selection = null, onToggleSelect, onGroup, onCancelSelect }: {
  bot: BotView;
  /** Every bot: a sub bot's row has that sub bot's own subagents listed under it (project bot > sub bot > subagent). */
  bots?: BotView[];
  nested?: boolean;
  /** The bot whose chat is on screen and the subagent watched in it (for a nested bot's own rows). */
  chat?: { botId: string | null; watching: string | null } | null;
  /** Open / settle a row of another bot (a sub bot's own subagent); falls back to onOpen / onSettle. */
  onOpenIn?: (botId: string, row: SubagentRowView) => void;
  onSettleIn?: (botId: string, row: SubagentRowView) => void;
  look?: Look;
  now: number;
  /** The subagent shown in the chat's place, if one of this bot's is. */
  watching: string | null;
  /** The bot whose chat is on screen (a sub bot row is selected when its chat is). */
  shownBot?: string | null;
  onOpen: (row: SubagentRowView) => void;
  onSettle: (row: SubagentRowView) => void;
  /** A row's "⋯" (agentMoves: the row says whether it can move): opens its menu at the button, for the bot whose row it is. */
  onAgentMenu?: (botId: string, row: SubagentRowView, at: { x: number; y: number }) => void;
  /** A sub bot row's "⋯" ("Close sub bot…"), for that sub bot. */
  onSubBotMenu?: (subBotId: string, at: { x: number; y: number }) => void;
  /** "Select several…": the bot whose worker rows are being picked, and the picked ones; rows of that bot show a tick box. */
  selection?: { botId: string; ids: string[] } | null;
  onToggleSelect?: (botId: string, row: SubagentRowView) => void;
  /** "New sub bot with these…" for the picked rows, under a name. */
  onGroup?: (botId: string, name: string) => void;
  onCancelSelect?: () => void;
}) {
  // "Show more" lists every row; per bot, forgotten on restart.
  const [all, setAll] = useState(false);
  const [groupName, setGroupName] = useState("");
  const picking = selection?.botId === bot.id ? selection : null;
  // Sub bots always come first (and are never folded away); "Show more" counts and hides only the worker rows.
  const listed = listedRows(bot.subagentRows, now, null);
  const subBots = listed.filter((row) => row.subBot);
  const workers = listed.filter((row) => !row.subBot);
  const more = Math.max(0, workers.length - LISTED_AT_MOST);
  const rows = [...subBots, ...(all && more > 0 ? workers : workers.slice(0, LISTED_AT_MOST))];
  if (!rows.length) return null;
  return (
    <div className={`subagent-rows${nested ? " nested" : ""}`} data-bot={bot.id}>
      {rows.map((row) => {
        const sub = row.subBot ? bots?.find((candidate) => candidate.id === row.subBot) : undefined;
        return (
        <Fragment key={row.id}>
        <div className={`subagent-row${watching === row.id || (row.subBot && shownBot === row.subBot) ? " selected" : ""}${row.status === "running" ? " running" : ""}${row.subBot ? " sub-bot" : ""}`} data-subagent={row.id} {...(row.subBot ? { "data-sub-bot": row.subBot } : {})}>
          <button type="button" className="subagent-open" title={row.prompt} onClick={() => onOpen(row)}
            aria-label={row.subBot ? `Sub bot of ${bot.name}: ${row.title}` : `Subagent of ${bot.name}${row.head ? ` (${row.head === "agy" ? "Antigravity" : row.head === "codex" ? "Codex" : "Claude"})` : ""}: ${row.title || "Subagent"}, ${row.status}`}>
            <span className="subagent-arrow" aria-hidden="true"><Icon name="turnDownRight" size={11} /></span>
            <OwnerMark head={row.head} avatar={bot.avatar} botId={bot.id} look={look} />
            <span className="subagent-title">{row.title || "Subagent"}</span>
            {row.subBot && <span className="subagent-kind">sub bot</span>}
            {row.host && <span className="subagent-kind subagent-host" title={`It runs on ${row.host.name}; its reports come here`}>on {row.host.name}</span>}
            <SatelliteBadge satellite={row.satellite} className="subagent-sat" />
            {row.waitingForNetwork && <span className="subagent-network">網路中斷</span>}
          </button>
          {row.subBot && onSubBotMenu && <button type="button" className="subagent-more-menu" aria-haspopup="menu" aria-label={`More for the sub bot ${row.title}`} title="More"
            onClick={(event) => { const box = event.currentTarget.getBoundingClientRect(); onSubBotMenu(row.subBot!, { x: box.left, y: box.bottom + 2 }); }}>⋯</button>}
          {!row.subBot && picking && row.agentId && <input type="checkbox" className="subagent-pick" checked={picking.ids.includes(row.id)} aria-label={`Pick ${row.title || "Subagent"}`}
            onChange={() => onToggleSelect?.(bot.id, row)} />}
          {!row.subBot && !picking && row.movable && onAgentMenu && <AgentMenuButton row={row} onMenu={(at) => onAgentMenu(bot.id, row, at)} />}
          {!row.subBot && !picking && <button type="button" className="subagent-settle" onClick={() => onSettle(row)}
            title={row.status === "running" ? "Settle: move to Settled in the right column (it keeps working)" : "Settle: move to Settled in the right column"}
            aria-label={`Settle subagent ${row.title}`}>
            <span className="settle-mark"><SubagentMark status={row.status} /></span>
            <span className={`settle-icon ${row.status}`} aria-hidden="true"><Icon name="clock" size={12} /><SubagentMark status={row.status === "running" ? "completed" : row.status} /></span>
          </button>}
        </div>
        {sub && <SubagentRows bot={sub} bots={bots} nested chat={chat} look={look} now={now} watching={chat?.botId === sub.id ? chat.watching : null} shownBot={shownBot}
          onOpen={(child) => (onOpenIn ?? ((_id, r) => onOpen(r)))(sub.id, child)} onSettle={(child) => (onSettleIn ?? ((_id, r) => onSettle(r)))(sub.id, child)}
          onOpenIn={onOpenIn} onSettleIn={onSettleIn} onAgentMenu={onAgentMenu} onSubBotMenu={onSubBotMenu} selection={selection} onToggleSelect={onToggleSelect} onGroup={onGroup} onCancelSelect={onCancelSelect} />}
        </Fragment>
        );
      })}
      {picking && (
        <form className="subagent-group" aria-label="New sub bot with these" onSubmit={(event) => { event.preventDefault(); if (groupName.trim() && picking.ids.length) onGroup?.(bot.id, groupName.trim()); }}
          onKeyDown={(event) => { if (event.key === "Escape") onCancelSelect?.(); }}>
          <input autoFocus value={groupName} placeholder="Sub bot name" aria-label="Sub bot name" onChange={(event) => setGroupName(event.target.value)} />
          <button type="submit" disabled={!groupName.trim() || !picking.ids.length} title="A new sub bot owns the picked agents; they keep running where they are">New sub bot with these ({picking.ids.length})</button>
          <button type="button" onClick={() => onCancelSelect?.()}>Cancel</button>
        </form>
      )}
      {more > 0 && (
        <button type="button" className="subagent-more" onClick={() => setAll(!all)}
          aria-label={all ? `Show fewer subagents of ${bot.name}` : `Show ${more} more subagents of ${bot.name}`}>
          {all ? "Show less" : `Show ${more} more`}
        </button>
      )}
    </div>
  );
}

/** A bot's sub bots, each one's own sub bots right under it (deeper by one), in the order the bots list has them; never its subagents. */
export function subBotsOf(bot: BotView, bots: BotView[], depth = 0): { bot: BotView; depth: number; owner: BotView }[] {
  if (depth > 8) return [];
  return bots.filter((candidate) => candidate.parent === bot.id && candidate.id !== bot.id)
    .flatMap((sub) => [{ bot: sub, depth, owner: bot }, ...subBotsOf(sub, bots, depth + 1)]);
}

/**
 * The folded column's peek at a face: the bot's name and status (opens it) and its sub bots, if any, as the open
 * column lists them (each opens its chat). It sits beside the face, rendered right after it so Tab reaches it.
 * RailStrip covers the native chat for it (ShellOverlay), once for all faces.
 */
export function StripPeek({ bot, subs, detail, look = "original", top, shown, onOpen, onEnter, onLeave, onDismiss }: {
  bot: BotView; subs: ReturnType<typeof subBotsOf>; detail: string; look?: Look;
  /** The face's top edge, in the window. */
  top: number;
  /** The bot whose chat is on screen (its row is selected). */
  shown: string | null;
  onOpen: (botId: string) => void;
  /** The pointer or the focus came in (keep it open) / went elsewhere (close soon). */
  onEnter: () => void;
  onLeave: () => void;
  /** Escape: close now, focus back on the face. */
  onDismiss: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [y, setY] = useState(top);
  // Kept inside the window: a face near the bottom has its peek moved up.
  useLayoutEffect(() => {
    const height = box.current?.getBoundingClientRect().height ?? 0;
    setY(Math.max(8, Math.min(top, window.innerHeight - 8 - height)));
  }, [top, subs.length]);
  const blur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Node && (event.currentTarget.contains(next) || event.currentTarget.parentElement?.contains(next))) return;
    onLeave();
  };
  return (
    <div ref={box} className="strip-peek" role="group" aria-label={subs.length ? `${bot.name} and its sub bots` : bot.name} style={{ top: y }}
      onMouseEnter={onEnter} onMouseLeave={onLeave} onFocus={onEnter} onBlur={blur}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); onDismiss(); } }}>
      <button type="button" className="strip-peek-name" onClick={() => onOpen(bot.id)} title={`Open ${bot.name}`}>
        <span className="rail-tip-title">{bot.name}</span>
        {detail && <span className="rail-tip-detail">{detail}</span>}
      </button>
      {subs.length > 0 && <div className="subagent-rows">
        {subs.map(({ bot: sub, depth, owner }) => {
          const state = sub.workflow ? workflowState(sub) : null;
          return (
          <div key={sub.id}
            className={`subagent-row sub-bot${!state || state === "running" ? " running" : ""}${sub.id === shown ? " selected" : ""}`}
            style={depth ? { marginLeft: depth * 14 } : undefined}>
            <button type="button" className="subagent-open" data-sub-bot={sub.id} title={sub.job ?? undefined} onClick={() => onOpen(sub.id)}
              aria-label={`Sub bot of ${owner.name}: ${sub.name}`}>
              <span className="subagent-arrow" aria-hidden="true"><Icon name="turnDownRight" size={11} /></span>
              <OwnerMark head={sub.heads[0] ?? "claude"} avatar={owner.avatar} botId={owner.id} look={look} />
              <span className="subagent-title">{sub.name}</span>
              {state === "failed" || state === "unavailable" ? <span className="peek-dot failed" aria-label="Workflow failed" title="Workflow failed" />
                : state === "idle" ? <span className="peek-dot" aria-label="Workflow coordinator idle" title="Workflow coordinator idle" />
                : <span className="subagent-kind">sub bot</span>}
            </button>
          </div>
          );
        })}
      </div>}
    </div>
  );
}

/** A bot of its own: a name and what it is for (1.x's NewBotForm). It then sets up its own routines. */
export function NewBotForm({ onDone, busy }: { onDone: (made: { name: string; job: string } | null) => void; busy: boolean }) {
  const [name, setName] = useState("");
  const [job, setJob] = useState("");
  const canCreate = !!name.trim() && !!job.trim() && !busy;
  return (
    <form className="new-bot" aria-label="New bot" onSubmit={(event) => { event.preventDefault(); if (canCreate) onDone({ name, job }); }}
      onKeyDown={(event) => { if (event.key === "Escape") onDone(null); }}>
      <input className="new-bot-name" placeholder="Name, e.g. Morning news" value={name} autoFocus onChange={(event) => setName(event.target.value)} aria-label="Name" />
      <textarea className="new-bot-job" placeholder="Its job, e.g. every day at 08:00, the top 5 tech stories" rows={2} value={job} onChange={(event) => setJob(event.target.value)} aria-label="Its job"
        onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); if (canCreate) onDone({ name, job }); } }} />
      <div className="new-bot-buttons">
        <button type="button" className="new-bot-cancel" onClick={() => onDone(null)}>Cancel</button>
        <button type="submit" className="new-bot-create" disabled={!canCreate}>Create</button>
      </div>
    </form>
  );
}

/** A row's menu (1.x's contextMenu): "Remove bot…" for a bot of its own, "Remove project…" for a project. */
export function BotMenu({ bot, at, onRemove, onClose, pinned, onTogglePin, onRestart, lang = null, commands = [], onCommand }: { bot: BotView; at: { x: number; y: number }; onRemove: () => void; onClose: () => void; pinned: boolean; onTogglePin: () => void; onRestart: () => void; lang?: string | null;
  /** Plugins' commands for a bot (`contributes.menus["bot/context"]`), run with its id. */
  commands?: { command: string; title: string }[]; onCommand?: (id: string) => void }) {
  useEffect(() => {
    const close = (event: Event) => { if (!(event.target instanceof Element && event.target.closest(".bot-menu"))) onClose(); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", onClose);
    return () => { window.removeEventListener("pointerdown", close, true); window.removeEventListener("keydown", key); window.removeEventListener("blur", onClose); };
  }, [onClose]);
  const source = useBotMenuSource();
  const zh = lang === "zh-Hant";
  // What each of the sidebar's items does here (the slot says which exist and where; the page's state is this menu's props).
  const item = (id: BotMenuItemId) => {
    if (id === "pin") return <button key={id} type="button" role="menuitem" className="bot-menu-item" onClick={onTogglePin}>{pinned ? "Unpin" : "Pin"}</button>;
    if (id === "restart") return <button key={id} type="button" role="menuitem" className="bot-menu-item" onClick={onRestart} title={zh ? "在同一段對話中重新啟動，並載入最新的系統提示詞；正在進行的工作結束後才會生效" : "Starts it again in the same conversation with the current instructions; waits for work in progress to finish"}>{zh ? "重新啟動 Bot" : "Restart bot"}</button>;
    return <button key={id} type="button" role="menuitem" className="bot-menu-item destructive" onClick={onRemove}>{bot.role === "bot" ? "Remove bot…" : "Remove project…"}</button>;
  };
  if (source.state === "unavailable") {
    return <ShellOverlay><div className="bot-menu" role="menu" style={{ left: at.x, top: at.y }}><p className="settings-hint settings-unavailable" role="status">The bot menu is unavailable.</p></div></ShellOverlay>;
  }
  const direct = source.state === "direct";
  const top = direct ? BUILTIN_BOT_MENU.filter((entry) => entry.place === "top").map((entry) => entry.id) : source.top;
  const bottom = direct ? BUILTIN_BOT_MENU.filter((entry) => entry.place === "bottom").map((entry) => entry.id) : source.bottom;
  // The plugins' commands: the slot's rows, or (without the shell) the page's own list of them.
  const rows = direct ? commands : source.rows;
  return (
    <ShellOverlay><div className="bot-menu" role="menu" style={{ left: at.x, top: at.y }}>
      {top.map(item)}
      {onCommand && rows.length > 0 && <>
        <div className="bot-menu-rule" />
        {rows.map((row) => <button key={row.command} type="button" role="menuitem" className="bot-menu-item" onClick={() => onCommand(row.command)}>{row.title}</button>)}
      </>}
      {bottom.length > 0 && <div className="bot-menu-rule" />}
      {bottom.map(item)}
    </div></ShellOverlay>
  );
}

/** "Remove "X"?" (1.x: "It stops at once. Its notes stay in {folder}."). Nothing on disk is deleted. */
export function RemoveDialog({ bot, onRemove, onCancel }: { bot: BotView; onRemove: () => void; onCancel: () => void }) {
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") onCancel(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onCancel]);
  const project = bot.role !== "bot";
  return (
    <ShellOverlay><div className="dialog-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <div className="dialog" role="alertdialog" aria-labelledby="remove-title" aria-describedby="remove-message">
        <h2 id="remove-title">Remove "{bot.name}"?</h2>
        <p id="remove-message">It stops at once. Its notes stay in {bot.folder}.</p>
        <div className="dialog-buttons">
          <button type="button" className="dialog-cancel" onClick={onCancel} autoFocus>Cancel</button>
          <button type="button" className="dialog-destructive" onClick={onRemove}>{project ? "Remove project" : "Remove bot"}</button>
        </div>
      </div>
    </div></ShellOverlay>
  );
}


/** A subagent row's "⋯": its agent menu (only shown when the row says whether it can move, i.e. with agentMoves on). */
export function AgentMenuButton({ row, onMenu }: { row: SubagentRowView; onMenu: (at: { x: number; y: number }) => void }) {
  return <button type="button" className="subagent-more-menu" aria-haspopup="menu" aria-label={`More for ${row.title || "Subagent"}`} title="More"
    onClick={(event) => { const box = event.currentTarget.getBoundingClientRect(); onMenu({ x: box.left, y: box.bottom + 2 }); }}>⋯</button>;
}

export type AgentTargets = { engine: "claude" | "codex" | "agy"; targets: AgentTargetView[] };
export type AgentMoveTo = { kind: "bot"; botId: string } | { kind: "newSubBot"; name: string } | { kind: "back" };

/** A sub bot row's menu: "Close sub bot…" (confirmed first). */
export function SubBotMenu({ name, at, onCloseSubBot, onClose }: { name: string; at: { x: number; y: number }; onCloseSubBot: () => void; onClose: () => void }) {
  useEffect(() => {
    const close = (event: Event) => { if (!(event.target instanceof Element && event.target.closest(".sub-bot-menu"))) onClose(); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", onClose);
    return () => { window.removeEventListener("pointerdown", close, true); window.removeEventListener("keydown", key); window.removeEventListener("blur", onClose); };
  }, [onClose]);
  return (
    <ShellOverlay><div className="bot-menu sub-bot-menu" role="menu" style={{ left: at.x, top: at.y }} aria-label={`${name} menu`}>
      <button type="button" role="menuitem" className="bot-menu-item destructive" onClick={onCloseSubBot}>Close sub bot…</button>
    </div></ShellOverlay>
  );
}

/**
 * "Close "X"?": the agents it owns go back to the bot that runs them (or are stopped when that bot is gone). A /discuss room (`ephemeral`)
 * asks instead whether to keep or delete its files (`DiscussionClose`); `onConfirm(deleteFiles)` then says which.
 */
export function CloseSubBotDialog({ name, onConfirm, onCancel, ephemeral = false, lang = null }: { name: string; onConfirm: (deleteFiles?: boolean) => void; onCancel: () => void; ephemeral?: boolean; lang?: string | null }) {
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") onCancel(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onCancel]);
  return (
    <ShellOverlay><div className="dialog-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <div className="dialog" role="alertdialog" aria-labelledby="close-sub-bot-title" aria-describedby="close-sub-bot-message">
        <CloseDialogBody name={name} ephemeral={ephemeral} lang={lang} onConfirm={onConfirm} onCancel={onCancel} />
      </div>
    </div></ShellOverlay>
  );
}

/**
 * A subagent row's menu (modeled on BotMenu): "Move to…" lists where it can go (`agent.targets`), with why not for the
 * ones it cannot go to, and a name field for a new sub bot. The agent keeps running where it is; only its owner changes
 * (a Claude subagent's work is handed to a new sub bot instead).
 */
export function AgentMenu({ row, at, load, onMove, onClose, onMessage, onStop, onSelectSeveral }: { row: SubagentRowView; at: { x: number; y: number }; load: () => Promise<AgentTargets>; onMove: (to: AgentMoveTo) => void; onClose: () => void;
  /** "Send a message…" / "Stop" (its owner's follow-up and stop) and "Select several…" (then "New sub bot with these…"). */
  onMessage?: (text: string) => void; onStop?: () => void; onSelectSeveral?: () => void }) {
  const [targets, setTargets] = useState<AgentTargets | null>(null);
  const [listing, setListing] = useState(false);
  const [writing, setWriting] = useState(false);
  const [words, setWords] = useState("");
  const [failed, setFailed] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  useEffect(() => {
    const close = (event: Event) => { if (!(event.target instanceof Element && event.target.closest(".agent-menu"))) onClose(); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", onClose);
    return () => { window.removeEventListener("pointerdown", close, true); window.removeEventListener("keydown", key); window.removeEventListener("blur", onClose); };
  }, [onClose]);
  const open = () => {
    setListing(true);
    if (!targets) load().then(setTargets, (error: unknown) => setFailed(error instanceof Error ? error.message : String(error)));
  };
  const cannot = row.movable && !row.movable.ok ? row.movable.reason ?? "It cannot be moved now." : null;
  const fresh = targets?.targets.find((target) => target.kind === "newSubBot");
  return (
    <ShellOverlay><div className="bot-menu agent-menu" role="menu" style={{ left: at.x, top: at.y }} aria-label={`${row.title || "Subagent"} menu`}>
      {!listing && !writing && row.agentId && onMessage && <button type="button" role="menuitem" className="bot-menu-item" title="Words for it: joined into its run while it works, or the start of its next run" onClick={() => setWriting(true)}>Send a message…</button>}
      {!listing && writing && <form className="agent-menu-name agent-menu-message" onSubmit={(event) => { event.preventDefault(); if (words.trim()) onMessage?.(words.trim()); }}>
          <textarea autoFocus rows={3} value={words} placeholder="Your words for it" aria-label="Message for the agent" onChange={(event) => setWords(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); if (words.trim()) onMessage?.(words.trim()); } }} />
          <button type="submit" disabled={!words.trim()}>Send</button>
        </form>}
      {!listing && !writing && row.agentId && onStop && row.status === "running" && <button type="button" role="menuitem" className="bot-menu-item destructive" title="Stops it (its work so far stays; no report is made)" onClick={onStop}>Stop</button>}
      {!listing && !writing && (row.agentId && (onMessage || onStop)) && <div className="bot-menu-rule" />}
      {!listing && !writing && <button type="button" role="menuitem" className="bot-menu-item" disabled={!!cannot} title={cannot ?? "Give it to another bot: it keeps running where it is, and its reports go there"} onClick={open}>Move to…</button>}
      {!listing && !writing && row.agentId && onSelectSeveral && <button type="button" role="menuitem" className="bot-menu-item" disabled={!!cannot} title="Pick several of these rows, then make one new sub bot that owns them all" onClick={onSelectSeveral}>Select several…</button>}
      {!listing && !writing && cannot && <div className="agent-menu-reason">{cannot}</div>}
      {listing && !targets && !failed && <div className="agent-menu-reason">Loading…</div>}
      {listing && failed && <div className="agent-menu-reason">{failed}</div>}
      {listing && targets && <>
        {targets.targets.filter((target) => target.kind !== "newSubBot").map((target) => (
          <button key={`${target.kind}:${target.botId}`} type="button" role="menuitem" className="bot-menu-item agent-target" disabled={!!target.disabled}
            title={target.disabled ?? (target.sameFolder ? target.folder : `Runs in ${target.folder}`)} data-target={target.botId ?? ""}
            onClick={() => onMove(target.kind === "back" ? { kind: "back" } : { kind: "bot", botId: target.botId! })}>
            {target.kind === "back" ? `Back to ${target.name}` : target.name}
            {target.disabled ? <span className="agent-target-why"> — {target.disabled}</span> : !target.sameFolder ? <span className="agent-target-why"> — runs in {target.folder}</span> : null}
          </button>
        ))}
        {fresh && <div className="bot-menu-rule" />}
        {fresh && (!naming
          ? <button type="button" role="menuitem" className="bot-menu-item" disabled={!!fresh.disabled} title={fresh.disabled ?? (fresh.mode === "handoff" ? "Its work is handed over through handoff.md to a new sub bot" : "A new sub bot owns it; it keeps running where it is")} onClick={() => setNaming(true)}>
              New sub bot…{fresh.disabled ? <span className="agent-target-why"> — {fresh.disabled}</span> : null}
            </button>
          : <form className="agent-menu-name" onSubmit={(event) => { event.preventDefault(); if (name.trim()) onMove({ kind: "newSubBot", name: name.trim() }); }}>
              <input autoFocus value={name} placeholder="Sub bot name" aria-label="Sub bot name" onChange={(event) => setName(event.target.value)} />
              <button type="submit" disabled={!name.trim()}>Move</button>
            </form>)}
      </>}
    </div></ShellOverlay>
  );
}

/**
 * A bot's status card beside the left column (opened by hovering its row, see peek-hover.ts): its sub bots, each with its state, what it is
 * doing and how long it has run, a click showing that sub bot's own subagents; the bot's direct subagents in one
 * folded "Agents N" row; and a link to its chat. Subagent rows have no menu and no settle clock (the right panel's
 * Settled keeps those); a sub bot row keeps its "⋯". Nothing here is remembered: every part starts folded.
 * The chat is a native view above the shell, so the card is a shell overlay.
 */
export function PeekCard({ bot, card, anchor, now, focusFirst, onOpenChat, onOpenAgent, onSubBotMenu, onClose, onPointerIn, onPointerOut }: {
  bot: BotView;
  card: ReturnType<typeof peekCard>;
  /** The row's box, in the window: the card sits beside it. */
  anchor: { top: number; right: number };
  now: number;
  /** Opened from the keyboard: the focus goes into the card. */
  focusFirst: boolean;
  /** Open a bot's chat (this bot's, or a sub bot's). */
  onOpenChat: (botId: string) => void;
  /** A subagent row: its read-only view, for the bot whose row it is. */
  onOpenAgent: (botId: string, row: SubagentRowView) => void;
  onSubBotMenu: (subBotId: string, at: { x: number; y: number }) => void;
  /** An outside click, Escape, or the window losing focus; `refocus`: give the focus back to the row. */
  onClose: (refocus: boolean) => void;
  /** The pointer came into the card / left it (it opened on hover: it stays while the pointer is in it). */
  onPointerIn?: () => void;
  onPointerOut?: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [y, setY] = useState(anchor.top);
  const [open, setOpen] = useState<string[]>([]);
  const toggle = (key: string) => setOpen((keys) => (keys.includes(key) ? keys.filter((one) => one !== key) : [...keys, key]));
  // Kept inside the window: a row near the bottom has its card moved up.
  useLayoutEffect(() => {
    const height = box.current?.getBoundingClientRect().height ?? 0;
    setY(Math.max(8, Math.min(anchor.top, window.innerHeight - 8 - height)));
  }, [anchor.top, open.length, card.subBots.length]);
  useEffect(() => { if (focusFirst) box.current?.querySelector<HTMLElement>("button")?.focus(); }, [focusFirst]);
  useEffect(() => {
    // A sub bot's menu or its Close dialog is part of the card's work: clicks there, and the Escape that closes them, leave the card open.
    const busy = () => !!document.querySelector(".sub-bot-menu, .dialog-backdrop");
    const away = (event: Event) => {
      // A bot row is not outside: its hover and focus decide the card, and a click on it only opens its chat.
      if (event.target instanceof Element && event.target.closest(".rail-peek, .sub-bot-menu, .dialog-backdrop, .bot-row-wrap")) return;
      onClose(false);
    };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape" && !busy()) { event.preventDefault(); onClose(true); } };
    const blur = () => { if (!busy()) onClose(false); };
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", blur);
    return () => { window.removeEventListener("pointerdown", away, true); window.removeEventListener("keydown", key); window.removeEventListener("blur", blur); };
  }, [onClose]);
  const subs = card.subBots.length;
  return (
    <ShellOverlay><div ref={box} className="rail-peek" role="dialog" aria-label={`${bot.name} status`} data-bot={bot.id} style={{ top: y, left: anchor.right + 8 }}
      onPointerEnter={onPointerIn}
      // Off to a sub bot's "⋯" menu or its Close dialog: the card stays until that is done.
      onPointerLeave={() => { if (!document.querySelector(".sub-bot-menu, .dialog-backdrop")) onPointerOut?.(); }}>
      <div className="rail-peek-head">
        <span className="rail-peek-name">{bot.name}</span>
        {subs > 0 && <span className="rail-peek-count">{subs} sub bot{subs === 1 ? "" : "s"}</span>}
      </div>
      {card.subBots.map((entry) => {
        const expanded = open.includes(entry.bot.id);
        return (
          <Fragment key={entry.bot.id}>
            <div className={`rail-peek-row${expanded ? " open" : ""}`} data-sub-bot={entry.bot.id}>
              <button type="button" className="rail-peek-open" aria-expanded={expanded} title={entry.doing || undefined}
                aria-label={`Sub bot ${entry.bot.name}: ${entry.state === "waiting" ? "waiting for you" : entry.state}${entry.doing ? `, ${entry.doing}` : ""}`}
                onClick={() => toggle(entry.bot.id)}>
                <span className={`peek-dot ${entry.state}`} aria-hidden="true" />
                <span className="rail-peek-main">
                  <span className="rail-peek-title"><span className="subagent-title">{entry.bot.name}</span><span className="subagent-kind">sub bot</span></span>
                  {entry.doing && <span className={`rail-peek-doing${entry.state === "waiting" ? " waiting" : ""}`}>{entry.doing}</span>}
                </span>
                {entry.elapsedMs !== null && <span className="rail-peek-time">{formatDuration(entry.elapsedMs, { style: "short" })}</span>}
              </button>
              <button type="button" className="subagent-more-menu" aria-haspopup="menu" aria-label={`More for the sub bot ${entry.bot.name}`} title="More"
                onClick={(event) => { const at = event.currentTarget.getBoundingClientRect(); onSubBotMenu(entry.bot.id, { x: at.left, y: at.bottom + 2 }); }}>⋯</button>
            </div>
            {expanded && <div className="rail-peek-agents">
              {entry.agents.map((agent) => <PeekAgent key={agent.id} row={agent} onOpen={() => onOpenAgent(entry.bot.id, agent)} />)}
              {!entry.agents.length && <span className="rail-peek-none">No subagents now</span>}
              <button type="button" className="rail-peek-link" onClick={() => onOpenChat(entry.bot.id)}>Open {entry.bot.name} chat</button>
            </div>}
          </Fragment>
        );
      })}
      {card.agents.length > 0 && <>
        <button type="button" className="rail-peek-group" aria-expanded={open.includes("agents")} onClick={() => toggle("agents")}>
          <span className={`rail-peek-chevron${open.includes("agents") ? " open" : ""}`} aria-hidden="true"><Icon name="chevronLeft" size={11} /></span>
          <span>Agents</span><span className="rail-peek-group-count">{card.agents.length}</span>
        </button>
        {open.includes("agents") && <div className="rail-peek-agents">
          {card.agents.map((agent) => <PeekAgent key={agent.id} row={agent} onOpen={() => onOpenAgent(bot.id, agent)} />)}
        </div>}
      </>}
      <button type="button" className="rail-peek-link" onClick={() => onOpenChat(bot.id)}>Open {bot.name} chat</button>
    </div></ShellOverlay>
  );
}

/** A subagent in the card: its state, title and running/done; a click opens its read-only view. No menu, no settle clock. */
export function PeekAgent({ row, onOpen }: { row: SubagentRowView; onOpen: () => void }) {
  const word = row.status === "completed" ? "done" : row.status;
  return (
    <button type="button" className="rail-peek-agent" data-subagent={row.id} title={row.prompt} onClick={onOpen} aria-label={`Subagent ${row.title || "Subagent"}, ${word}`}>
      <span className={`peek-dot ${row.status === "running" ? "running" : "done"}`} aria-hidden="true" />
      <span className="subagent-title">{row.title || "Subagent"}</span>
      <span className={`rail-peek-state ${row.status === "running" ? "running" : "done"}`}>{word}</span>
    </button>
  );
}
