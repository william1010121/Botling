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
/**
 * An object of the ticket view. server.db holds `bot.updated` entries other builds wrote, so a field this build does not
 * know is skipped, never refused (CS-25). It is kept rather than stripped: the frame sends what was parsed, and an entry
 * must stay as it was hashed. The type names only the known fields.
 */
const view = <Shape extends z.ZodRawShape>(shape: Shape) => z.looseObject(shape) as unknown as z.ZodObject<Shape, z.core.$strict>;
/**
 * `report`, `parts[].report` and `filed` came after the first ticket views were stored: the `bot.updated` entries an
 * older build left in server.db have none, and one refused entry stops the whole `srv:` stream. Optional and not
 * defaulted: a sent entry stays as it was hashed. A field added here later must be optional too.
 */
export const TicketItem = view({
  id,
  title: line,
  state: TicketState,
  conclusion: line.nullable(),
  parent: id.nullable(),
  replies,
  /** Tickets merged into this one: what each had found. */
  parts: z.array(view({ id, title: line, conclusion: line.nullable(), replies, report: z.string().max(8_000).nullable().optional() })).max(40),
  open: z.array(line).max(30),
  /** The attached report as a file URL; null without one. */
  report: z.string().max(8_000).nullable().optional(),
  /** This bot's replies whose filing can be taken back (复原) or moved to a ticket of its own; `made`: it made this ticket. */
  filed: z.array(view({ reply: z.string().max(64), made: z.boolean() })).max(40).optional(),
  /** A reply was just filed on it (until the user's next message). */
  fresh: z.literal(true).optional(),
});

/** One row of 在跑: a worker, a registered run, or the step recorded to do after them. Numbers only when a source gave them. */
export const RunningRow = view({
  id: z.string().max(200),
  kind: z.enum(["worker", "run", "next"]),
  state: z.enum(["running", "done", "failed", "stopped", "stalled", "waiting", "unreadable", "approve", "undone"]),
  name: z.string().max(400),
  /** ms since epoch. */
  startedAt: z.number().optional(),
  current: z.number().nullable().optional(),
  total: z.number().nullable().optional(),
  percent: z.number().min(0).max(100).nullable().optional(),
  /** state approve: the host the user has not allowed reading yet. */
  host: z.string().max(400).optional(),
  /** What the row waits for (app_wait), or why it cannot be read. */
  note: z.string().max(400).optional(),
});
export type RunningRow = z.infer<typeof RunningRow>;
/** One matter: one user request and everything started for it. */
export const RunningMatter = view({ matter: z.string().max(300), title: z.string().max(200), rows: z.array(RunningRow).max(60) });
export type RunningMatter = z.infer<typeof RunningMatter>;

export const TicketsView = view({
  items: z.array(TicketItem).max(150),
  /** Where the next message is expected to go; `picked`: the user chose it. */
  target: TicketTarget.nullable(),
  picked: z.boolean(),
  /** Absent: nothing runs. */
  running: z.array(RunningMatter).max(30).optional(),
});
export type TicketsView = z.infer<typeof TicketsView>;

/**
 * A card the pane pins (`tickets.pane` watch answers them): under the run or on the ticket `key` names. `rev` changes when
 * its data does. Never part of a stored view: server.db entries must stay readable by older, strict builds.
 */
export interface PaneCard { key: string; messageId: string; renderId: string; rev: string }
