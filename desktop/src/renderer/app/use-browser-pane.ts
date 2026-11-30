import { useCallback, useEffect, useMemo, useState } from "react";
import type { BotView } from "../../contract";
import type { WebChrome } from "../app-shared";
import { browserStore, useBrowser } from "../browser-state";
import { useFloatMemory } from "../FloatingChat";
import { lastLine } from "../floating-chat";
import type { WorkspaceStore, WorkspaceView } from "../store";

/** The Browser button in the chat header and ⌘⇧B: the in-app browser pane of the bot on screen, shown or hidden. */
export function useToggleBrowser(store: WorkspaceStore, web: WebChrome | undefined) {
  return useCallback(() => {
    const current = store.getView();
    if (web || !current.chat?.botId) return;
    browserStore.toggle(current.chat.botId);
  }, [store, web]);
}

/**
 * The in-app browser pane beside the chat (BrowserPane.tsx): open for this bot once a link opened in it. While it is
 * open the right panel folds to its strip unless you open it again; full screen hides everything else but the pane
 * (and the chat, docked beside it, when you open it from the bot's bubble).
 */
export function useBrowserPane(web: WebChrome | undefined, bot: BotView | null, chat: WorkspaceView["chat"], collapsed: boolean, toggleRight: () => void) {
  const browser = useBrowser();
  const browserState = bot ? browser.states[bot.id] : undefined;
  // The Browser button (⌘⇧B) opens it with no tabs too: an empty new tab with the address bar focused.
  const paneOpen = !web && !!bot && !!browser.open[bot.id];
  const browserFull = paneOpen && browser.full;
  const [miniChat, setMiniChat] = useState(false);
  // The floating chat (FloatingChat.tsx): each place floats the chat over its page, or docks it beside as before.
  const floatMemory = useFloatMemory();
  const browserDocked = browserFull && miniChat && floatMemory.browser.docked;
  const browserFloat = browserFull && miniChat && !floatMemory.browser.docked;
  // The strip's line: the bot's newest line in the chat on screen.
  const chatMessages = chat && bot && chat.botId === bot.id ? chat.messages : null;
  const stripLine = useMemo(() => lastLine(chatMessages ?? []), [chatMessages]);
  const [rightWithPane, setRightWithPane] = useState(false);
  useEffect(() => { if (!paneOpen) { setRightWithPane(false); if (browser.full) browserStore.setFull(false); } }, [paneOpen]);
  useEffect(() => { if (!browserFull) setMiniChat(false); }, [browserFull]);
  const rightFolded = collapsed || (paneOpen && !rightWithPane);
  const toggleRightHere = useCallback(() => {
    if (!paneOpen) { toggleRight(); return; }
    if (rightFolded) { setRightWithPane(true); if (collapsed) toggleRight(); } else setRightWithPane(false);
  }, [paneOpen, rightFolded, collapsed, toggleRight]);
  return { browserState, paneOpen, browserFull, miniChat, setMiniChat, floatMemory, browserDocked, browserFloat, stripLine, rightFolded, toggleRightHere };
}
