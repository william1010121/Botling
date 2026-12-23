// `chat.open` to a caller that holds lines already (the phone agent): each line's key, and only the lines it lacks.
import { createHash } from "node:crypto";
import type { ResultOf } from "../../contract";

export const lineKey = (line: unknown): string => createHash("sha256").update(JSON.stringify(line)).digest("base64url").slice(0, 16);

/** The page with `lineKeys` for all of it, in order, and `messages` without those whose key is in `have`. */
export function withoutHeld(chat: ResultOf<"chat.open">, have: string[]): ResultOf<"chat.open"> {
  const held = new Set(have);
  const lineKeys = chat.messages.map(lineKey);
  return { ...chat, lineKeys, messages: chat.messages.filter((_, index) => !held.has(lineKeys[index]!)) };
}
