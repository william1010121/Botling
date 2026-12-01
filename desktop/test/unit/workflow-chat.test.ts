// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { WorkflowLauncher, type WorkflowPlan } from "../../../Web/src/workflow";
import type { WorkflowPanelDraft, WorkflowStatus } from "../../src/contract/workflow";
import type { FrameMessage, ShellMessage } from "../../src/renderer/chat-frame/protocol";
import { setWorkflowChat } from "../../src/renderer/chat-frame/workflow";

type Call = Extract<FrameMessage, { botling: "workflow" }>;
const wire = vi.hoisted(() => ({
  listeners: new Set<(reply: ShellMessage) => void>(),
  disconnected: new Set<() => void>(),
  send: vi.fn<(call: Call) => boolean>(),
}));

vi.mock("../../src/renderer/chat-frame/transport", () => ({
  fromShell: (listen: (reply: ShellMessage) => void) => {
    wire.listeners.add(listen);
    return () => wire.listeners.delete(listen);
  },
  onTransportDisconnect: (listen: () => void) => {
    wire.disconnected.add(listen);
    return () => wire.disconnected.delete(listen);
  },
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
  const polledBots: string[] = [];
  let boundBot: string | null = null;
  const select = (id: string | null) => {
    boundBot = id;
    setWorkflowChat(id);
  };
  let onStatus: ((call: Call) => void) | undefined;
  const nextStatus = () => new Promise<Call>(resolve => { onStatus = resolve; });
  wire.send.mockImplementation(call => {
    if (call.command.type === "workflow.panel") replyPanel(call, call.command.panel ?? null);
    if (call.command.type === "workflow.plan") reply(call);
    else if (call.command.type === "workflow.status") {
      if (!call.command.request) reply(call, { kind: "idle", version: "" });
      else {
        if (boundBot !== call.command.botId) polledBots.push(call.command.botId);
        onStatus?.(call);
      }
    }
    return true;
  });
  const bot = `bot-${awayReply}`;
  const goal = "Review the notes";
  const statusSent = nextStatus();
  try {
    select(bot);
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

    select("another-bot");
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
      // Let the delivered reply and its promise continuations finish before selecting the bot again.
      await new Promise<void>(resolve => setImmediate(resolve));
    }

    const resumed = nextStatus();
    select(bot);
    expect(root.querySelector(".wf-goal-line")?.textContent).toBe(goal);
    if (awayReply !== "review") {
      expect(root.querySelector(".wf-status[role=status]")).not.toBeNull();
      const lastCall = awayReply === "pending" ? call : await resumed;
      expect(lastCall.command).toMatchObject({ botId: bot, type: "workflow.status", request: call.command.request });
      reply(lastCall, { kind: "review", version: "review", plan });
      await completion;
    }
    expect(root.querySelector('[data-step="read"]')?.textContent).toContain("Read the notes");
    expect(polledBots).toEqual([]);
    expect(wire.send.mock.calls.filter(([message]) => message.command.type === "workflow.plan")).toHaveLength(1);

    const instruction = root.querySelector<HTMLInputElement>(".wf-revise")!;
    instruction.value = "Check the dates too";
    instruction.dispatchEvent(new Event("input"));
    select(null);
    select(bot);
    expect(root.querySelector('[data-step="read"]')?.textContent).toContain("Read the notes");
    expect(root.querySelector<HTMLInputElement>(".wf-revise")?.value).toBe(instruction.value);
    select("another-bot");
    expect(root.querySelector<HTMLTextAreaElement>(".wf-goal")?.value).toBe("Another bot's goal");
  } finally {
    select(bot);
    launcher.close(false);
    select("another-bot");
    launcher.close(false);
    select(null);
    vi.unstubAllGlobals();
    wire.send.mockReset();
    root.remove();
  }
});

