// Card T6a: private members of product classes that tests reach, kept in one place beside typed-fakes.ts (which T6b may
// also extend), so a refactor of the private shape changes this file only.
import type { Conversations, ConversationsDeps } from "../../src/core/conversations";
import type { Core } from "../../src/core/server";
import type { DbBotStore } from "../../src/server/botstore";
import { foreign } from "./typed-fakes";

/** `Core.reconcileAgents` is `private` in the class (a forwarder to `CoreAgents`): re-hand undelivered reports after a restart. */
export interface CoreAgentsInternals {
  reconcileAgents(notify: boolean): void;
}
export function coreAgentsInternals(core: Core): CoreAgentsInternals {
  return foreign<CoreAgentsInternals>(core);
}

/** `DbBotStore.state` is `private`: the messages the store holds, to see whether a row kept its parsed form. */
export interface DbBotStoreInternals {
  state: { messages: Map<string, { parsed?: unknown }> };
}
export function dbBotStoreInternals(store: DbBotStore): DbBotStoreInternals {
  return foreign<DbBotStoreInternals>(store);
}

/** `Conversations.followUps` and `Conversations.deps` are `private`: the pending follow-up wakes and the dependencies the class was built with. */
export interface ConversationsPrivate {
  followUps: Map<string, { depth: number; until: number }>;
  deps: ConversationsDeps;
}
export function conversationsPrivate(conversations: Conversations): ConversationsPrivate {
  return foreign<ConversationsPrivate>(conversations);
}

/** The mocked `WebContents` of editor-host-main.test.ts is destroyed by this flag, which the real type does not have. */
export function markMockContentsDead(contents: object): void {
  Reflect.set(contents, "dead", true);
}
