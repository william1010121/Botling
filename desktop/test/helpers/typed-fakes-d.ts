// T6d: typed stand-ins for the tests of batch D. Builds on `typed-fakes.ts` (read-only there); a name that is private in
// the product class is written here only, so a refactor of the private shape changes this one file.
import type { Bot } from "../../src/core/bot";
import type { CodexItem, CodexSession } from "../../src/core/agent/codex";
import type { ClaudeWorkers } from "../../src/core/agent/claude-workers";
import type { CodexHead } from "../../src/core/agent/codex-head";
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
