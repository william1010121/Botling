// The handlers of the `cards` area's table methods (contract/plugin-api/cards.ts), run once the request passed the row's params, permission and shipped checks.
import type { CARDS_API } from "../../../contract/plugin-api/cards";
import type { Handlers } from "./types";

export const cardsHandlers: Handlers<typeof CARDS_API> = {
  "cards.library": (world, data) => {
    const answer = world.cards?.library(data.bot);
    if (answer === undefined) throw new Error("Cards are not available here.");
    return answer;
  },
  "cards.shown": (world, data) => {
    const answer = world.cards?.shown(data.bot);
    if (answer === undefined) throw new Error("Cards are not available here.");
    return answer;
  },
  "cards.states": (world, data) => world.cards?.states(data.bot, data.cards) ?? null,
  "cards.run": (world, data) => world.cards?.run(data.bot, data.card, data.command, data.force) ?? false,
  "cards.ask": (world, data) => world.cards?.ask(data.bot, data.card, data.command, data.name) ?? null,
  "cards.setNotes": (world, data) => {
    if (!world.cards?.setNotes(data.bot, data.notes)) throw new Error("No such bot.");
    return null;
  },
  "cards.legacyPins": (world, data) => world.cards?.legacyPins(data.bot) ?? null,
};