it("restores a run that finished while away and remembers when the dock is dismissed", async () => {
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
  let onSnapshot: ((call: Call) => void) | undefined;
  let restored!: () => void;
  const restoration = new Promise<void>(resolve => { restored = resolve; });
  setRun.mockImplementation(run => {
    launcher.setRun(run);
    if (run?.state === "done") restored();
  });
  wire.send.mockImplementation(call => {
    const { command } = call;
    if (command.type === "workflow.panel") replyPanel(call, command.panel ?? null);
    if (command.type === "workflow.action") reply(call, command.action === "dismiss" ? { kind: "idle", version: "" } : running);
    else if (command.type === "workflow.status" && !command.after) {
      reply(call, terminal && command.request === plan.id ? done : { kind: "idle", version: "" });
      onSnapshot?.(call);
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

    launcher.dock.querySelector<HTMLButtonElement>('.wf-icon-btn[aria-label="Dismiss"]')!.click();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(launcher.dock.hidden).toBe(true);
    setWorkflowChat(null);
    const snapshot = new Promise<Call>(resolve => { onSnapshot = resolve; });
    setWorkflowChat(bot);
    expect((await snapshot).command).toMatchObject({ type: "workflow.status", botId: bot, request: undefined });
    expect(launcher.dock.hidden).toBe(true);
    expect(setRun.mock.calls.filter(([run]) => run?.state === "done")).toHaveLength(1);
  } finally {
    launcher.close(false);
    setWorkflowChat(null);
    vi.unstubAllGlobals();
    wire.send.mockReset();
  }
});

it("keeps the draft and shows the connection error when planning is interrupted", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const launcher = new WorkflowLauncher(root);
  const setWorkflow = vi.fn<Window["ccb"]["setWorkflow"]>(controller => launcher.setController(controller));
  vi.stubGlobal("ccb", { setWorkflow, setWorkflowRun: vi.fn() });
  const bot = "disconnected-bot";
  const draft = "  Review the notes before posting.  ";
  const polling = new Promise<Call>(resolve => {
    wire.send.mockImplementation(call => {
      if (call.command.type === "workflow.panel") replyPanel(call, call.command.panel ?? null);
      if (call.command.type === "workflow.plan") reply(call);
      else if (call.command.type === "workflow.status") {
        if (call.command.request) resolve(call);
        else reply(call, { kind: "idle", version: "" });
      }
      return true;
    });
  });
  try {
    setWorkflowChat(bot);
    const planning = vi.spyOn(setWorkflow.mock.lastCall![0]!, "plan");
    launcher.openGoal(draft);
    root.querySelector<HTMLButtonElement>(".wf-primary")!.click();
    const call = await polling;
    expect(root.querySelector(".wf-status")).not.toBeNull();
    for (const disconnect of wire.disconnected) disconnect();
    await expect(planning.mock.results[0].value).rejects.toMatchObject({ reason: "disconnected" });
    expect(root.querySelector<HTMLTextAreaElement>(".wf-goal")?.value).toBe(draft);
    expect(root.querySelector("[role=alert]")?.textContent).toContain("connection is unavailable");
    expect(launcher.isOpen()).toBe(true);

    reply(call, { kind: "review", version: "late", plan: { id: "late", goal: draft, workspace: "/project", steps: [] } });
    setWorkflowChat(bot);
    expect(root.querySelector(".wf-revise")).toBeNull();
    expect(root.querySelector<HTMLTextAreaElement>(".wf-goal")?.value).toBe(draft);
    expect(wire.send.mock.lastCall?.[0].command).toMatchObject({ type: "workflow.status", botId: bot, request: undefined });
  } finally {
    launcher.close(false);
    setWorkflowChat(null);
    vi.unstubAllGlobals();
    wire.send.mockReset();
    root.remove();
  }
});

async function freshEditor() {
  vi.resetModules();
  wire.listeners.clear();
  wire.disconnected.clear();
  const { WorkflowLauncher } = await import("../../../Web/src/workflow");
  const { setWorkflowChat: select } = await import("../../src/renderer/chat-frame/workflow");
  const root = document.createElement("div");
  const launcher = new WorkflowLauncher(root);
  const setWorkflow = vi.fn<Window["ccb"]["setWorkflow"]>(controller => launcher.setController(controller));
  vi.stubGlobal("ccb", {
    setWorkflow,
    flushWorkflowDraft: (switching?: true) => launcher.flushDraft(switching),
    setWorkflowRun: (run: Parameters<typeof launcher.setRun>[0]) => launcher.setRun(run),
  });
  return { root, launcher, select, setWorkflow };
}

function replyPanel(call: Call, panel: WorkflowPanelDraft): void {
  for (const listen of wire.listeners) listen({ botling: "workflowReply", id: call.id, panel });
}
const drained = () => new Promise<void>(resolve => setImmediate(resolve));

it("restores a typed goal in a fresh editor document for the same bot only", async () => {
  const bot = "reload-draft-bot";
  const goal = "  檢查會議紀錄\n確認日期  ";
  const saved = new Map<string, WorkflowPanelDraft>();
  wire.send.mockImplementation(call => {
    // Model the core's per-bot settings, which outlive either editor document.
    const { command } = call;
    if (command.type === "workflow.panel") {
      if (command.panel !== undefined) saved.set(command.botId, command.panel);
      replyPanel(call, saved.get(command.botId) ?? null);
    } else if (command.type === "workflow.status") reply(call, { kind: "idle", version: "" });
    return true;
  });
  try {
    const first = await freshEditor();
    first.select(bot);
    first.launcher.openGoal();
    const input = first.root.querySelector<HTMLTextAreaElement>(".wf-goal")!;
    input.value = goal;
    input.dispatchEvent(new Event("input"));
    first.select(null);

    const fresh = await freshEditor();
    fresh.select("reload-other-bot");
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(fresh.root.querySelector(".wf-goal")).toBeNull();

    fresh.select(bot);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(fresh.root.querySelector<HTMLTextAreaElement>(".wf-goal")?.value).toBe(goal);
    expect(wire.send.mock.calls.some(([call]) => call.command.type === "workflow.plan")).toBe(false);
    fresh.select(null);
  } finally {
    vi.unstubAllGlobals();
    wire.send.mockReset();
  }
});

it.each(["planning", "revising", "completed-while-away", "expired", "cancelled"] as const)(
  "restores the durable planning panel after reload (%s)", async phase => {
    const bot = "reload-planning";
    const goal = "Check the project";
    const previous: WorkflowPlan = { id: crypto.randomUUID(), goal, workspace: "/project",
      steps: [{ id: "original", task: "Original task", engine: "codex", model: "model", effort: null, access: "read", needs: [] }] };
    const draft = "Review the dates";
    let panel: WorkflowPanelDraft = phase === "revising" || phase === "expired"
      ? { kind: "review", goal, request: previous.id, draft } : null;
    let planningRequest: string | undefined;
    let lateResult = false;
    const planning = new Promise<void>(resolve => {
      wire.send.mockImplementation(call => {
        const { command } = call;
        switch (command.type) {
          case "workflow.panel":
            if (command.panel !== undefined) panel = command.panel;
            replyPanel(call, panel);
            break;
          case "workflow.plan":
            expect(panel).toMatchObject({ kind: "planning", request: command.request, goal });
            planningRequest = command.request;
            reply(call);
            break;
          case "workflow.status":
            if (command.request === previous.id) reply(call, {
              kind: "review", version: previous.id, plan: previous,
              ...(phase === "expired" ? { expired: true } : {}),
            });
            else if (command.request && command.request === planningRequest) {
              if (!command.includeExpired) resolve();
              else if (lateResult) reply(call, { kind: "review", version: previous.id, plan: { ...previous, id: command.request } });
              else reply(call, { kind: "planning", version: previous.id });
            } else reply(call, { kind: "idle", version: "" });
        }
        return true;
      });
    });

    try {
      if (phase !== "expired") {
        const first = await freshEditor();
        first.select(bot);
        await drained();
        if (phase !== "revising") first.launcher.openGoal(goal);
        first.root.querySelector<HTMLButtonElement>(phase === "revising" ? ".wf-revise-send" : ".wf-primary")!.click();
        await planning;
        first.select(null);
        if (phase === "cancelled") {
          first.select(bot);
          first.root.querySelector<HTMLButtonElement>(".wf-ghost")!.click();
          first.select(null);
          lateResult = true;
        } else if (phase === "completed-while-away") lateResult = true;
      }
      const fresh = await freshEditor();
      fresh.select(bot);
      await drained();
      if (phase === "revising" || phase === "completed-while-away" || phase === "expired") {
        expect(fresh.root.querySelector('[data-step="original"]')).not.toBeNull();
        if (phase === "revising") expect(fresh.root.querySelector<HTMLInputElement>(".wf-revise")?.value).toBe(draft);
        if (phase === "expired") {
          expect(fresh.root.querySelector("[role=alert]")?.textContent).toMatch(/expired/);
          expect(fresh.root.querySelector(".wf-primary")?.textContent).toMatch(/plan/i);
        }
      } else {
        expect(fresh.root.querySelector<HTMLTextAreaElement>(".wf-goal")?.value).toBe(goal);
        expect(fresh.root.querySelector(".wf-status")).toBeNull();
      }
      if (phase === "planning" || phase === "revising") {
        expect(fresh.root.querySelector("[role=alert]")?.textContent).toMatch(/interrupted/);
        expect(panel).toMatchObject({ kind: phase === "planning" ? "goal" : "review", interrupted: true });
      }
      if (phase === "cancelled") expect(fresh.root.querySelector("[role=alert]")).toBeNull();
      expect(wire.send.mock.calls.filter(([call]) => call.command.type === "workflow.plan")).toHaveLength(phase === "expired" ? 0 : 1);
      expect(wire.send.mock.calls.some(([call]) => call.command.type === "workflow.action")).toBe(false);
      fresh.select(null);
    } finally {
      vi.unstubAllGlobals();
      wire.send.mockReset();
    }
  },
);

it("shows a recovered failed dock until its dismissal is acknowledged", async () => {
  const request = crypto.randomUUID();
  const failed: WorkflowStatus = { kind: "run", version: request, run: {
    plan: { id: request, workspace: "/project", goal: "Check the project", steps: [] },
    state: "failed", steps: [], report: "The workflow failed.",
  } };
  let dismiss: Call | undefined;
  let acknowledged = false;
  wire.send.mockImplementation(call => {
    if (call.command.type === "workflow.panel") replyPanel(call, null);
    if (call.command.type === "workflow.status") reply(call, acknowledged ? { kind: "idle", version: "" } : failed);
    if (call.command.type === "workflow.action") dismiss = call;
    return true;
  });
  try {
    const fresh = await freshEditor();
    fresh.select("reload-dock");
    await drained();
    expect(fresh.launcher.dock.dataset.state).toBe("failed");
    fresh.launcher.dock.querySelector<HTMLButtonElement>('.wf-icon-btn[aria-label="Dismiss"]')!.click();
    expect(fresh.launcher.dock.hidden).toBe(false);
    expect(dismiss?.command).toMatchObject({ type: "workflow.action", request, action: "dismiss" });
    reply(dismiss!, undefined, "disconnected");
    await drained();
    expect(fresh.launcher.dock.hidden).toBe(false);
    expect(fresh.launcher.dock.querySelector("[role=alert]")).not.toBeNull();

    fresh.launcher.dock.querySelector<HTMLButtonElement>('.wf-icon-btn[aria-label="Dismiss"]')!.click();
    reply(dismiss!, failed); // A successful request with a non-idle payload is not a dismissal.
    await drained();
    expect(fresh.launcher.dock.hidden).toBe(false);

    fresh.launcher.dock.querySelector<HTMLButtonElement>('.wf-icon-btn[aria-label="Dismiss"]')!.click();
    acknowledged = true;
    reply(dismiss!, { kind: "idle", version: "" });
    await drained();
    expect(fresh.launcher.dock.hidden).toBe(true);
    fresh.select(null);

    const reopened = await freshEditor();
    reopened.select("reload-dock");
    await drained();
    expect(reopened.launcher.dock.hidden).toBe(true);
    reopened.select(null);
  } finally {
    vi.unstubAllGlobals();
    wire.send.mockReset();
  }
});

it("restores the run when the editor quit before clearing its approved review", async () => {
  const request = crypto.randomUUID();
  const status: WorkflowStatus = { kind: "run", version: request, run: {
    plan: { id: request, workspace: "/project", goal: "Review", steps: [] },
    state: "done", steps: [], report: "Finished",
  } };
  wire.send.mockImplementation(call => {
    if (call.command.type === "workflow.panel") replyPanel(call, { kind: "review", goal: "Review", request });
    else if (call.command.type === "workflow.status") reply(call, status);
    return true;
  });
  try {
    const fresh = await freshEditor();
    fresh.select("approved-before-quit");
    await drained();
    expect(fresh.launcher.dock.dataset.state).toBe("done");
    expect(fresh.launcher.isOpen()).toBe(false);
    expect(wire.send.mock.calls.some(([call]) => call.command.type === "workflow.action")).toBe(false);
    fresh.select(null);
  } finally {
    vi.unstubAllGlobals();
    wire.send.mockReset();
  }
});

it("invalidates a transport panel read when the bot changes even without a launcher abort", async () => {
  const reads: Call[] = [];
  wire.send.mockImplementation(call => {
    if (call.command.type === "workflow.panel") reads.push(call);
    else reply(call, { kind: "idle", version: "" });
    return true;
  });
  try {
    const editor = await freshEditor();
    editor.select("first");
    const controller = editor.setWorkflow.mock.lastCall![0]!;
    const pending = controller.loadPanel!(new AbortController().signal);
    const verdict = expect(pending).rejects.toBeInstanceOf(Error);
    const own = reads.at(-1)!;
    editor.select("second");
    replyPanel(own, { kind: "goal", goal: "Only for first" });
    await verdict;
    expect(editor.launcher.isOpen()).toBe(false);
    editor.select(null);
  } finally {
    vi.unstubAllGlobals();
    wire.send.mockReset();
  }
});

it("resends the unsaved draft at rebind even after an older write is acknowledged", async () => {
  const bot = "rebind-draft";
  const writes: Call[] = [];
  wire.send.mockImplementation(call => {
    const { command } = call;
    if (command.type === "workflow.status") reply(call, { kind: "idle", version: "" });
    if (command.type === "workflow.panel") {
      if (command.panel === undefined) replyPanel(call, null);
      else writes.push(call);
    }
    return true;
  });
  try {
    const editor = await freshEditor();
    editor.select(bot);
    editor.launcher.openGoal();
    const input = editor.root.querySelector<HTMLTextAreaElement>(".wf-goal")!;
    const type = (text: string) => {
      input.value = text;
      input.dispatchEvent(new Event("input"));
      input.dispatchEvent(new Event("blur"));
    };
    type("older");
    type("newer");
    expect(writes).toHaveLength(2);
    replyPanel(writes[0]!, { kind: "goal", goal: "older" });
    reply(writes[1]!, undefined, "disconnected");
    await drained();

    editor.select(null);
    // Even the final outgoing flush fails. The next binding must retry the newest text.
    expect(writes.at(-1)).toMatchObject({ flush: true, command: { panel: { goal: "newer" } } });
    reply(writes.at(-1)!, undefined, "disconnected");
    const before = writes.length;
    editor.select(bot);
    expect(writes.slice(before)).toEqual([expect.objectContaining({
      command: { type: "workflow.panel", botId: bot, panel: { kind: "goal", goal: "newer", interrupted: undefined } },
    })]);
    replyPanel(writes.at(-1)!, { kind: "goal", goal: "newer" });
    await drained();

    input.value = "flushed on disconnect";
    // Switching the DOM recreated the textarea.
    const resumed = editor.root.querySelector<HTMLTextAreaElement>(".wf-goal")!;
    resumed.value = input.value;
    resumed.dispatchEvent(new Event("input"));
    for (const disconnect of wire.disconnected) disconnect();
    expect(writes.at(-1)?.command).toMatchObject({ panel: { goal: "flushed on disconnect" } });
    editor.select(bot);
    replyPanel(writes.at(-1)!, { kind: "goal", goal: "flushed on disconnect" });
    await drained();
    editor.select(null);
  } finally {
    vi.unstubAllGlobals();
    wire.send.mockReset();
  }
});

it.each([
  { kind: "planning", request: "00000000-0000-4000-8000-000000000001", goal: "Review" },
  null,
] satisfies WorkflowPanelDraft[])("retries a non-eligible snapshot on switch without a flush grant (%j)", async panel => {
  const writes: Call[] = [];
  wire.send.mockImplementation(call => {
    if (call.command.type === "workflow.panel") {
      if (call.command.panel === undefined) replyPanel(call, null);
      else writes.push(call);
    } else reply(call, { kind: "idle", version: "" });
    return true;
  });
  try {
    const editor = await freshEditor();
    editor.select("switch-with-pending-write");
    editor.setWorkflow.mock.lastCall![0]!.savePanel!(panel);
    editor.select(null);
    expect(writes).toHaveLength(2);
    for (const call of writes) {
      expect(call.command).toMatchObject({ type: "workflow.panel", panel });
      expect(call.flush).toBeUndefined();
      replyPanel(call, panel);
    }
    await drained();
  } finally {
    vi.unstubAllGlobals();
    wire.send.mockReset();
  }
});
