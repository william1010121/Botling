// Private members of product classes (and one page global) that the worker, orchestration and ticket tests reach, each
// behind one named accessor beside typed-fakes.ts, so a change of the private shape changes this file only.
import type { Bot } from "../../src/core/bot";
import type { Turn } from "../../src/core/bot/types";
import type { ClaudeWorkers } from "../../src/core/agent/claude-workers";
import type { Proc } from "../../src/core/agent/claude-worker-proc";
import type { OrchestrationRules } from "../../src/core/orchestration/default-rules";
import type { OrchestrationRulesBook } from "../../src/core/orchestration/plugin-rules";
import type { OrchestrationWorld, PluginWorkers } from "../../src/core/orchestration/plugin-workers";
import type { Core } from "../../src/core/server";
import type { CoreSend } from "../../src/core/server/send";
import type { WorkerCore } from "../../src/core/worker-core";
import { foreign } from "./typed-fakes";

/** The live process record of one Claude worker (`ClaudeWorkers.adapter.procs`); the worker must have one. */
export function claudeProc(workers: ClaudeWorkers, taskId: string): Proc {
  return foreign<{ adapter: { procs: Map<string, Proc> } }>(workers).adapter.procs.get(taskId)!;
}

/** `ClaudeWorkers.adapter.options.rules`: the orchestration rules a worker's launch reads. */
export function claudeAdapterRules(workers: ClaudeWorkers): { rules?: () => OrchestrationRules | undefined } {
  return foreign<{ adapter: { options: { rules?: () => OrchestrationRules | undefined } } }>(workers).adapter.options;
}

/** `CoreSend`'s rules book: `madeRules` is the one built (a test puts its own there), `rulesBook` builds it on first use. */
export function coreSendBooks(send: CoreSend): { madeRules?: unknown; readonly rulesBook: OrchestrationRulesBook } {
  return foreign<{ madeRules?: unknown; readonly rulesBook: OrchestrationRulesBook }>(send);
}

/** `Core.bots` and `Core.coreSend` are `private`. */
export function corePrivates(core: Core): { bots: Map<string, Bot>; coreSend: CoreSend } {
  return foreign<{ bots: Map<string, Bot>; coreSend: CoreSend }>(core);
}

/** `TurnControl.canSteer` is `private`: whether `next` may go into the turn under way. */
export function turnSteering(turns: Bot["turns"]): { canSteer(current: Turn, next: Turn): boolean } {
  return foreign<{ canSteer(current: Turn, next: Turn): boolean }>(turns);
}

/** `WorkerCore.handoffNow` is `private`: the handoff itself, after the admit hook. */
export function workerHandoff(core: WorkerCore): { handoffNow(): Promise<unknown> } {
  return foreign<{ handoffNow(): Promise<unknown> }>(core);
}

/** `PluginWorkers.deps` is `private`: how it tells a plugin, and the world it asks. */
export function pluginWorkersDeps(workers: PluginWorkers): { tell(...args: unknown[]): unknown; world: OrchestrationWorld } {
  return foreign<{ deps: { tell(...args: unknown[]): unknown; world: OrchestrationWorld } }>(workers).deps;
}

/** The message bridge the ticket pages put on `window.webkit`. */
export function webkitBridge(): { postMessage(action: unknown): void } {
  return Reflect.get(window, "webkit").messageHandlers.ccb;
}
