// Typed stand-ins for the tests: the few places where a test must reach a private member or build a partial fake
// of a big interface go through here, so a refactor of the private shape changes ONE file, and a test file carries
// no cast to `any`.
import type { BotProfile } from "../../src/core/store/workspace";
import type { Command } from "../../src/contract";
import type { Client } from "../../src/renderer/client";
import type { Bot } from "../../src/core/bot";
import type { AgentHead, Turn } from "../../src/core/bot/types";
import type { WorkerLedgerRecord } from "../../src/core/worker-core/ledger";
import type { AgyConfig } from "../../src/core/agent/agy";
import type { AgyWorkerHead, AgyWorkers } from "../../src/core/agent/agy-workers";
import type { CodexItem } from "../../src/core/agent/codex";
import type { HeadHandlers } from "../../src/core/agent/head";
import type { Conversations } from "../../src/core/conversations";
import type { Member } from "../../src/core/groups";
import type { Engine } from "../../src/core/heads";
import type { Core } from "../../src/core/server";

/** A partial fake of a big interface. The one place a `Partial<T>` becomes a `T`: the test supplies what the code under test reads. */
export function fake<T extends object>(partial: Partial<T>): T {
  return partial as T;
}

/** The same as `fake`, for a value the real type cannot describe at all (an invalid input on purpose, a foreign shape). */
export function foreign<T>(value: unknown): T {
  return value as T;
}

/** A command as a test builds it by hand: a type string that is not a literal, or a payload a guard must refuse (invalid on purpose, so not a `Command` the schema would let through). */
export function fakeCommand(value: { type: string } & Record<string, unknown>): Command {
  return foreign<Command>(value);
}

/** A renderer `Client` whose `request` answers from the test (a `vi.fn` works too) and whose `onEvent` defaults to a no-op subscription. */
export function fakeClient(
  request: (cmd: { type: string } & Record<string, unknown>) => unknown,
  more: { onEvent?: Client["onEvent"] } = {},
): Client {
  return fake<Client>({ request: foreign<Client["request"]>(request), onEvent: more.onEvent ?? (() => () => {}) });
}

/** React's `act()` warns unless this global is set while a test renders. */
export function setReactActEnvironment(on: boolean): void {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", on);
}

// --- Private members of Core and Bot that tests reach. Keep this list the only place their names are written. ---

/** `Core` members that are `private` in the class: the sub-bot wake note and the set of sub bots already reported. */
export interface CoreInternals {
  subBotNote(profile: BotProfile): string;
  subBotsReported: Set<string>;
}
export function coreInternals(core: Core): CoreInternals {
  return foreign<CoreInternals>(core);
}

/** `Bot` members that are `private` in the class. */
export interface BotInternals {
  workerReport(text: string, workerId?: string): boolean;
  projectWorker(record: WorkerLedgerRecord, atStart?: boolean): void;
  backgroundTurn(head: AgentHead, origin?: "background" | "app"): Turn;
}
/** `Bot.engine` is `readonly`; a test that needs a bot on another engine without a real head of it sets it here. */
export function forceEngine(bot: Bot, engine: Engine): void {
  Reflect.set(bot, "engine", engine);
}

export function botInternals(bot: Bot): BotInternals {
  return foreign<BotInternals>(bot);
}

/** `AgyWorkers.adapter` is `private`; a test that wraps the head factory (to add `offerInsert`) goes through it. */
export interface AgyWorkersInternals {
  adapter: { factory: (config: AgyConfig, handlers: Omit<HeadHandlers, "onItem"> & { onItem(item: CodexItem): void }) => AgyWorkerHead };
}
export function agyWorkersInternals(workers: AgyWorkers): AgyWorkersInternals {
  return foreign<AgyWorkersInternals>(workers);
}

/** `Conversations.resolveMention` is `private`: who an @ names in a chat. */
export type MentionResolution =
  | { kind: "bot" | "elsewhere"; member: Member; written: string }
  | { kind: "ambiguous"; note: string }
  | { kind: "unknown" };
export interface ConversationsInternals {
  resolveMention(text: string, chatId: string): MentionResolution;
}
export function conversationsInternals(conversations: Conversations): ConversationsInternals {
  return foreign<ConversationsInternals>(conversations);
}

/** `Core.reconcileAgents` is `private` in the class (a forwarder to `CoreAgents`): re-hand undelivered reports after a restart. */
export interface CoreAgentsInternals {
  reconcileAgents(notify: boolean): void;
}
export function coreAgentsInternals(core: Core): CoreAgentsInternals {
  return foreign<CoreAgentsInternals>(core);
}
