// The Note tab's quick chat (like the in-app browser's full screen bubble): the bot's bubble sits at the bottom right
// of the Note, and clicking it docks the bot's real chat beside the Note, so you can ask while you read or edit it
// without going back to Chat. The dock belongs to one bot's Note: switching to another tab or bot closes it, and
// coming back shows the Note alone again.
import { NOTE_PLUGIN } from "../contract/pilot-note";
import type { BotView } from "../contract";
import { tabChild, tabKey, type MainTab } from "./main-tabs";

/** The first-party plugin whose tab (the Note) offers the docked chat. */
export { NOTE_PLUGIN };

/** Whether a main-area tab offers the bubble and the docked chat: the Note's, and any plugin tab declared with `"chat": "float"`. */
export function dockable(tab: (Pick<MainTab, "plugin"> & Partial<Pick<MainTab, "chat">>) | null | undefined): boolean {
  return tab?.plugin === NOTE_PLUGIN || tab?.chat === "float";
}

/** What the dock is open for: "<bot>/<plugin>/<view>" while a dockable tab shows (not a worker's page); null: no bubble. */
export function dockKey(botId: string | null | undefined, tab: MainTab | null | undefined, watching: boolean): string | null {
  return botId && tab && dockable(tab) && !watching ? `${botId}/${tabKey(tab)}` : null;
}

/** The chat a tab can open in place. The tab's owner still supplies its page context. */
export function dockChatBot(bots: readonly BotView[], owner: string | undefined, tab: MainTab | null, key: string | null): string | null {
  return (key && tabChild(bots, owner, tab)?.id) || owner || null;
}

/** Whether the chat is docked: it was opened for exactly what shows now. */
export function docked(open: string | null, key: string | null): boolean {
  return !!key && open === key;
}

/** The bubble's click: opens the dock for what shows, or closes it. */
export function toggleDock(open: string | null, key: string | null): string | null {
  return key && open !== key ? key : null;
}

/** What the dock state becomes when what shows changes: it stays only while it was opened for that. */
export function keepDock(open: string | null, key: string | null): string | null {
  return docked(open, key) ? open : null;
}

/**
 * botling.openChat(botId, messageId) while that bot shows a tab with the floating chat (`dockKey`): the tab stays and its
 * chat opens over it at the line; otherwise the bot's Chat shows, as openChat always did.
 */
export function jumpInPlace(shownBotId: string | null | undefined, botId: string, key: string | null, messageId: string | undefined): boolean {
  return !!messageId && !!key && shownBotId === botId;
}
