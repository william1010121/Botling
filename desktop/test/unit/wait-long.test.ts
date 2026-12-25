// A worker that has reported while its own background command still runs stays in the pane (core/bot/waiting-rows.ts)
// until the command ends or the worker is stopped. Fake heads and fake timers.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotView } from "../../src/contract";
import { MONITOR_HOLD_MS } from "../../src/core/agent/claude-worker-proc";
import { BotWaits, type WaitsHost } from "../../src/core/bot/waiting-rows";
import { toSwiftDate } from "../../src/core/store/records";
import { chatState } from "../../src/renderer/payload";
import { claudeHarness, type FakeHead } from "../claude-workers-fake";

type Harness = ReturnType<typeof claudeHarness>;
const made: Harness["workers"][] = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => { vi.useRealTimers(); for (const w of made.splice(0)) await w.close(); });
const wait = (ms = 20) => vi.advanceTimersByTimeAsync(ms);

async function open(dir?: string) {
  const h = claudeHarness(dir, { keepAliveFor: () => 600_000 });
  made.push(h.workers);
  const { task_id } = await h.workers.tool("app_handoff", { name: "Batch", instructions: "Run the batch" }) as { task_id: string };
  return { h, task_id, head: h.heads[0]! };
}
const start = (h: Harness, head: FakeHead, id: string, title: string, monitor = false) =>
  h.say(head, { kind: "backgroundStarted", id, description: title, monitor });
const ended = (h: Harness, head: FakeHead, id: string) => h.say(head, { kind: "subagentEnded", id, status: "completed", summary: `${id} done` });

/** The pane's rows over these workers, as the bot reads them. */
function pane(h: Harness, id: string, tasks: object[] = []) {
  const row = () => {
    const r = h.workers.core.get(id);
    return r ? [{ id, title: "Batch", status: r.status === "running" ? "running" : "completed", startedAt: 0 }] : [];
  };
  return new BotWaits({
    records: tasks.length ? [{ id: "reply", backgroundTasks: tasks }] : [], subagentRowBook: { subagentRows: row },
    members: [{ claudeWorkerHost: h.workers, subagents: { get: () => undefined, waitOutputOf: () => undefined, satelliteOf: () => undefined } }],
  } as unknown as WaitsHost);
}
/** The hold's cap runs out: the report goes, the command runs on. */
async function reported() {
  const opened = await open();
  const since = Date.now();
  const file = join(mkdtempSync(join(tmpdir(), "wait-long-")), "out");
  writeFileSync(file, "epoch 1\nepoch 7/10\n");
  start(opened.h, opened.head, "a", "npm run train");
  opened.h.say(opened.head, { kind: "toolResult", id: "a", output: "", launch: { outputFile: file } });
  await wait(60_000);
  start(opened.h, opened.head, "b", "npm run eval");
  opened.h.result(opened.head, "Training; I will report.");
  await wait(MONITOR_HOLD_MS);
  expect(opened.h.reports).toHaveLength(1);
  expect(opened.h.workers.core.get(opened.task_id)!.status).not.toBe("running");
  return { ...opened, since };
}
const timed = async <T>(work: Promise<T>) => { vi.useRealTimers(); try { return await work; } finally { vi.useFakeTimers(); } };

describe("after the report went out", () => {
  it("the worker stays as a waiting row for its oldest command, with its start and newest output", async () => {
    const { h, task_id, since } = await reported();
    // A real read of a real file.
    const rows = await timed(pane(h, task_id).rows());
    expect(rows).toEqual([expect.objectContaining({ id: task_id, kind: "worker", name: "Batch", real: true, startedAt: since,
      on: { type: "command", text: "npm run train" }, output: true, line: "epoch 7/10" })]);
  });

  it("goes on to the next command when one ends, and goes away when the last has", async () => {
    const { h, task_id, head } = await reported();
    ended(h, head, "a");
    await wait();
    expect(await pane(h, task_id).rows(true)).toEqual([expect.objectContaining({ id: task_id, on: { type: "command", text: "npm run eval" } })]);
    ended(h, head, "b");
    await wait();
    expect(await pane(h, task_id).rows(true)).toEqual([]);
  });

  it("goes away when the process ends", async () => {
    const { h, task_id, head } = await reported();
    expect(await pane(h, task_id).rows(true)).toHaveLength(1);
    head.exit(1);
    await wait();
    expect(await pane(h, task_id).rows(true)).toEqual([]);
  });

  it("is listed once beside the bot's own task for it", async () => {
    const { h, task_id } = await reported();
    const task = { id: "t", kind: "command", title: "npm run train", status: "running", startedAt: toSwiftDate(Date.now()), owner: { id: task_id, label: "Batch" } };
    expect((await pane(h, task_id, [task]).rows(true)).map(row => row.id)).toEqual([task_id]);
  });

  it("running again it is one running row, and stopping it takes the row away", async () => {
    const { h, task_id } = await reported();
    expect((await pane(h, task_id).rows(true)).map(row => row.real)).toEqual([true]);
    await h.workers.sendToWorker(task_id, "how is it going");
    await wait();
    expect(h.workers.core.get(task_id)!.status).toBe("running");
    expect((await pane(h, task_id).rows(true)).map(row => row.id)).toEqual([task_id]);
    await h.workers.stopWorker(task_id);
    await wait(5_000);
    expect(await pane(h, task_id).rows(true)).toEqual([]);
  });
});

it("a Monitor left running is said to be a Monitor", async () => {
  const { h, task_id, head } = await open();
  start(h, head, "m", "Watch the deploy", true);
  h.result(head, "Watching.");
  await wait(MONITOR_HOLD_MS);
  expect(await pane(h, task_id).rows(true)).toEqual([expect.objectContaining({ real: true, on: { type: "monitor", text: "Watch the deploy" } })]);
});

it("after a restart an old record (titles only) leaves no row, and says what it said before", async () => {
  const first = await open();
  start(first.h, first.head, "a", "npm run train");
  first.h.result(first.head, "Training.");
  await wait(MONITOR_HOLD_MS);
  expect(first.h.workers.core.get(first.task_id)!.engineData.watched).toEqual({ running: ["npm run train"], ended: [] });
  const second = claudeHarness(first.h.dir, { keepAliveFor: () => 600_000 });
  made.push(second.workers);
  const record = second.workers.core.get(first.task_id)!;
  expect(record.engineData.watched).toBeUndefined();
  expect(record.report.text).toContain("npm run train");
  expect(await pane(second, first.task_id).rows(true)).toEqual([]);
});

it("the chat keeps asking for the rows for a day after a worker ended, since only the answer knows", () => {
  const now = new Date(1_800_000_000_000);
  const row = (endedAt: number | null) => ({ id: "w", title: "w", status: "completed", head: "claude", startedAt: 0, endedAt, unsettledAt: null, settled: false, prompt: "" });
  const bot = (endedAt: number | null) => ({ id: "B", name: "Main", role: "main", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [row(endedAt)] }) as unknown as BotView;
  const chat = { botId: "B", messages: [], running: null, live: [], runs: [], heads: null };
  expect(chatState(bot(now.getTime() - 3_600_000), chat, now).state.waits).toEqual({ rows: 0, real: 0 });
  expect(chatState(bot(now.getTime() - 25 * 3_600_000), chat, now).state.waits).toBeUndefined();
});
