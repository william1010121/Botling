// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { WorkflowLauncher, WorkflowRequestError, type WorkflowPlan, type WorkflowRestoredPanel, type StepProgress } from "../../../Web/src/workflow";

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

const settlePanel = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
const controllerActions = { plan: async () => result, async run() {}, async cancel() {} };

it("drops a late hydration from the old controller and hydrates the new bot", async () => {
  const root = document.createElement("div");
  const launcher = new WorkflowLauncher(root);
  type LoadedPanel = Awaited<ReturnType<NonNullable<NonNullable<Parameters<typeof launcher.setController>[0]>["loadPanel"]>>>;
  let resolveFirst!: (stage: LoadedPanel) => void;
  const first = new Promise<LoadedPanel>(resolve => { resolveFirst = resolve; });
  const second = vi.fn(async (): Promise<LoadedPanel> => ({ kind: "goal", goal: "Second bot" }));
  launcher.setController({ ...controllerActions, loadPanel: () => first });
  launcher.setController({ ...controllerActions, loadPanel: second });
  resolveFirst({ kind: "goal", goal: "First bot" });
  await settlePanel();
  expect(second).toHaveBeenCalledTimes(1);
  expect(root.querySelector<HTMLTextAreaElement>(".wf-goal")?.value).toBe("Second bot");
  launcher.setController(null);
});

it("keeps edits in an initialized panel when its controller is rebound", async () => {
  const root = document.createElement("div");
  const launcher = new WorkflowLauncher(root);
  const loadPanel = vi.fn(async () => ({ kind: "goal", goal: "Stored text" }) as const);
  const controller = { ...controllerActions, loadPanel };
  launcher.setController(controller);
  await settlePanel();
  const input = root.querySelector<HTMLTextAreaElement>(".wf-goal")!;
  input.value = "Edited";
  input.dispatchEvent(new Event("input"));
  launcher.setController(null);
  launcher.setController(controller);
  await settlePanel();
  expect(loadPanel).toHaveBeenCalledTimes(1);
  expect(root.querySelector<HTMLTextAreaElement>(".wf-goal")?.value).toBe("Edited");
  launcher.setController(null);
});

it("opening a provisional empty panel never overwrites an outstanding or failed restore", async () => {
  const root = document.createElement("div");
  const launcher = new WorkflowLauncher(root);
  let fail!: (reason: Error) => void;
  const first = new Promise<never>((_resolve, reject) => { fail = reject; });
  const loadPanel = vi.fn(async () => ({ kind: "goal", goal: "Stored text" }) as const).mockReturnValueOnce(first);
  const savePanel = vi.fn();
  const controller = { ...controllerActions, loadPanel, savePanel };
  launcher.setController(controller);
  launcher.openGoal();
  expect(savePanel).not.toHaveBeenCalled();
  launcher.close(false);
  expect(savePanel).not.toHaveBeenCalled();
  fail(new Error("offline"));
  await settlePanel();
  launcher.openGoal();
  expect(savePanel).not.toHaveBeenCalled();
  launcher.setController(controller);
  await settlePanel();
  expect(root.querySelector<HTMLTextAreaElement>(".wf-goal")?.value).toBe("Stored text");
  expect(savePanel).not.toHaveBeenCalled();
  launcher.setController(null);
});

it("debounces goal and revision edits and flushes the latest snapshot on blur, hide and switch", () => {
  vi.useFakeTimers();
  const root = document.createElement("div");
  const launcher = new WorkflowLauncher(root);
  const savePanel = vi.fn();
  const controller = { ...controllerActions, savePanel };
  const type = (selector: string, value: string) => {
    const input = root.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    input.value = value;
    input.dispatchEvent(new Event("input"));
    return input;
  };
  try {
    launcher.setController(controller);
    launcher.openGoal();
    savePanel.mockClear();
    type(".wf-goal", "first");
    vi.advanceTimersByTime(200);
    type(".wf-goal", "second");
    vi.advanceTimersByTime(299);
    expect(savePanel).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(savePanel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ goal: "second" }), undefined);
    type(".wf-goal", "blur").dispatchEvent(new Event("blur"));
    expect(savePanel.mock.lastCall?.[0]).toMatchObject({ goal: "blur" });

    launcher.showPlan(result);
    type(".wf-revise", "revision blur").dispatchEvent(new Event("blur"));
    expect(savePanel.mock.lastCall?.[0]).toMatchObject({ draft: "revision blur" });
    type(".wf-revise", "hide");
    window.dispatchEvent(new Event("pagehide"));
    expect(savePanel.mock.lastCall?.[0]).toMatchObject({ draft: "hide" });
    type(".wf-revise", "switch");
    launcher.setController(null);
    expect(savePanel.mock.lastCall?.[0]).toMatchObject({ draft: "switch" });
    const writes = savePanel.mock.calls.length;
    vi.runOnlyPendingTimers();
    expect(savePanel).toHaveBeenCalledTimes(writes);
  } finally {
    launcher.setController(null);
    vi.useRealTimers();
  }
});


it("flushes the draft when visibility changes to hidden", () => {
  const root = document.createElement("div");
  const launcher = new WorkflowLauncher(root);
  const savePanel = vi.fn();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  try {
    launcher.setController({ ...controllerActions, savePanel });
    launcher.openGoal();
    savePanel.mockClear();
    const input = root.querySelector<HTMLTextAreaElement>(".wf-goal")!;
    input.value = "Save when hidden";
    input.dispatchEvent(new Event("input"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(savePanel).not.toHaveBeenCalled();
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(savePanel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ goal: "Save when hidden" }), undefined);
  } finally {
    launcher.setController(null);
    hidden.mockRestore();
  }
});

it("keeps the planning marker when a typed goal is submitted before debounce expires", () => {
  vi.useFakeTimers();
  const root = document.createElement("div");
  const launcher = new WorkflowLauncher(root);
  const savePanel = vi.fn();
  const plan = vi.fn(() => new Promise<WorkflowPlan>(() => {}));
  try {
    launcher.setController({ ...controllerActions, savePanel, plan });
    launcher.openGoal();
    savePanel.mockClear();
    const input = root.querySelector<HTMLTextAreaElement>(".wf-goal")!;
    input.value = "Draft and submit";
    input.dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(100);
    // A keyboard submit does not need a blur to move the editor to its next stage.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }));
    expect(plan).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(300);
    expect(savePanel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "planning", goal: "Draft and submit" }), undefined);
  } finally {
    launcher.close(false);
    launcher.setController(null);
    vi.useRealTimers();
  }
});

it("keeps a submitted seed when an older hydration reply arrives", async () => {
  const root = document.createElement("div");
  const launcher = new WorkflowLauncher(root, () => "Seed from composer");
  let resolve!: (stage: WorkflowRestoredPanel) => void;
  const pending = new Promise<WorkflowRestoredPanel>(done => { resolve = done; });
  const plan = vi.fn(() => new Promise<WorkflowPlan>(() => {}));
  launcher.setController({ ...controllerActions, plan, loadPanel: () => pending });
  try {
    launcher.openGoal();
    root.querySelector<HTMLButtonElement>(".wf-primary")!.click();
    expect(plan).toHaveBeenCalledTimes(1);
    resolve({ kind: "goal", goal: "Older saved goal" });
    await pending;
    expect(root.querySelector(".wf-status")).not.toBeNull();
    expect(root.querySelector(".wf-goal-line")?.textContent).toBe("Seed from composer");
  } finally {
    launcher.close(false);
    launcher.setController(null);
  }
});
