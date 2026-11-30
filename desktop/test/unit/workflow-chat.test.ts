// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { WorkflowLauncher, type WorkflowPlan } from "../../../Web/src/workflow";
import type { WorkflowStatus } from "../../src/contract/workflow";
import type { FrameMessage, ShellMessage } from "../../src/renderer/chat-frame/protocol";
import { setWorkflowChat } from "../../src/renderer/chat-frame/workflow";

type Call = Extract<FrameMessage, { botling: "workflow" }>;
const wire = vi.hoisted(() => ({
  listeners: new Set<(reply: ShellMessage) => void>(),
  send: vi.fn<(call: Call) => boolean>(),
}));

vi.mock("../../src/renderer/chat-frame/transport", () => ({
  fromShell: (listen: (reply: ShellMessage) => void) => {
    wire.listeners.add(listen);
    return () => wire.listeners.delete(listen);
  },
  onTransportDisconnect: () => {},
  toShell: wire.send,
}));

function reply(call: Call, status?: WorkflowStatus): void {
  for (const listen of wire.listeners) listen({ botling: "workflowReply", id: call.id, status });
}

it.each([false, true])("restores the bot's panel after navigation (reply while away: %s)", async (replyWhileAway) => {
  const root = document.createElement("div");
  document.body.append(root);
  const launcher = new WorkflowLauncher(root);
  const bindings = vi.fn<Window["ccb"]["setWorkflow"]>(controller => launcher.setController(controller));
  vi.stubGlobal("ccb", { setWorkflow: bindings, setWorkflowRun: (run: Parameters<WorkflowLauncher["setRun"]>[0]) => launcher.setRun(run) });
  const statusSent = new Promise<Call>(resolve => {
    wire.send.mockImplementation(call => {
      if (call.command.type === "workflow.plan") reply(call);
      else if (call.command.type === "workflow.status") {
        if (!call.command.request) reply(call, { kind: "idle", version: "" });
        else resolve(call);
      }
      return true;
    });
  });
  const bot = replyWhileAway ? "review-bot" : "planning-bot";
  const goal = "Review the notes";
  try {
    setWorkflowChat(bot);
    const controller = bindings.mock.lastCall![0]!;
    const planning = vi.spyOn(controller, "plan");
    launcher.openGoal();
    const draft = root.querySelector<HTMLTextAreaElement>(".wf-goal")!;
    draft.value = goal;
    draft.dispatchEvent(new Event("input"));
    root.querySelector<HTMLButtonElement>(".wf-primary")!.click();

    const call = await statusSent;
    expect(call.command.botId).toBe(bot);
    const completion = planning.mock.results[0].value;
    const plan: WorkflowPlan = { id: "review", goal, workspace: "/project",
      steps: [{ id: "read", task: "Read the notes", engine: "claude", model: "sonnet", effort: null, access: "read", needs: [] }] };

    setWorkflowChat("another-bot");
    expect(root.querySelector(".workflow-popover")).toBeNull();
    launcher.openGoal("Another bot's goal");
    if (replyWhileAway) {
      reply(call, { kind: "review", version: "review", plan });
      // Attach a rejection handler so the pre-fix implementation fails on the restored UI.
      await completion.catch(() => {});
      expect(root.querySelector<HTMLTextAreaElement>(".wf-goal")?.value).toBe("Another bot's goal");
    }

    setWorkflowChat(bot);
    expect(root.querySelector(".wf-goal-line")?.textContent).toBe(goal);
    if (!replyWhileAway) {
      expect(root.querySelector(".wf-status[role=status]")).not.toBeNull();
      reply(call, { kind: "review", version: "review", plan });
      await completion;
    }
    expect(root.querySelector('[data-step="read"]')?.textContent).toContain("Read the notes");

    setWorkflowChat(null);
    setWorkflowChat(bot);
    expect(root.querySelector('[data-step="read"]')?.textContent).toContain("Read the notes");
    setWorkflowChat("another-bot");
    expect(root.querySelector<HTMLTextAreaElement>(".wf-goal")?.value).toBe("Another bot's goal");
  } finally {
    setWorkflowChat(bot);
    launcher.close(false);
    setWorkflowChat("another-bot");
    launcher.close(false);
    setWorkflowChat(null);
    vi.unstubAllGlobals();
    wire.send.mockReset();
    root.remove();
  }
});
