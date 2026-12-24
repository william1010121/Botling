// `.bot/tickets/T-xx/chat.json`: what ticket mode keeps about a ticket, beside its ticket.json (whose format does not
// change, so a build from before ticket mode still reads the project). Read leniently: unknown fields are skipped, and a
// file that cannot be read counts as none when reading and is never written over.
import { join } from "node:path";
import { z } from "zod";
import { readFile } from "./files";

export const CHAT_NAME = "chat.json";
export const CHAT_LIMIT = 512 * 1024;
export const CHAT_STATES = ["open", "waiting", "done"] as const;
export type ChatState = (typeof CHAT_STATES)[number];
export const CONCLUSION_LIMIT = 200;
export const MESSAGE_KEEP = 1000;

/** A bot's reply filed on the ticket, with the user's line it answers. */
const message = z.object({
  bot: z.string(), reply: z.string(), ask: z.string().optional(), at: z.string(),
  /** What the ticket said before this reply was filed on it (`made`: this reply made it), for taking the filing back. */
  was: z.object({ state: z.enum(["open", "waiting", "done"]), conclusion: z.string().nullable(), made: z.boolean() }).optional(),
  /** The conclusion this reply filed, when it filed one. */
  conclusion: z.string().optional(),
});
/** A ticket merged into this one: its old number, what it had found and which replies were its own. */
const part = z.object({ id: z.string(), title: z.string(), conclusion: z.string().nullable(), state: z.enum(CHAT_STATES), replies: z.array(z.string()),
  /** When it was merged in. */
  at: z.string().optional() });
const chatSchema = z.object({
  version: z.literal(1),
  /** The ticket was made from chat (its ticket.json follows this file's state and conclusion). */
  made: z.boolean().default(false),
  state: z.enum(CHAT_STATES),
  /** `done` here stands for the ticket's 已解, so taking that back takes it back too. */
  solved: z.boolean().optional(),
  conclusion: z.string().nullable(),
  /** When chat last wrote the conclusion: an answer the ticket got later is shown instead. */
  concludedAt: z.string().optional(),
  messages: z.array(message).default([]),
  /** Numbers that led here before (renumbered or merged). */
  aliases: z.array(z.string()).default([]),
  parts: z.array(part).default([]),
  /** The ticket's own work before the first merge: what it was called and had concluded then. */
  own: z.object({ title: z.string(), conclusion: z.string().nullable() }).optional(),
  /** Questions not answered yet, one line each. */
  open: z.array(z.string()).default([]),
  /** Worker tasks started by replies on this ticket: their reports come back to it. */
  tasks: z.array(z.string()).default([]),
});

export type TicketChat = z.infer<typeof chatSchema>;
export type TicketMessage = z.infer<typeof message>;
export type TicketPart = z.infer<typeof part>;

/** The keys in the schema's order, so a chat put back by an undo is the same text. */
export const chatText = (chat: TicketChat) => JSON.stringify(chatSchema.parse(chat), null, 2) + "\n";

export function parseChat(raw: string | null): TicketChat | null {
  if (raw === null) return null;
  try { return chatSchema.parse(JSON.parse(raw)); }
  catch { return null; }
}

/** The chat.json of the ticket folder `dir`. */
export function readChatIn(dir: string, check: () => void) {
  return readFile(join(dir, CHAT_NAME), CHAT_LIMIT, check);
}
