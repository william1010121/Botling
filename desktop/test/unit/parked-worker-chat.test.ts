// @vitest-environment jsdom
// A worker that registered a wait (app_wait) has ended its run and the app waits on its job: its card in the chat and the
// background-work count say waiting, as the sidebar and panel do, until the wait ends.
import { expect, it } from "vitest";
import type { BotView, RoutineView } from "../../src/contract";
import { MessageView } from "../../src/contract";
import { messageView } from "../../src/core/bot";
import { toSwiftDate, type ChatRecord } from "../../src/core/store/records";
import { readSubagent, SubagentBook } from "../../src/core/subagents";
import { chatState } from "../../src/renderer/payload";

const now = Date.UTC(2026, 11, 24, 9);
const bot: BotView = { id: "B", name: "Main", role: "main", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const wait: RoutineView = {
  id: "R", kind: "recurring", task: "訓練: !c", title: "訓練", schedule: "*/5 * * * *", cron: "*/5 * * * *", timezone: "UTC", status: "pending", next: new Date(now).toISOString(),
  lastRun: null, lastResult: null, wait: { command: "c", state: "waiting", until: new Date(now + 3_600_000).toISOString(), worker: "w1", lastCheck: null },
};
const worker = () => readSubagent({ id: "w1", description: "模型訓練", prompt: "train", type: "claude-worker", status: "completed", background: true, startedAt: 0, endedAt: 1, steps: [] })!;

function draw(row: ReturnType<typeof worker>, routines: RoutineView[], chip: "completed" | "failed" | "running" = "completed") {
  const record: ChatRecord = {
    id: "m", role: "bot", text: "已交給 worker", date: toSwiftDate(now),
    steps: [{ id: "w1", kind: "subagent", tool: "Agent", title: "模型訓練", failed: false, done: true }],
    backgroundTasks: [{ id: "w1", kind: "agent", title: "模型訓練", status: chip, startedAt: toSwiftDate(now - 1000) }],
  };
  const message = MessageView.parse(messageView(record, undefined, new SubagentBook([row])));
  const state = chatState(bot, { botId: bot.id, messages: [message], running: null, live: [], runs: [], heads: null, routines }).state;
  window.ccb.setState(state);
  const card = document.querySelector<HTMLElement>("#messages .subagent-card")!;
  return { card, meta: card.querySelector(".subagent-meta")!.textContent, tasks: state.messages[0]!.tasks?.map((task) => `${task.id}:${task.status}`) ?? [] };
}

it("shows a parked worker as waiting on its card and counts it once", async () => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  document.body.innerHTML = '<main id="scroller"><div id="messages"></div></main><div id="composer-slot"></div>';
  await import("../../../Web/src/main");
  const row = worker();
  row.wait = { routine: "R", label: "訓練", until: toSwiftDate(now + 3_600_000) };

  const parked = draw(row, [wait]);
  expect(parked.card.classList.contains("waiting")).toBe(true);
  expect(parked.meta).toContain("Waiting");
  expect(parked.tasks).toEqual(["routine:R:running"]);

  // Resumed: the run goes on.
  delete row.wait;
  row.status = "running";
  const resumed = draw(row, [], "running");
  expect(resumed.card.classList.contains("running")).toBe(true);
  expect(resumed.tasks).toEqual(["w1:running"]);

  // The wait ended without another run: done, or failed.
  for (const status of ["completed", "failed"] as const) {
    row.status = status;
    const ended = draw(row, [{ ...wait, status: "fired" }], status);
    expect(ended.card.classList.contains(status)).toBe(true);
    expect(ended.tasks).toEqual([`w1:${status}`]);
  }

  // A later run failed while the older wait is still kept: failed on its card and its chip, never waiting.
  row.status = "failed";
  row.wait = { routine: "R", label: "訓練", until: toSwiftDate(now + 3_600_000) };
  const failed = draw(row, [wait], "failed");
  expect(failed.card.classList.contains("failed")).toBe(true);
  expect(failed.tasks).toEqual(["w1:failed", "routine:R:running"]);
});
