// Card T6a: private members of product classes that tests reach, kept in one place beside typed-fakes.ts (which T6b may
// also extend), so a refactor of the private shape changes this file only.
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
