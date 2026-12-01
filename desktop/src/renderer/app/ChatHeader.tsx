import type { ReactNode } from "react";
import type { BotView } from "../../contract";
import { status, statusText } from "../../contract/bot-status";
import type { WebChrome } from "../app-shared";
import { ChatHeaderViews } from "../ChatHeaderViews";
import type { Client } from "../client";
import { say, shortcutLabel } from "../shortcut-labels";
import { SubBotTitle } from "../rail-parts";
import type { WorkspaceView } from "../store";
import { AttentionChips, BarIcon, EngineDots } from "../TopBar";
import type { TitleBarMode } from "../title-bar";
import type { BuiltinRunner } from "../Plugins";
import type { useApprovalSheet } from "../ApprovalSheet";

export interface ChatHeaderProps {
  client: Client;
  view: WorkspaceView;
  web: WebChrome | undefined;
  bot: BotView | null;
  chat: WorkspaceView["chat"];
  lang: string | null;
  titleMode: TitleBarMode;
  now: number;
  seenFailed: ReadonlySet<string>;
  /** The bot card's trigger ("botling ▾"); `true`: only the ▾, after a sub bot's title. */
  botCardButton: (bare: boolean) => ReactNode;
  /** The span a bottom panel's toggle draws into (null in Botling Web). */
  bottomControlsSlot: ReactNode;
  paneOpen: boolean;
  toggleBrowser: () => void;
  selectBot: (botId: string) => void;
  runBuiltin: BuiltinRunner;
  ask: ReturnType<typeof useApprovalSheet>["ask"];
}

/** The chat header: the bot's title (or a sub bot's, with the way back), its engines and status, the attention chips and the header's buttons and plugin views. */
export function ChatHeader({ client, view, web, bot, chat, lang, titleMode, now, seenFailed, botCardButton, bottomControlsSlot, paneOpen, toggleBrowser, selectBot, runBuiltin,
  ask }: ChatHeaderProps) {
  return (
    <header className="chat-header">
      {web?.headerLead}
      {bot && (bot.parent
        ? <span className="chat-title"><SubBotTitle bot={bot} parent={view.bots.find((candidate) => candidate.id === bot.parent) ?? null} onOpenParent={selectBot} />{botCardButton(true)}</span>
        : <span className="chat-title">{botCardButton(false)}</span>)}
      {bot && bot.heads.length > 0 && <EngineDots heads={bot.heads} lang={lang} />}
      {bot && <span className="chat-status" data-status={status(bot)}>{statusText(bot)}</span>}
      {bot && titleMode === "always" && <span className="topbar-chips"><AttentionChips bot={bot} waitingItems={view.waiting.items.filter((item) => item.botId === bot.id).length} now={now}
        seenFailed={seenFailed} lang={lang} /></span>}
      {bottomControlsSlot}
      {bot && chat && !web && (
        <span className="chat-actions">
          <BarIcon icon="globe" pressed={paneOpen} onClick={toggleBrowser} label={say(view.settings?.effectiveLanguage, "browser.header")}
            title={`${say(view.settings?.effectiveLanguage, "browser.headerHint")} (${shortcutLabel("toggleBrowser")})`} />
          <ChatHeaderViews client={client} views={view.plugins?.chatHeaderViews ?? []} botId={bot.id} onBuiltin={runBuiltin} components={view.components} bots={view.bots} ask={ask} />
        </span>
      )}
    </header>
  );
}
