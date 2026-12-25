// What a bot answers about a worker that waits (app_wait): whether it is still running, and whose wait may be ended.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Bot } from "../../src/core/bot";
import type { ClaudeWorkers } from "../../src/core/agent/claude-workers";
import { mainProfile } from "../../src/core/store/workspace";
import { botPrompts } from "../../src/core/prompts";
import type { ProcessLedger } from "../../src/core/process/ledger";
import type { WorkerLedgerRecord } from "../../src/core/worker-core/ledger";
import { tempDir } from "../helpers";
import { fake } from "../helpers/typed-fakes";

const bots: Bot[] = [];
afterEach(async () => { for (const bot of bots.splice(0)) await bot.shutdown({ tidy: false }).catch(() => {}); });

const ID = "11111111-2222-3333-4444-555555555555";

/** A Claude bot with one worker that asked to wait for the routine "r1". */
function waiting(change: Partial<WorkerLedgerRecord> = {}) {
  const folder = tempDir("bot-worker-waits"), profile = mainProfile(folder);
  mkdirSync(profile.storeDir, { recursive: true });
  writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine: "claude" }));
  const bot = new Bot({ profile, deferStartup: true, ledger: fake<ProcessLedger>({ record() {}, forget() {} }),
    headConfig(_p, config) { return { ...config, command: "/never-spawn", cwd: folder, allowedTools: [] }; },
    prompts: (engine, heads) => botPrompts({ profile, engine, heads }),
    emit() {}, log() {}, idleMs: 600_000, approvalTimeoutMs: 1000, interruptGraceMs: 10 });
  bots.push(bot);
  bot.subagents.started({ id: ID, description: "job", type: "claude-worker", prompt: "do it", background: true });
  const record = fake<WorkerLedgerRecord>({ id: ID, status: "done", wait: fake<NonNullable<WorkerLedgerRecord["wait"]>>({ routine: "r1" }),
    report: fake<WorkerLedgerRecord["report"]>({ state: "delivered" }), ...change });
  bot.workers.workerViews.set(ID, record);
  return bot;
}

describe("whether a waiting worker is still running", () => {
  it("waits once its run is over and nothing is left to do", () => {
    expect(waiting().workers.waitingWorker("claude", ID, "r1")).toBe("waiting");
  });

  it("counts a pending clean-up as running", () => {
    expect(waiting({ cleanup: "pending" }).workers.waitingWorker("claude", ID, "r1")).toBe("running");
  });
});

describe("ending a worker's wait", () => {
  it("ends it only for the routine the worker waits on", async () => {
    const bot = waiting();
    const stopWorker = vi.fn(async () => true);
    bot.workers.claudeWorkerHost = fake<ClaudeWorkers>({
      listWorkers: () => [fake<ReturnType<ClaudeWorkers["listWorkers"]>[number]>({ id: ID })], stopWorker, close: async () => {},
    });
    await expect(bot.workers.endWorkerWait("claude", ID, "note", "r2")).resolves.toBe(false);
    expect(stopWorker).not.toHaveBeenCalled();
    await expect(bot.workers.endWorkerWait("claude", ID, "note", "r1")).resolves.toBe(true);
    expect(stopWorker).toHaveBeenCalledWith(ID, "note");
  });
});
