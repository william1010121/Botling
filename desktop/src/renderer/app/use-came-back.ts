import { useEffect, useRef, useState } from "react";
import type { BotView } from "../../contract";
import { leaveMarks } from "../app-shared";
import { flashMs, leaveMark, NEW_SINCE_PREFIX, rememberRoom, type LastRooms } from "../sub-bot-nav";
import type { WorkspaceView } from "../store";

/**
 * Back in a project bot from its sub bot: the Sub bots button rings blue for 600 ms and "⌘] <sub bot>" shows beside it. Also the room
 * bookkeeping of a change of bot: the Sub bots menu closes, the last room under a project bot and where you left the chat (for "New while you were in X").
 */
export function useCameBack(view: WorkspaceView, bot: BotView | null, chat: WorkspaceView["chat"], lastRooms: { current: LastRooms }, setSubBotsOpen: (open: boolean) => void) {
  const [cameBack, setCameBack] = useState<{ botId: string; from: string; flash: boolean } | null>(null);
  const previousBot = useRef<{ id: string; parent: string | null } | null>(null);
  // The newest line of the chat on screen, read when you leave it (for "New while you were in X").
  const newestLine = useRef<{ botId: string; id: string | null } | null>(null);
  useEffect(() => {
    const before = previousBot.current;
    previousBot.current = bot ? { id: bot.id, parent: bot.parent ?? null } : null;
    setSubBotsOpen(false);
    if (!bot) return;
    if (before && before.id !== bot.id) {
      const lastId = newestLine.current?.botId === before.id ? newestLine.current.id : null;
      leaveMarks.current = leaveMark(leaveMarks.current, { id: before.id, parent: before.parent, lastId }, bot);
    }
    lastRooms.current = rememberRoom(lastRooms.current, bot);
    if (before?.parent !== bot.id) { setCameBack(null); return; }
    setCameBack({ botId: bot.id, from: before.id, flash: true });
    // With Reduce motion the ring stays still for 1.2 s instead of 600 ms.
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = setTimeout(() => setCameBack((shown) => (shown?.botId === bot.id ? { ...shown, flash: false } : shown)), flashMs(reduced));
    return () => clearTimeout(timer);
  }, [bot?.id]);
  useEffect(() => {
    if (chat) newestLine.current = { botId: chat.botId, id: chat.messages.findLast((message) => !message.id.startsWith(NEW_SINCE_PREFIX))?.id ?? null };
  }, [chat]);
  const cameFrom = cameBack && cameBack.botId === bot?.id ? view.bots.find((candidate) => candidate.id === cameBack.from && candidate.parent === bot.id) ?? null : null;
  return { cameBack, cameFrom };
}
