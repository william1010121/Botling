// The `cards` area of the plugin host API's method table (see ../plugin-api-table.ts).
import { z } from "zod";
import { method, str, type ApiAccess } from "./define";

// ── cards.*: what a chat's cards and their commands show, for the plugins that ship with Botling and say so ──
/** The gate of the chat's cards: the `cards.*` rows and `chat.setData` (host-events.ts `cardsAllowed`) check by it, so its words exist once. */
export const CARDS_ACCESS = {
  permission: "cards",
  what: "Reading and running a chat's cards",
  shipped: "Only a plugin shipped with Botling may use a chat's cards.",
} satisfies ApiAccess;

const BotParams = z.object({ plugin: str(214), bot: str(64) });
const CardKey = z.string().min(1).max(110).regex(/^pin\/[A-Za-z0-9-]{1,100}$/);

const CardRunState = z.object({
  status: z.enum(["approve", "idle", "running", "done", "failed"]),
  data: z.string().nullable(), error: z.string().nullable(), ranAt: z.number().nullable(),
});
const CardState = CardRunState.extend({
  folder: z.string(), detail: z.string().nullable(), every: z.number().nullable(),
  images: z.record(z.string(), z.string()), dataImages: z.record(z.string(), z.string()),
  lastRan: z.number().nullable(), run: CardRunState.nullable(),
});
const ShownCard = z.object({
  messageId: z.string(), index: z.number(), name: z.string(),
  command: z.string().nullable(), shownCommand: z.string().nullable(), data: z.string(), author: z.string().nullable(),
});
const CardLibrary = z.object({
  botId: z.string(), names: z.array(z.string()), offered: z.array(z.string()), pinOnly: z.array(z.string()),
  entries: z.record(z.string(), z.object({ command: z.string().nullable(), detail: z.string().nullable(), every: z.number().nullable(), sizes: z.array(z.string()) })),
  readOnly: z.boolean(), folder: z.string(),
});
const CardAsk = z.object({ command: z.string(), folder: z.string(), detail: z.string().nullable(), card: z.string() });

export const CARDS_API = {
  "cards.library": method({ params: BotParams, result: CardLibrary.nullable(), access: CARDS_ACCESS }),
  "cards.shown": method({ params: BotParams, result: z.array(ShownCard).nullable(), access: CARDS_ACCESS }),
  "cards.states": method({
    params: BotParams.extend({
      cards: z.array(z.object({
        card: z.string().min(1).max(110), command: z.string().max(20_000).nullable(), name: str(200), data: z.string().max(1_000_000).optional(),
      })).max(200),
    }),
    result: z.array(CardState).nullable(), access: CARDS_ACCESS,
  }),
  "cards.run": method({ params: BotParams.extend({ card: CardKey, command: z.string().min(1).max(20_000), force: z.boolean() }), result: z.boolean(), access: CARDS_ACCESS }),
  "cards.ask": method({ params: BotParams.extend({ card: CardKey, command: z.string().min(1).max(20_000), name: str(200) }), result: CardAsk.nullable(), access: CARDS_ACCESS }),
  "cards.setNotes": method({
    params: BotParams.extend({ notes: z.array(z.object({ date: z.number(), line: z.string().max(4_000) })).max(50) }),
    result: z.null(), access: CARDS_ACCESS,
  }),
  "cards.legacyPins": method({ params: BotParams, result: z.array(z.unknown()).nullable(), access: CARDS_ACCESS }),
} as const;
