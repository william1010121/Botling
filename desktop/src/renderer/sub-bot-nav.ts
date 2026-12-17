// The way between a project bot and its child chats (a /discuss room, a plugin's chat; once sub bots): ⌘[ / ⌘], the face in a child
// chat's title, and "New while you were in X" on the way back. The pure part. (The Sub bots menu, its pins and ⌘⇧S / ⌘⌥1–9 went with
// sub bots on 2026-12-18.)
import type { BotView } from "../contract";

const TINTS = 6;

function tintOf(id: string): number {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % TINTS;
}

/** A child chat's square face: its letter (or its tab's icon) and which of the six tints (styles `.sbn-face[data-tint]`), steady for a bot id. */
export function childChatFace(bot: Pick<BotView, "id" | "name" | "tab">): { initial: string; tint: number; tabIcon?: string } {
  return { initial: bot.name.trim().charAt(0).toUpperCase() || "?", tint: tintOf(bot.id), ...(bot.tab ? { tabIcon: bot.tab.icon ?? "doc" } : {}) };
}

/** The child chat last shown under each project bot (for ⌘]). */
export type LastRooms = Readonly<Record<string, string>>;

/** The rooms after showing `bot`: a child chat becomes its project bot's last one; anything else leaves them as they are. */
export function rememberRoom(last: LastRooms, bot: BotView): LastRooms {
  if (!bot.parent || last[bot.parent] === bot.id) return last;
  return { ...last, [bot.parent]: bot.id };
}

/** ⌘[ (back): from a child chat to its project bot. ⌘] (forward): from a project bot to the child chat last shown. Null: nowhere to go. */
export function roomStep(direction: "back" | "forward", bot: BotView, bots: BotView[], last: LastRooms): string | null {
  if (direction === "back") return bot.parent && bots.some((candidate) => candidate.id === bot.parent) ? bot.parent : null;
  if (bot.parent) return null;
  const target = last[bot.id];
  return target && bots.some((candidate) => candidate.id === target && candidate.parent === bot.id) ? target : null;
}

/** Where you left each project bot for one of its child chats: its newest line then, and that chat's name. */
export type LeaveMarks = Readonly<Record<string, { after: string; name: string }>>;
type Room = { id: string; parent?: string | null; lastId: string | null };

/**
 * The marks after leaving `from` for `to`. Project bot → its child chat: remember its newest line (shown on the way back).
 * Project bot → anywhere else: forget. Between its child chats, or back: kept. Child chat → elsewhere: its project's mark goes.
 */
export function leaveMark(marks: LeaveMarks, from: Room, to: Pick<BotView, "id" | "name" | "parent">): LeaveMarks {
  if (from.id === to.id) return marks;
  if (!from.parent) {
    if (to.parent === from.id && from.lastId) return { ...marks, [from.id]: { after: from.lastId, name: to.name } };
    if (!(from.id in marks)) return marks;
    const { [from.id]: _gone, ...rest } = marks;
    return rest;
  }
  if (to.id === from.parent || to.parent === from.parent || !(from.parent in marks)) return marks;
  const { [from.parent]: _gone, ...rest } = marks;
  return rest;
}

/** "New while you were in Release" over the first line that came after the mark, unless it is your own; else null. */
export function newSinceMark(mark: { after: string; name: string } | undefined, lines: readonly { id: string; role: string }[]): { messageID: string; text: string } | null {
  if (!mark) return null;
  const at = lines.findIndex((line) => line.id === mark.after);
  if (at < 0) return null;
  const first = lines.slice(at + 1).find((line) => line.role !== "user" && line.role !== "divider");
  return first ? { messageID: first.id, text: `New while you were in ${mark.name}` } : null;
}

/** The id of the "New while you were in X" divider line (styled by `.row.divider[data-id^="new-since:"]`). */
export const NEW_SINCE_PREFIX = "new-since:";

/** The chat's lines with that divider put in before its line. */
export function withNewSince<T extends { id: string; role: string }>(lines: T[], mark: { messageID: string; text: string } | null, divider: (id: string, text: string) => T): T[] {
  if (!mark) return lines;
  const at = lines.findIndex((line) => line.id === mark.messageID);
  if (at <= 0) return lines;
  return [...lines.slice(0, at), divider(`${NEW_SINCE_PREFIX}${mark.messageID}`, mark.text), ...lines.slice(at)];
}
