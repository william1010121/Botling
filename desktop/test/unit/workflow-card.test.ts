// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { workflowCard } from "../../../Web/src/workflow-card";
import { workflowCardFixtures } from "../../../Web/src/workflow-card-fixtures";
import { workflowCardView } from "../../src/renderer/workflow-view";
import type { BotView } from "../../src/contract";
import { workflowGoal } from "../../src/contract/workflow";

it("distinguishes busy, waiting, idle and failed coordinators and renders a removed coordinator's snapshot", () => {
  const record = { name: "Compare", subBotId: "child" };
  const coordinator: Partial<BotView> = { id: "child", parent: "parent", workflow: { startedAt: 1 }, approvals: 0, working: true, subagentRows: [] };
  const view = (change: Partial<BotView> = {}) => workflowCardView(record, "Compare results", 1, "parent", [{ ...coordinator, ...change } as BotView]);
  expect(view().state).toBe("running");
  expect(view({ approvals: 1 }).state).toBe("waiting");
  expect(view({ workflowProgress: { waiting: true, latest: "A question" } })).toMatchObject({ state: "waiting", latest: "A question" });
  expect(view({ working: false, phase: "asleep" }).state).toBe("idle");
  expect(view({ workflow: { startedAt: 1, endedAt: 2, outcome: "failed" } }).state).toBe("failed");
  const snapshot = { startedAt: 1, endedAt: 2, outcome: "completed", workers: workflowCardFixtures.done.workers } as const;
  expect(workflowCardView({ ...record, summary: "Result", snapshot }, "", 1, "parent", []))
    .toMatchObject({ state: "done", available: false, summary: "Result", workers: snapshot.workers });
});

it("uses the live worker rows after resume and withholds controls if the coordinator is unavailable", () => {
  const worker = workflowCardFixtures.running.workers[1]!;
  const record = { name: "Compare", subBotId: "child", summary: "Old run", snapshot: {
    startedAt: 1, endedAt: 2, outcome: "completed", workers: workflowCardFixtures.done.workers,
  } } as const;
  const coordinator: Partial<BotView> = {
    id: "child", parent: "parent", workflow: { startedAt: 1, lastActivityAt: 3 }, problem: null,
    approvals: 0, working: false, subagentRows: [{ ...worker, unsettledAt: null, settled: false, prompt: "" }],
  };
  const view = (change: Partial<BotView> = {}) => workflowCardView(record, "Compare results", 1, "parent", [{ ...coordinator, ...change } as BotView]);
  expect(view()).toMatchObject({ state: "running", available: true, workers: [worker], summary: undefined, endedAt: undefined });
  expect(view({ problem: "Workspace unavailable" })).toMatchObject({ state: "unavailable", available: false });
  expect(view({ subagentRows: [] }).state).toBe("idle");
  expect(workflowCardView({ name: "Lost", subBotId: "missing" }, "", 1, "parent", []))
    .toMatchObject({ state: "unavailable", available: false });
});

it("renders worker engine icons and offers the appropriate actions without a panel or approval", () => {
  const handlers = { open: vi.fn(), stop: vi.fn(), remove: vi.fn(), resume: vi.fn() };
  const running = workflowCard(workflowCardFixtures.running, handlers);
  expect(running.querySelectorAll(".wfc-engine svg").length).toBeGreaterThan(0);
  const runningButtons = [...running.querySelectorAll("button")];
  expect(runningButtons).toHaveLength(2);
  runningButtons[1]!.click();
  expect(handlers.stop).toHaveBeenCalledOnce();
  const done = workflowCard(workflowCardFixtures.done, handlers);
  expect(done.querySelectorAll("button")).toHaveLength(2);
  const failed = workflowCard(workflowCardFixtures.failed, handlers);
  expect(failed.querySelectorAll("button")).toHaveLength(3);
  failed.querySelectorAll("button")[1]!.click();
  expect(handlers.resume).toHaveBeenCalledOnce();
  expect(workflowCard({ ...workflowCardFixtures.done, available: false }, handlers).querySelector("button")).toBeNull();
});

it("scopes /workflow to a leading complete slash command", () => {
  expect(workflowGoal("  /workflow  one\ntwo ")).toBe("one\ntwo");
  expect(workflowGoal("/workflow")).toBe("");
  expect(workflowGoal("/workflows hello")).toBeUndefined();
  expect(workflowGoal("talk about /workflow hello")).toBeUndefined();
});
