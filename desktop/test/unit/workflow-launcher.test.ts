// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { WorkflowLauncher, WorkflowRequestError, type WorkflowPlan, type StepProgress } from "../../../Web/src/workflow";

const result: WorkflowPlan = { id: "review", goal: "Check the notes", workspace: "/project",
  steps: [
    { id: "check", task: "Read the notes", engine: "claude", model: "sonnet", effort: null, access: "read", needs: [] },
    { id: "inspect", task: "Review the source", engine: "codex", model: "sol", effort: null, access: "read", needs: [] },
    { id: "report", task: "Summarize", engine: "agy", model: "neon", effort: null, access: "read", needs: ["check", "inspect"] },
  ] };

it("invalidates a cancelled planning attempt even after a new attempt starts", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const launcher = new WorkflowLauncher(root);
  let resolveFirst!: (plan: WorkflowPlan) => void;
  let resolveSecond!: (plan: WorkflowPlan) => void;
  const first = new Promise<WorkflowPlan>(done => { resolveFirst = done; });
  const second = new Promise<WorkflowPlan>(done => { resolveSecond = done; });
  const plan = vi.fn<NonNullable<Parameters<WorkflowLauncher["setController"]>[0]>["plan"]>()
    .mockReturnValueOnce(first).mockReturnValueOnce(second);
  launcher.setController({ plan, async run() {}, async cancel() {} });
  const draft = `  ${result.goal}
`;
  launcher.openGoal(draft);
  root.querySelector<HTMLButtonElement>(".wf-primary")!.click();
  root.querySelector<HTMLButtonElement>(".wf-ghost")!.click();
  expect(plan.mock.calls[0]?.[1].aborted).toBe(true);
  expect(root.querySelector<HTMLTextAreaElement>(".wf-goal")?.value).toBe(draft);
  expect(plan.mock.calls[0]?.[0]).toBe(result.goal);
  root.querySelector<HTMLButtonElement>(".wf-primary")!.click();

  resolveFirst(result);
  await first;
  expect(root.querySelector(".wf-status[role=status]")).not.toBeNull();
  expect(root.querySelector(".wf-step[data-step]")).toBeNull();
  resolveSecond({ ...result, goal: "Current plan" });
  await second;
  expect(root.querySelector(".wf-goal-line")?.textContent).toBe("Current plan");

  launcher.close(false);
  root.remove();
});

it("preserves parallel lanes, approves once, and renders the runner's terminal report on completion", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const launcher = new WorkflowLauncher(root);
  const approve = vi.fn(async () => {});
  launcher.setController({ plan: async () => result, run: approve, async cancel() {} });
  expect(launcher.button.hidden).toBe(false);
  launcher.showPlan(result);
  expect(root.querySelectorAll(".wf-lanes .wf-step")).toHaveLength(2);
  const run = root.querySelector<HTMLButtonElement>(".wf-primary")!;
  run.click();
  run.click();
  await Promise.resolve();
  expect(approve).toHaveBeenCalledExactlyOnceWith(result);

  const progress = new Map<string, StepProgress>(result.steps.map(step => [step.id, { state: "done" }]));
  launcher.setRun({ goal: result.goal, steps: result.steps, progress, state: "running", elapsed: "0:03", report: null }, true);
  expect(launcher.dock.dataset.state).toBe("running");
  launcher.setRun({ goal: result.goal, steps: result.steps, progress, state: "done", elapsed: "0:04", report: "All checks passed." });
  expect(launcher.dock.textContent).toContain("All steps done");
  expect(launcher.dock.querySelectorAll(".wf-run-wave .wf-run-step.is-done")).toHaveLength(2);
  expect(launcher.dock.querySelector(".wf-stop")).toBeNull();
  launcher.dock.querySelector<HTMLButtonElement>(".wf-report")!.click();
  expect(launcher.dock.querySelector(".wf-report-text")?.textContent).toBe("All checks passed.");
  launcher.close(false);
  root.remove();
});

it("shows a specific planning or approval failure and preserves the goal and review for retry", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const launcher = new WorkflowLauncher(root);
  launcher.setController({
    async plan() { throw new WorkflowRequestError("planningTimedOut"); },
    async run() { throw new WorkflowRequestError("reviewUnavailable"); },
    async cancel() {},
  });
  launcher.openGoal(result.goal);
  root.querySelector<HTMLButtonElement>(".wf-primary")!.click();
  await Promise.resolve();
  expect(root.querySelector("[role=alert]")?.textContent).toContain("planning timed out");
  expect(root.querySelector<HTMLTextAreaElement>(".wf-goal")?.value).toBe(result.goal);

  launcher.showPlan(result);
  const instruction = root.querySelector<HTMLInputElement>(".wf-revise")!;
  instruction.value = "Check the dates too";
  instruction.dispatchEvent(new Event("input"));
  root.querySelector<HTMLButtonElement>(".wf-revise-send")!.click();
  expect(root.querySelector<HTMLInputElement>(".wf-revise")?.value).toBe(instruction.value);
  await Promise.resolve();
  expect(root.querySelector("[role=alert]")?.textContent).toContain("planning timed out");
  expect(root.querySelector<HTMLInputElement>(".wf-revise")?.value).toBe(instruction.value);

  root.querySelector<HTMLButtonElement>(".wf-primary")!.click();
  await Promise.resolve();
  expect(root.querySelector("[role=alert]")?.textContent).toContain("no longer available to run");
  expect(root.querySelectorAll(".wf-step")).toHaveLength(result.steps.length);
  launcher.close(false);
  root.remove();
});

it("keeps planning open and the request alive on an outside pointerdown", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const launcher = new WorkflowLauncher(root);
  let complete!: (plan: WorkflowPlan) => void;
  const pending = new Promise<WorkflowPlan>(resolve => { complete = resolve; });
  const plan = vi.fn<NonNullable<Parameters<WorkflowLauncher["setController"]>[0]>["plan"]>(() => pending);
  launcher.setController({ plan, async run() {}, async cancel() {} });
  try {
    launcher.openGoal(result.goal);
    root.querySelector<HTMLButtonElement>(".wf-primary")!.click();
    document.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(plan.mock.calls[0][1].aborted).toBe(false);
    expect(launcher.isOpen()).toBe(true);
    expect(root.querySelector(".wf-status[role=status]")).not.toBeNull();
    complete(result);
    await pending;
    expect(root.querySelector(".wf-goal-line")?.textContent).toBe(result.goal);
    expect(root.querySelectorAll(".wf-step[data-step]")).toHaveLength(result.steps.length);
  } finally {
    launcher.close(false);
    root.remove();
  }
});
