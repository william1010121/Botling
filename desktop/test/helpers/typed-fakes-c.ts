// More typed stand-ins for the tests of card T6c. Same rule as `typed-fakes.ts` (read-only, owned by T4): a private
// member a test must reach goes through ONE typed accessor here, so a refactor changes one place.
import type { Bot } from "../../src/core/bot";
import type { Conversations } from "../../src/core/conversations";
import type { Event, EventEnvelope } from "../../src/contract";
import type { CoreHarness } from "../core-harness";
import { foreign } from "./typed-fakes";

/** `Bot.alwaysAllowed` is a `private` accessor over its questions book: the permanent allow list (read and set by tests). */
export function botAlwaysAllowed(bot: Bot): string[] {
  return Reflect.get(bot, "alwaysAllowed") as string[];
}
export function setBotAlwaysAllowed(bot: Bot, rules: string[]): void {
  Reflect.set(bot, "alwaysAllowed", rules);
}

/** The events of one type that a `CoreHarness` has collected, typed by that type (`harness.of(type)` keeps the whole `Event` union). */
export function eventsOf<T extends Event["type"]>(harness: CoreHarness, type: T): (EventEnvelope & { event: Extract<Event, { type: T }> })[] {
  return foreign<(EventEnvelope & { event: Extract<Event, { type: T }> })[]>(harness.of(type));
}

/** An event as a test builds it by hand, with a loose payload (overrides merged into a plain object): the one place it becomes the contract's `Event`. */
export function fakeEvent(value: { type: string } & Record<string, unknown>): Event {
  return foreign<Event>(value);
}

/** `Conversations.followUps` is `private`: the chats whose caller is woken again after a call-in, by chat id. */
export function conversationFollowUps(conversations: Conversations): Map<string, { depth: number; until: number }> {
  return Reflect.get(conversations, "followUps") as Map<string, { depth: number; until: number }>;
}
