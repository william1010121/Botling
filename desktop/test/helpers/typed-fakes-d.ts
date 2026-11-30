// T6d: typed stand-ins for the tests of batch D. Builds on `typed-fakes.ts` (read-only there); a name that is private in
// the product class is written here only, so a refactor of the private shape changes this one file.
import type { Bot } from "../../src/core/bot";
import type { CodexItem, CodexSession } from "../../src/core/agent/codex";
import type { ClaudeWorkers } from "../../src/core/agent/claude-workers";
import type { CodexHead } from "../../src/core/agent/codex-head";
import type { OrchestrationWorld, PluginWorkers } from "../../src/core/orchestration/plugin-workers";
import type { WorkerCore, WorkerLedgerRecord } from "../../src/core/worker-core";
import type { Core } from "../../src/core/server";
import { foreign } from "./typed-fakes";

/** `Bot.workerReported` is `private`: a worker's report as the head stream delivers it. */
export interface BotWorkerReported {
  workerReported(item: Extract<CodexItem, { kind: "workerReport" }>): void;
}
export function botWorkerReported(bot: Bot): BotWorkerReported {
  return foreign<BotWorkerReported>(bot);
}

/** `CodexHead.session` is `private`: the session the head forwards its config to. */
export function codexHeadSession(head: CodexHead): CodexSession {
  return foreign<{ session: CodexSession }>(head).session;
}

/** `ClaudeWorkers.adapter` is `private`: the Claude adapter and the callbacks the bot gave it. */
export interface ClaudeWorkersInternals {
  adapter: { options: { layout?: () => string; coordinatorName?: () => string } };
}
export function claudeWorkersInternals(workers: ClaudeWorkers): ClaudeWorkersInternals {
  return foreign<ClaudeWorkersInternals>(workers);
}

/** `Plugins.requested` is `private`: a plugin's request over the host wire (`workers.start`, ...). */
export function pluginRequest(plugins: Core["plugins"], method: string, params: unknown): Promise<unknown> {
  return foreign<{ requested(method: string, params: unknown): Promise<unknown> }>(plugins).requested(method, params);
}

/** The orchestration world the real core gave its plugins (optional in `PluginWorld`; always set by `Core`). */
export function coreOrchestration(core: Core): OrchestrationWorld {
  return core.plugins.options.world.orchestration!;
}

/** `PluginWorkers.deps` is `private`: the world it asks (a test changes `made` to simulate a world that forgot a bot). */
export function pluginWorkersWorld(workers: PluginWorkers): OrchestrationWorld {
  return foreign<{ deps: { world: OrchestrationWorld } }>(workers).deps.world;
}

/** `BotOptions.workerAdmit` as the bot's `app_handoff` calls it, with loose argument types (a test passes a made-up kind and arguments). */
export type WorkerAdmit = (kind: string, args: Record<string, unknown>, run: () => Promise<unknown>, plugin: string | undefined) => Promise<unknown>;
export function botWorkerAdmit(bot: Bot): WorkerAdmit {
  const options = foreign<{ workerAdmit: WorkerAdmit }>(bot.options);
  return (kind, args, run, plugin) => options.workerAdmit(kind, args, run, plugin);
}

/** `WorkerCore.records` is `private`: the live ledger records by task id (a test marks one needing recovery, or replaces one to invalidate its identity). */
export function workerCoreRecords(core: WorkerCore): Map<string, WorkerLedgerRecord> {
  return foreign<{ records: Map<string, WorkerLedgerRecord> }>(core).records;
}

/** `Bot.prototype.onSubagentItem` is `private`: a test calls it with a partial `this` (the few members it reads). Pass `Bot.prototype` as `proto`. */
export function onSubagentItem(proto: Bot, self: object, event: unknown): void {
  foreign<{ onSubagentItem(this: object, event: unknown): void }>(proto).onSubagentItem.call(self, event);
}
