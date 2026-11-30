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

function reply(call: Call, status?: WorkflowStatus, error?: Extract<ShellMessage, { botling: "workflowReply" }>["error"]): void {
  for (const listen of wire.listeners) listen({ botling: "workflowReply", id: call.id, status, error });
}

it.each(["pending", "review", "planning", "chatChanged"] as const)("restores the bot's panel after navigation (%s)", async (awayReply) => {
  const root = document.createElement("div");
  document.body.append(root);
  const launcher = new WorkflowLauncher(root);
  const bindings = vi.fn<Window["ccb"]["setWorkflow"]>(controller => launcher.setController(controller));
  vi.stubGlobal("ccb", { setWorkflow: bindings, setWorkflowRun: (run: Parameters<WorkflowLauncher["setRun"]>[0]) => launcher.setRun(run) });
  const statuses: Call[] = [];
  let onStatus: ((call: Call) => void) | undefined;
  const nextStatus = () => new Promise<Call>(resolve => { onStatus = resolve; });
  wire.send.mockImplementation(call => {
    if (call.command.type === "workflow.plan") reply(call);
    else if (call.command.type === "workflow.status") {
      if (!call.command.request) reply(call, { kind: "idle", version: "" });
      else {
        statuses.push(call);
        onStatus?.(call);
      }
    }
    return true;
  });
  const bot = `bot-${awayReply}`;
  const goal = "Review the notes";
  const statusSent = nextStatus();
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
    if (call.command.type !== "workflow.status") throw new Error("Expected the first planning status request");
    const completion = planning.mock.results[0].value;
    const plan: WorkflowPlan = { id: "review", goal, workspace: "/project",
      steps: [{ id: "read", task: "Read the notes", engine: "claude", model: "sonnet", effort: null, access: "read", needs: [] }] };

    setWorkflowChat("another-bot");
    expect(root.querySelector(".workflow-popover")).toBeNull();
    launcher.openGoal();
    const otherDraft = root.querySelector<HTMLTextAreaElement>(".wf-goal")!;
    otherDraft.value = "Another bot's goal";
    otherDraft.dispatchEvent(new Event("input"));
    if (awayReply === "review") {
      reply(call, { kind: "review", version: "review", plan });
      // Attach a rejection handler so the pre-fix implementation fails on the restored UI.
      await completion.catch(() => {});
      expect(root.querySelector<HTMLTextAreaElement>(".wf-goal")?.value).toBe("Another bot's goal");
    }
    if (awayReply === "planning" || awayReply === "chatChanged") {
      if (awayReply === "planning") reply(call, { kind: "planning", version: "planning" });
      else reply(call, undefined, "chatChanged");
      await Promise.resolve();
      expect(statuses).toHaveLength(1);
    }

    const resumed = nextStatus();
    setWorkflowChat(bot);
    expect(root.querySelector(".wf-goal-line")?.textContent).toBe(goal);
    if (awayReply !== "review") {
      expect(root.querySelector(".wf-status[role=status]")).not.toBeNull();
      const lastCall = awayReply === "pending" ? call : await resumed;
      expect(lastCall.command).toMatchObject({ botId: bot, type: "workflow.status", request: call.command.request });
      reply(lastCall, { kind: "review", version: "review", plan });
      await completion;
    }
    expect(root.querySelector('[data-step="read"]')?.textContent).toContain("Read the notes");
    expect(wire.send.mock.calls.filter(([message]) => message.command.type === "workflow.plan")).toHaveLength(1);

    const instruction = root.querySelector<HTMLInputElement>(".wf-revise")!;
    instruction.value = "Check the dates too";
    instruction.dispatchEvent(new Event("input"));
    setWorkflowChat(null);
    setWorkflowChat(bot);
    expect(root.querySelector('[data-step="read"]')?.textContent).toContain("Read the notes");
    expect(root.querySelector<HTMLInputElement>(".wf-revise")?.value).toBe(instruction.value);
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

it("reopens the terminal dock for a run that finished while away", async () => {
  const root = document.createElement("div");
  const launcher = new WorkflowLauncher(root);
  const setRun = vi.fn<Window["ccb"]["setWorkflowRun"]>(run => launcher.setRun(run));
  const setWorkflow = vi.fn<Window["ccb"]["setWorkflow"]>(controller => launcher.setController(controller));
  vi.stubGlobal("ccb", { setWorkflow, setWorkflowRun: setRun });
  const bot = "done-bot";
  const plan: WorkflowPlan = { id: "run", goal: "Review the notes", workspace: "/project",
    steps: [{ id: "read", task: "Read the notes", engine: "claude", model: "sonnet", effort: null, access: "read", needs: [] }] };
  const running = { kind: "run", version: "running", run: {
    plan, state: "running", steps: [{ id: "read", state: "running", result: null }], report: null,
  } } satisfies WorkflowStatus;
  const done = { kind: "run", version: "done", run: {
    ...running.run, state: "done", steps: [{ ...running.run.steps[0], state: "done" }], report: "Review complete.",
  } } satisfies WorkflowStatus;
  let terminal = false;
  let restored!: () => void;
  const restoration = new Promise<void>(resolve => { restored = resolve; });
  setRun.mockImplementation(run => {
    launcher.setRun(run);
    if (run?.state === "done") restored();
  });
  wire.send.mockImplementation(call => {
    const { command } = call;
    if (command.type === "workflow.action") reply(call, running);
    else if (command.type === "workflow.status" && !command.after) {
      reply(call, terminal && command.request === plan.id ? done : { kind: "idle", version: "" });
    }
    return true;
  });
  try {
    setWorkflowChat(bot);
    const controller = setWorkflow.mock.lastCall![0]!;
    const approve = vi.spyOn(controller, "run");
    launcher.showPlan(plan);
    root.querySelector<HTMLButtonElement>(".wf-primary")!.click();
    await approve.mock.results[0].value;
    expect(launcher.dock.dataset.state).toBe("running");

    setWorkflowChat(null);
    expect(launcher.dock.hidden).toBe(true);
    terminal = true;
    setWorkflowChat(bot);
    await restoration;
    expect(launcher.dock.hidden).toBe(false);
    expect(launcher.dock.dataset.state).toBe("done");
  } finally {
    launcher.close(false);
    setWorkflowChat(null);
    vi.unstubAllGlobals();
    wire.send.mockReset();
  }
});
