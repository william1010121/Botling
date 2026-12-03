// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { WorkflowDock, workflowCard, type WorkflowDockItem } from "../../../Web/src/workflow-card";
import { sent } from "../../../Web/src/bridge";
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

it("renders worker engine icons and keeps the inline card actions", () => {
  const handlers = { open: vi.fn(), stop: vi.fn(), remove: vi.fn(), resume: vi.fn() };
  const running = workflowCard(workflowCardFixtures.running, handlers);
  expect(running.querySelectorAll(".wfc-engine svg").length).toBeGreaterThan(0);
  const runningButtons = [...running.querySelectorAll("button")];
  expect(runningButtons).toHaveLength(2);
  runningButtons[1]!.click();
  expect(handlers.stop).toHaveBeenCalledOnce();
  const done = workflowCard(workflowCardFixtures.done, handlers);
  const reopen = done.querySelector<HTMLButtonElement>("button[aria-label='Continue workflow']");
  expect(reopen).toBeTruthy();
  reopen!.click();
  expect(handlers.open).toHaveBeenCalledOnce();
  expect(handlers.resume).not.toHaveBeenCalled();
  expect(done.querySelectorAll("button")).toHaveLength(2);
  const failed = workflowCard(workflowCardFixtures.failed, handlers);
  expect(failed.querySelectorAll("button")).toHaveLength(3);
  failed.querySelectorAll("button")[1]!.click();
  expect(handlers.resume).toHaveBeenCalledOnce();
  expect(workflowCard({ ...workflowCardFixtures.done, available: false }, handlers).querySelector("button")).toBeNull();
});

it("selects among live workflows, aggregates progress on collapse and restores the selection", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const dock = new WorkflowDock(host);
  const [done, running] = workflowCardFixtures.running.workers;
  const items: WorkflowDockItem[] = [
    { id: "one", name: "Compare", state: "running", workers: [done!, running!] },
    { id: "two", name: "Verify", state: "waiting", workers: [running!] },
  ];
  const rings = () => [...host.querySelectorAll<HTMLButtonElement>(".workflow-ring")];
  const details = () => host.querySelector(".workflow-dock-details");
  const sentBefore = sent.length;
  const key = "botling.workflowDock.collapsed";
  const stored = localStorage.getItem(key);
  localStorage.removeItem(key);
  try {
    dock.show("project", items);
    expect(rings()).toHaveLength(2);
    expect(details()?.textContent).toContain("Compare");
    rings()[1]!.click();
    expect(details()?.textContent).toContain("Verify");
    expect(details()?.querySelector<HTMLButtonElement>(".workflow-dock-name")?.textContent).toBe("Verify");
    expect(details()?.textContent).toContain("Needs you");
    expect(details()?.querySelector("button[title='Start']")).toBeNull();
    details()?.querySelector("button")?.click();
    expect(sent.at(-1)).toEqual({ type: "workflowOpen", botID: "project", coordinatorID: "two" });
    host.querySelector<HTMLButtonElement>("button[aria-label='Collapse']")?.click();
    expect(details()).toBeNull();
    expect(rings()[0]?.textContent).toBe("2");
    expect(rings()[0]?.style.getPropertyValue("--workflow-progress")).toBe("33%");
    dock.show("project", [{ ...items[0]!, state: "failed" }, items[1]!]);
    expect(rings()[0]?.dataset.state).toBe("failed");
    rings()[0]!.click();
    expect(rings()[1]?.getAttribute("aria-pressed")).toBe("true");
    expect(details()?.textContent).toContain("Verify");
    dock.show("project", [items[0]!]);
    expect(details()?.textContent).toContain("Compare");
  } finally {
    host.remove();
    sent.splice(sentBefore);
    if (stored === null) localStorage.removeItem(key);
    else localStorage.setItem(key, stored);
  }
});

