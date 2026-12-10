// Core schemas and implementations for the cards API descriptors.
import { z } from "zod";
import type { CARDS_API } from "../../../contract/plugin-api/cards";
import { str } from "../snapshot";
import { handle, type Handlers } from "./types";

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
const StatesParams = BotParams.extend({
  cards: z.array(z.object({
    card: z.string().min(1).max(110), command: z.string().max(20_000).nullable(), name: str(200), data: z.string().max(1_000_000).optional(),
  })).max(200),
});
const RunParams = BotParams.extend({ card: CardKey, command: z.string().min(1).max(20_000), force: z.boolean() });
const AskParams = BotParams.extend({ card: CardKey, command: z.string().min(1).max(20_000), name: str(200) });
const NotesParams = BotParams.extend({ notes: z.array(z.object({ date: z.number(), line: z.string().max(4_000) })).max(50) });

export const cardsHandlers = {
  "cards.library": handle(BotParams, CardLibrary.nullable(), (world, data) => {
    const answer = world.cards?.library(data.bot);
    if (answer === undefined) throw new Error("Cards are not available here.");
    return answer;
  }),
  "cards.shown": handle(BotParams, z.array(ShownCard).nullable(), (world, data) => {
    const answer = world.cards?.shown(data.bot);
    if (answer === undefined) throw new Error("Cards are not available here.");
    return answer;
  }),
  "cards.states": handle(StatesParams, z.array(CardState).nullable(), (world, data, { plugin }) => world.cards?.states(data.bot, data.cards, plugin.manifest.name) ?? null),
  "cards.run": handle(RunParams, z.boolean(), (world, data, { plugin }) => {
    return world.cards?.run(data.bot, data.card, data.command, data.force, plugin.manifest.name) ?? false;
  }),
  "cards.ask": handle(AskParams, CardAsk.nullable(), (world, data) => world.cards?.ask(data.bot, data.card, data.command, data.name) ?? null),
  "cards.setNotes": handle(NotesParams, z.null(), (world, data, { plugin }) => {
    if (!world.cards?.setNotes(data.bot, data.notes, plugin.manifest.name)) throw new Error("No such bot.");
    return null;
  }),
  "cards.legacyPins": handle(BotParams, z.array(z.unknown()).nullable(), (world, data) => world.cards?.legacyPins(data.bot) ?? null),
} satisfies Handlers<typeof CARDS_API>;
