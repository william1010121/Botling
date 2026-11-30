// T6d: typed stand-ins for the tests of batch D. Builds on `typed-fakes.ts` (read-only there); a name that is private in
// the product class is written here only, so a refactor of the private shape changes this one file.
import type { Bot } from "../../src/core/bot";
import type { CodexItem } from "../../src/core/agent/codex";
import { foreign } from "./typed-fakes";

/** `Bot.workerReported` is `private`: a worker's report as the head stream delivers it. */
export interface BotWorkerReported {
  workerReported(item: Extract<CodexItem, { kind: "workerReport" }>): void;
}
export function botWorkerReported(bot: Bot): BotWorkerReported {
  return foreign<BotWorkerReported>(bot);
}
