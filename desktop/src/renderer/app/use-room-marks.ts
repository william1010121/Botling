import { useEffect, useRef } from "react";
import type { BotView } from "../../contract";
import { leaveMarks } from "../app-shared";
import { leaveMark, NEW_SINCE_PREFIX, rememberRoom, type LastRooms } from "../sub-bot-nav";
import type { WorkspaceView } from "../store";

/**
 * The room bookkeeping of a change of bot: the last child chat shown under a project bot (for ⌘]) and where you left the chat (for
 * "New while you were in X" on the way back).
 */
export function useRoomMarks(bot: BotView | null, chat: WorkspaceView["chat"], lastRooms: { current: LastRooms }) {
  const previousBot = useRef<{ id: string; parent: string | null } | null>(null);
  // The newest line of the chat on screen, read when you leave it (for "New while you were in X").
  const newestLine = useRef<{ botId: string; id: string | null } | null>(null);
  useEffect(() => {
    const before = previousBot.current;
    previousBot.current = bot ? { id: bot.id, parent: bot.parent ?? null } : null;
    if (!bot) return;
    if (before && before.id !== bot.id) {
      const lastId = newestLine.current?.botId === before.id ? newestLine.current.id : null;
      leaveMarks.current = leaveMark(leaveMarks.current, { id: before.id, parent: before.parent, lastId }, bot);
    }
    lastRooms.current = rememberRoom(lastRooms.current, bot);
  }, [bot?.id]);
  useEffect(() => {
    if (chat) newestLine.current = { botId: chat.botId, id: chat.messages.findLast((message) => !message.id.startsWith(NEW_SINCE_PREFIX))?.id ?? null };
  }, [chat]);
}
