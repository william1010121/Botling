// Ticket mode as chat shows it (BotView.tickets): the project's tickets, with the replies of this bot filed on each.
import { z } from "zod";

export const TICKET_TOOL = "app_tickets";
/** The start of a filing line at the end of a reply still being written, up to the whole tag: hidden until it is filed. */
export const TICKET_LINE_WRITING = /\s*<(?:t|ti|tic|tick|ticke|ticket(?:\s(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^>"'])*>?)?)?\s*$/;
export const TicketTarget = z.string().regex(/^(?:new|T-\d{2,10})$/);
export const TicketState = z.enum(["open", "waiting", "done"]);
const id = z.string().max(16);
const line = z.string().max(400);
const replies = z.array(z.string().max(64)).max(40);
export const TicketItem = z.strictObject({
  id,
  title: line,
  state: TicketState,
  conclusion: line.nullable(),
  parent: id.nullable(),
  replies,
  /** Tickets merged into this one: what each had found. */
  parts: z.array(z.strictObject({ id, title: line, conclusion: line.nullable(), replies })).max(40),
  open: z.array(line).max(30),
});
export const TicketsView = z.strictObject({
  items: z.array(TicketItem).max(150),
  /** Where the next message is expected to go; `picked`: the user chose it. */
  target: TicketTarget.nullable(),
  picked: z.boolean(),
});
export type TicketsView = z.infer<typeof TicketsView>;
