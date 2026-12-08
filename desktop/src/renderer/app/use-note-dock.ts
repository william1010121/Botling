import { useCallback, useEffect, useRef, useState } from "react";
import type { BotView } from "../../contract";
import type { WebChrome } from "../app-shared";
import { askChatToQuote, setComposerQuoter } from "../composer-quote";
import { postToChat } from "../editor-surface";
import type { NoteDockNow } from "../app-hooks";
import type { useFloatMemory } from "../FloatingChat";
import type { MainTab } from "../main-tabs";
import { dockChatBot, dockKey, docked as dockShown, keepDock, toggleDock } from "../note-dock";
import { focusComposer } from "../rail-parts";
import { shellOverlayActive } from "../ShellOverlay";

/**
 * The Note tab's strip (note-dock.ts, FloatingChat.tsx): opens this bot's chat floating over the Note, or docked
 * beside it when that was chosen in the panel's header; another tab or bot closes it. `quoteNow` is what a plugin frame's
 * `ccb.composer.insertQuote` reads (the Note's "ask about this block", composer-quote.ts).
 */
export function useNoteDock(
  web: WebChrome | undefined, bot: BotView | null, bots: readonly BotView[], tab: MainTab | null,
  watching: string | null, browserFull: boolean, floatMemory: ReturnType<typeof useFloatMemory>,
) {
  const noteKey = web || browserFull ? null : dockKey(bot?.id, tab, !!watching);
  const [noteDockAt, setNoteDockAt] = useState<string | null>(null);
  const noteOpen = dockShown(noteDockAt, noteKey);
  const noteDocked = noteOpen && floatMemory.note.docked;
  useEffect(() => { setNoteDockAt((open) => keepDock(open, noteKey)); }, [noteKey]);
  const openNoteChat = useCallback((open: boolean) => {
    if (open === noteOpen) return;
    setNoteDockAt((now) => toggleDock(now, noteKey));
  }, [noteOpen, noteKey]);
  const noteArea = useCallback(() => document.querySelector<HTMLElement>(".chat-column .main-tab"), []);
  // A plugin frame's `ccb.composer.insertQuote` (the Note's "ask about this block", composer-quote.ts): the text goes into
  // the bot's input box in the chat page; to focus it while the Note fills the chat column, its floating (or docked) chat
  // opens first.
  const chatBotId = dockChatBot(bots, bot?.id, tab, noteKey);
  const quoteNow = useRef<NoteDockNow>({ botId: chatBotId, noteKey, noteOpen, openNoteChat });
  quoteNow.current = { botId: chatBotId, noteKey, noteOpen, openNoteChat };
  useEffect(() => setComposerQuoter(async (botId, text, focus) => {
    const now = quoteNow.current;
    const opening = focus && !!now.noteKey && now.botId === botId && !now.noteOpen;
    if (opening) now.openNoteChat(true);
    const inserted = await askChatToQuote(postToChat, botId, text, focus);
    // Opening the chat focuses its input box once it has its place; already open, it is focused here.
    if (inserted && focus && !opening) focusComposer();
    return inserted;
  }), []);
  // Open: the input box gets the focus once the chat has its place; Esc (in the app's own page) closes it.
  useEffect(() => {
    if (!noteOpen) return;
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => focusComposer()); });
    const settle = setTimeout(focusComposer, 120);
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || shellOverlayActive()) return;
      event.preventDefault();
      setNoteDockAt(null);
    };
    window.addEventListener("keydown", onKey);
    return () => { cancelAnimationFrame(frame); clearTimeout(settle); window.removeEventListener("keydown", onKey); };
  }, [noteOpen]);
  return { noteKey, noteOpen, noteDocked, openNoteChat, noteArea, quoteNow };
}
