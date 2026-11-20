// The card shelf under a summary: the <show> cards of the messages the summary covers, as small tiles, so the
// reader does not have to open the originals. This file is the rules only (no DOM); shelf-view.ts draws them.
//
// - Cards come from the covered messages' stored data (what was posted), in chat order; cards that need your
//   decision go first, so "+N more" never hides one.
// - A tile shows the component at its small size (a 1x1 or 2x1 its about.md names), else the whole card scaled down.
// - A snapshot older than `SHELF_STALE_AFTER_MS` is marked, with "See current": a command card draws live in
//   place, any other card leads to its message in the chat.
import { parseSize } from "../../../../Web/src/component-page";
import type { ComponentInfo, DisplayView, MessageView, PinSize } from "../../../../Web/src/types";
import { summaryMessages } from "./sources";
import type { CatchUpView } from "./types";

/** Tiles shown before "+N more". */
export const SHELF_MAX_TILES = 4;
/** A snapshot this old (or older) is marked and offers "See current". */
export const SHELF_STALE_AFTER_MS = 2 * 60 * 60 * 1000;
/** The sizes a tile draws a component at, in the order they are preferred (a whiteboard 1x1, then 2x1). */
export const SHELF_SMALL_SIZES: readonly PinSize[] = ["1x1", "2x1"];

export interface ShelfCard {
  /** Stable key of this card: its message and its place among the message's cards. */
  id: string;
  messageId: string;
  index: number;
  display: DisplayView;
  /** When its message was posted (epoch ms), null when unknown. */
  postedAt: number | null;
  /** Waiting for you: a command card asking for Allow, or a card under a message still waiting for your pick. */
  needsDecision: boolean;
}

/** The cards of the messages `view` covers, in chat order. `postedAt`: message id → epoch ms (the host stamps it). */
export function collectShelfCards(view: CatchUpView, messages: MessageView[], postedAt: Record<string, number> | null | undefined): ShelfCard[] {
  const out: ShelfCard[] = [];
  for (const message of summaryMessages(view, messages)) {
    const displays = message.displays ?? (message.display ? [message.display] : []);
    displays.forEach((display, index) => {
      if (display.status === "empty") return;
      // Ids come from data: "constructor" and "__proto__" must not read a built-in (CS-01).
      const time = postedAt && Object.hasOwn(postedAt, message.id) ? postedAt[message.id] : undefined;
      out.push({
        id: `${message.id}#${index}`, messageId: message.id, index, display,
        postedAt: typeof time === "number" && Number.isFinite(time) ? time : null,
        needsDecision: display.status === "approve" || message.open,
      });
    });
  }
  return out;
}

/** Cards that need your decision first; each group keeps its order. */
export const orderShelf = (cards: ShelfCard[]): ShelfCard[] => [...cards.filter((c) => c.needsDecision), ...cards.filter((c) => !c.needsDecision)];

/** The tiles to draw, and how many "+N more" stands for. */
export function shelfSlice(cards: ShelfCard[], expanded: boolean): { shown: ShelfCard[]; more: number } {
  if (expanded || cards.length <= SHELF_MAX_TILES) return { shown: cards, more: 0 };
  return { shown: cards.slice(0, SHELF_MAX_TILES), more: cards.length - SHELF_MAX_TILES };
}

export type TileMode = { kind: "small"; size: PinSize } | { kind: "scaled" };

/** A component that names a small size (its about.md `Sizes:`) is drawn at it; with none (or no library entry) the whole card is scaled. */
export function tileMode(info: ComponentInfo | undefined): TileMode {
  const named = new Set((info?.sizes ?? []).map(parseSize));
  const size = SHELF_SMALL_SIZES.find((small) => named.has(small));
  return size ? { kind: "small", size } : { kind: "scaled" };
}

/** Whether a snapshot posted at `postedAt` is old at `now`. An unknown time, or one ahead of the clock, is not. */
export const isStale = (postedAt: number | null, now: number): boolean => postedAt != null && now - postedAt >= SHELF_STALE_AFTER_MS;

/** "15:41" for a time today, else with the short date (as the summary's own times). */
export function postedLabel(postedAt: number | null, now: number, language: string): string {
  if (postedAt == null) return "";
  const same = new Date(postedAt).toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(language, same ? { timeStyle: "short" } : { dateStyle: "short", timeStyle: "short" }).format(new Date(postedAt));
}

/** What "See current" does: a card with a command runs again in place; any other has nothing to run, so it leads to the live one. */
export const currentAction = (card: ShelfCard): "refresh" | "jump" => (card.display.command ? "refresh" : "jump");

/** The message in the chat that ↗ and "See current" lead to. */
export const jumpTarget = (card: ShelfCard): string => card.messageId;
