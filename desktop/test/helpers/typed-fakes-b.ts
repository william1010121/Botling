// More typed stand-ins for the tests (card T6b); `typed-fakes.ts` is the first file, this one holds what the T6b files needed.
// Same rule: a test file carries no cast to `any`; the one cast that must exist lives here, named for what it fakes.
import { vi } from "vitest";
import type { Bot } from "../../src/core/bot";
import type { StreamItem } from "../../src/core/agent/stream";
import type { ProcessLedger } from "../../src/core/process/ledger";
import type { SubagentBook } from "../../src/core/subagents";
import type { PluginWorld } from "../../src/core/plugins/types";
import type { Core } from "../../src/core/server";
import type { ClaudeHead } from "../../src/core/agent/head";
import type { ProcessTreeAdapter } from "../../src/core/process/tree";
import { fake, foreign } from "./typed-fakes";

/** A stream item as a test writes it by hand: only the fields the code under test reads (a real `result` also carries `error`). */
export function fakeItem(value: { kind: string } & Record<string, unknown>): StreamItem {
  return foreign<StreamItem>(value);
}

/** The process ledger a bot test does not look at: both calls do nothing. */
export function fakeLedger(): ProcessLedger {
  return fake<ProcessLedger>({ record() {}, forget() {} });
}

/** Make `bot.subagents.running` answer with these rows (a worker the test calls active); `mockRestore()` puts the real getter back. */
export function stubRunningSubagents(bot: Bot, rows: Array<{ id: string; background: boolean; status: string }>) {
  return vi.spyOn(bot.subagents, "running", "get").mockReturnValue(foreign<SubagentBook["running"]>(rows));
}

/** What a `Core` built from `CoreOptions` always gives its plugins in `PluginWorld`, where the interface marks the member optional (a world without chats or routines only exists in specs). */
export type CoreWorld = Pick<Required<PluginWorld>, "bots" | "botId" | "routinesList" | "addRoutine" | "send" | "chat" | "ask" | "app">;
export function coreWorld(core: Core): CoreWorld {
  return foreign<CoreWorld>(core.plugins.options.world);
}

/** `ClaudeHead.buffer` is `private`: the stdout characters read but not yet ended by a newline. */
export interface ClaudeHeadInternals {
  buffer: string;
}
export function claudeHeadInternals(head: ClaudeHead): ClaudeHeadInternals {
  return foreign<ClaudeHeadInternals>(head);
}

/** A process-tree adapter whose `spawn` hands the head a fake child; the real interface also has members the head never calls here. */
export function fakeProcessTree(adapter: { platform: string; verified: boolean; spawn: () => { pid: number; child: unknown; terminate: () => Promise<unknown> } }): ProcessTreeAdapter {
  return foreign<ProcessTreeAdapter>(adapter);
}
