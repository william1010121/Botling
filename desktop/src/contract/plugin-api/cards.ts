// The `cards` area of the plugin host API's method table (see ../plugin-api-table.ts).
import type { ApiAccess, ApiArea } from "./define";

/** Shared by the table and the host-events gate used by chat.setData. */
export const CARDS_ACCESS = {
  permission: "cards",
  what: "Reading and running a chat's cards",
  shipped: "Only a plugin shipped with Botling may use a chat's cards.",
} satisfies ApiAccess;

export const CARDS_API = {
  "cards.library": CARDS_ACCESS,
  "cards.shown": CARDS_ACCESS,
  "cards.states": CARDS_ACCESS,
  "cards.run": CARDS_ACCESS,
  "cards.ask": CARDS_ACCESS,
  "cards.setNotes": CARDS_ACCESS,
  "cards.legacyPins": CARDS_ACCESS,
} satisfies ApiArea;