it("shows the current plan and Start only for its dedicated confirmation state", () => {
  const plan = { id: "483f7122-52ae-48ec-a44a-b0761400ce45", steps: [{ title: "Verify", description: "Check the result", engine: "claude" as const }] };
  const record = { name: "Compare", subBotId: "child" };
  const coordinator = { id: "child", parent: "parent", workflow: { startedAt: 1 }, approvals: 0, subagentRows: [] } as Partial<BotView>;
  const view = (change: Partial<BotView>) => workflowCardView(record, "Compare results", 1, "parent", [{ ...coordinator, ...change } as BotView]);
  const action = vi.fn();
  const card = (bot: Partial<BotView>) => workflowCard(view(bot), { begin: action });
  for (const ordinary of [{ approvals: 1 }, { workflowProgress: { waiting: true, latest: "Any questions?" } }]) {
    const other = card(ordinary);
    expect(other.dataset.workflowState).toBe("waiting");
    expect(other.querySelector("button[title='Start']")).toBeNull();
  }
  const workflow = { startedAt: 1, review: { state: "pending", plan } } as const;
  const waiting = card({ workflow });
  expect(waiting.dataset.workflowState).toBe("confirm");
  expect(waiting.textContent).toContain("Check the result");
  expect(waiting.querySelector(".wfc-engine svg")).toBeTruthy();
  expect(card({ workflow, working: true }).querySelector<HTMLButtonElement>("button[title='Start']")?.disabled).toBe(true);
  waiting.querySelector<HTMLButtonElement>("button[title='Start']")?.click();
  expect(action).toHaveBeenCalledExactlyOnceWith(plan.id);
});

it("exposes the complete plan in the keyboard-focusable dock before confirmation", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const dock = new WorkflowDock(host);
  const planId = "483f7122-52ae-48ec-a44a-b0761400ce45";
  const description = "Check the full result, including discrepancies that the title alone cannot explain.";
  const sentBefore = sent.length;
  try {
    dock.show("project", [{ id: "child", name: "Compare", state: "confirm", workers: [],
      confirmation: { busy: false, plan: { id: planId, steps: [{ title: "Verify", description, engine: "claude" }] } } }]);
    const region = host.querySelector<HTMLElement>(".workflow-dock-details[role='region']")!;
    region.focus();
    expect(document.activeElement).toBe(region);
    expect(region.querySelector(".wfc-plan-description")?.textContent).toBe(description);
    region.querySelector<HTMLButtonElement>("button[aria-label='Start']")!.click();
    region.querySelector<HTMLButtonElement>("button[aria-label='Cancel or stop if started']")!.click();
    expect(sent.slice(sentBefore)).toEqual(["begin", "stop"].map(action =>
      ({ type: "workflowControl", botID: "project", coordinatorID: "child", action, planId })));
  } finally {
    host.remove();
    sent.splice(sentBefore);
  }
});

it("scopes /workflow to a leading complete slash command", () => {
  expect(workflowGoal("  /workflow  one\ntwo ")).toBe("one\ntwo");
  expect(workflowGoal("/workflow")).toBe("");
  expect(workflowGoal("/workflows hello")).toBeUndefined();
  expect(workflowGoal("talk about /workflow hello")).toBeUndefined();
});

it("sends versioned reconciliation from the 5D dock and clears the action after review", () => {
  const plan = { id: "483f7122-52ae-48ec-a44a-b0761400ce45", steps: [{ title: "Verify", description: "Check status", engine: "claude" as const }] };
  const parent = "parent";
  const child: BotView = { id: "child", parent, name: "Compare", role: "bot", avatar: "square", folder: "/work",
    phase: "asleep", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
  const row = (reconciled?: true): BotView => ({ ...child,
    workflow: { startedAt: 1, review: { state: "approved", launch: "attempted", plan, reconciled } },
  });
  const record = { name: child.name, subBotId: child.id };
  const view = (bot: BotView) => workflowCardView(record, "", 1, parent, [bot]);
  const host = document.createElement("div");
  const dock = new WorkflowDock(host);
  const sentBefore = sent.length;
  try {
    const uncertain = view(row());
    expect(uncertain).toMatchObject({ state: "start-uncertain", reconciliationPlanId: plan.id });
    dock.show(parent, [{ id: child.id, name: child.name, state: "start-uncertain", workers: [], reconciliationPlanId: uncertain.reconciliationPlanId }]);
    host.querySelector<HTMLButtonElement>("button[aria-label='Reviewed · Enable recovery']")!.click();
    expect(sent.at(-1)).toEqual({ type: "workflowControl", botID: parent, coordinatorID: child.id, action: "reconcile", planId: plan.id });
    const reviewed = view(row(true));
    expect(reviewed.state).toBe("idle");
    expect(reviewed.reconciliationPlanId).toBeUndefined();
    expect(workflowCard(reviewed).textContent).not.toContain("Start unconfirmed");
  } finally {
    sent.splice(sentBefore);
  }
});
