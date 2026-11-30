// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { WorkflowLauncher, WorkflowRequestError, type WorkflowPlan, type StepProgress } from "../../../Web/src/workflow";

const result: WorkflowPlan = { id: "review", goal: "Check the notes", workspace: "/project",
  steps: [
    { id: "check", task: "Read the notes", engine: "claude", model: "sonnet", effort: null, access: "read", needs: [] },
    { id: "inspect", task: "Review the source", engine: "codex", model: "sol", effort: null, access: "read", needs: [] },
    { id: "report", task: "Summarize", engine: "agy", model: "neon", effort: null, access: "read", needs: ["check", "inspect"] },
  ] };

it("keeps the goal editor open when the cancelled planning request resolves", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const launcher = new WorkflowLauncher(root);
  let resolve!: (plan: WorkflowPlan) => void;
  const pending = new Promise<WorkflowPlan>(done => { resolve = done; });
  const plan = vi.fn((_goal: string, _signal: AbortSignal) => pending);
  launcher.setController({ plan, async run() {}, async cancel() {} });
  launcher.openGoal(result.goal);
  root.querySelector<HTMLButtonElement>(".wf-primary")!.click();
  root.querySelector<HTMLButtonElement>(".wf-ghost")!.click();
  expect(plan.mock.calls[0]?.[1].aborted).toBe(true);
  resolve(result);
  await pending;

  expect(root.querySelector<HTMLTextAreaElement>(".wf-goal")?.value).toBe(result.goal);
  expect(root.querySelector(".wf-step[data-step]")).toBeNull();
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
  root.querySelector<HTMLButtonElement>(".wf-primary")!.click();
  await Promise.resolve();
  expect(root.querySelector("[role=alert]")?.textContent).toContain("no longer available to run");
  expect(root.querySelectorAll(".wf-step")).toHaveLength(result.steps.length);
  launcher.close(false);
  root.remove();
});
