// @vitest-environment jsdom
import { expect, it } from "vitest";
import { WorkflowLauncher, type WorkflowPlan } from "../../../Web/src/workflow";

it("keeps the goal editor open when the cancelled planning request resolves", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const launcher = new WorkflowLauncher(root);
  const result: WorkflowPlan = { goal: "Check the notes", defaults: { claude: "sonnet", codex: "sol", agy: "neon" },
    steps: [{ id: "check", title: "Check", task: "Read the notes", engine: "claude", model: "sonnet", access: "read", needs: [] }] };
  let resolve!: (plan: WorkflowPlan) => void;
  const pending = new Promise<WorkflowPlan>(done => { resolve = done; });
  launcher.setController({ templates: [], plan: () => pending, run() {}, cancel() {}, openReport() {} });
  launcher.openGoal(result.goal);
  root.querySelector<HTMLButtonElement>(".wf-primary")!.click();
  root.querySelector<HTMLButtonElement>(".wf-ghost")!.click();
  resolve(result);
  await pending;

  expect(root.querySelector<HTMLTextAreaElement>(".wf-goal")?.value).toBe(result.goal);
  expect(root.querySelector(".wf-step[data-step]")).toBeNull();
  launcher.close(false);
  root.remove();
});
