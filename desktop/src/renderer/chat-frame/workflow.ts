import { bindInlineWorkflow, type InlineWorkflowController } from "../../../../Web/src/inline-workflow";
import { WorkflowRequestError, type WorkflowController, type WorkflowPlan, type WorkflowRun, type WorkflowRestoredPanel } from "../../../../Web/src/workflow";
import type { WorkflowPanelDraft, WorkflowRunView, WorkflowStatus } from "../../contract/workflow";
import type { FrameMessage, ShellMessage } from "./protocol";
import { fromShell, onTransportDisconnect, toShell } from "./transport";

type Command = Extract<FrameMessage, { botling: "workflow" }>["command"];
type ScopedCommand<T = Command> = T extends Command ? Omit<T, "botId"> : never;
type Reply = Extract<ShellMessage, { botling: "workflowReply" }>;

const requestTimeout = 15_000;
const planningTimeout = 10 * 60_000;

export function workflowRun(view: WorkflowRunView): WorkflowRun {
  const seconds = view.startedAt === undefined ? null : Math.max(0, Math.floor(((view.endedAt ?? Date.now()) - view.startedAt) / 1000));
  return {
    goal: view.plan.goal,
    steps: view.plan.steps,
    progress: new Map(view.steps.map(step => [step.id, {
      state: step.state === "waiting" ? "pending" : step.state,
      ...(step.state === "failed" && step.result ? { note: step.result } : {}),
    }])),
    state: view.state,
    elapsed: seconds === null ? "" : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`,
    report: view.report,
  };
}

// The editor document stays mounted when a page covers the chat or another bot uses it.
const chats = new Map<string, WorkflowChat>();
let current: WorkflowChat | null = null;
let binding = new AbortController();
let connection = new AbortController();
const pending = new Map<string, (reply: Reply) => void>();
fromShell(message => {
  if (message?.botling === "workflowReply") pending.get(message.id)?.(message);
});

function workflowAbortError(signal: AbortSignal): WorkflowRequestError {
  if (signal.reason instanceof WorkflowRequestError) return signal.reason;
  return new WorkflowRequestError(signal.reason?.name === "TimeoutError" ? "planningTimedOut" : "unavailable");
}

function waitForBindingChange(shown: AbortSignal, signal: AbortSignal): Promise<void> {
  const changed = AbortSignal.any([shown, signal]);
  return changed.aborted ? Promise.resolve() : new Promise(resolve => {
    changed.addEventListener("abort", () => resolve(), { once: true });
  });
}

class WorkflowChat implements WorkflowController, InlineWorkflowController {
  private track?: AbortController;
  private active?: string;
  private unsaved?: { panel: WorkflowPanelDraft };

  constructor(readonly botId: string) {}

  private call(command: ScopedCommand, signal: AbortSignal = binding.signal, flush?: true): Promise<Reply> {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(workflowAbortError(signal)); return; }
      const finish = (reply?: Reply, error: WorkflowRequestError["reason"] | undefined = reply?.error) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        pending.delete(id);
        if (reply && !error) resolve(reply);
        else reject(new WorkflowRequestError(error ?? "unavailable"));
      };
      const cancel = () => finish(undefined, workflowAbortError(signal).reason);
      const timer = setTimeout(() => finish(undefined, "requestTimedOut"), requestTimeout);
      signal.addEventListener("abort", cancel, { once: true });
      pending.set(id, finish);
      if (!toShell({ botling: "workflow", id, command: { ...command, botId: this.botId }, ...(flush && { flush }) })) finish(undefined, "disconnected");
    });
  }

  async pipelineStatus(request: string, after?: string): Promise<WorkflowStatus> {
    const { status } = await this.call({ type: "workflow.status", request, after, inline: true });
    if (!status) throw new Error("Missing pipeline status.");
    return status;
  }

  async pipelineAction(request: string, action: Parameters<InlineWorkflowController["pipelineAction"]>[1]): Promise<WorkflowStatus> {
    const { status } = await this.call({ type: "workflow.action", request, action });
    if (!status) throw new Error("Missing pipeline status.");
    return status;
  }

  async plan(goal: string, caller: AbortSignal, previous?: WorkflowPlan, instruction?: string, request = crypto.randomUUID()): Promise<WorkflowPlan> {
    const signal = AbortSignal.any([caller, connection.signal, AbortSignal.timeout(planningTimeout)]);
    let started = false;
    let after: string | undefined;
    while (!signal.aborted) {
      const shown = binding.signal;
      if (current !== this) {
        await waitForBindingChange(shown, signal);
        continue;
      }
      // A status already in flight can complete while away. Subsequent reads wait until
      // this bot is shown again, since the shell only accepts calls for the visible chat.
      try {
        if (!started) {
          await this.call({ type: "workflow.plan", request, goal, ...(previous && instruction ? {
            revision: { request: previous.id, instruction },
          } : {}) }, signal);
          started = true;
          continue;
        }
        const { status } = await this.call({ type: "workflow.status", request, after }, signal);
        if (signal.aborted) break;
        if (status?.kind === "review") return status.plan;
        if (status?.kind !== "planning") throw new WorkflowRequestError(status?.kind === "unavailable" ? status.reason ?? "notValidated" : "notValidated");
        after = status.version;
      } catch (error) {
        // The shell can switch chats before its next state reaches this document. A
        // quick round trip may be batched into one update and leave the binding unchanged.
        if (!(error instanceof WorkflowRequestError) || error.reason !== "chatChanged") throw error;
        await waitForBindingChange(shown, AbortSignal.any([signal, AbortSignal.timeout(1_000)]));
      }
    }
    throw workflowAbortError(signal);
  }

  async run(plan: WorkflowPlan): Promise<void> {
    const { status: result } = await this.call({ type: "workflow.action", request: plan.id, action: "approve" }, connection.signal);
    if (result?.kind !== "run") throw new WorkflowRequestError("reviewUnavailable");
    this.follow(result);
  }

  async cancel(): Promise<void> {
    if (!this.active) return;
    const request = this.active;
    const { status: result } = await this.call({ type: "workflow.action", request, action: "cancel" });
    if (this.active === request && result?.kind === "run") this.follow(result);
  }

  async dismissRun(): Promise<void> {
    const request = this.active;
    if (!request) return;
    const { status } = await this.call({ type: "workflow.action", request, action: "dismiss" }, connection.signal);
    if (status?.kind !== "idle") throw new WorkflowRequestError("unavailable");
    if (this.active !== request) return;
    this.active = undefined;
    this.track?.abort();
    if (current === this) window.ccb.setWorkflowRun(null);
  }

  savePanel(panel: WorkflowPanelDraft, switching?: true): void {
    this.unsaved = { panel };
    this.flushPanel(switching);
  }

  flushPanel(switching?: true): void {
    const saved = this.unsaved;
    if (!saved || current !== this) return;
    const flush = saved.panel?.kind === "goal" || saved.panel?.kind === "review" ? switching : undefined;
    void this.call({ type: "workflow.panel", panel: saved.panel }, connection.signal, flush).then(reply => {
      if (this.unsaved === saved && reply.panel !== undefined) this.unsaved = undefined;
    }).catch(() => { /* Keep the latest draft for the next binding. */ });
  }

  async loadPanel(signal: AbortSignal): Promise<WorkflowRestoredPanel> {
    const live = AbortSignal.any([signal, binding.signal, connection.signal]);
    const { panel } = await this.call({ type: "workflow.panel" }, live);
    if (panel === undefined) throw new WorkflowRequestError("unavailable");
    if (panel === null) return null;
    if (panel.kind === "goal") return { kind: "goal", goal: panel.goal, error: panel.interrupted ? "planningInterrupted" : undefined };

    const read = (request: string) => this.call({ type: "workflow.status", request, includeExpired: true }, live);
    const { status } = await read(panel.request);
    if (status?.kind === "run") return null;
    if (status?.kind === "review") return {
      kind: "review", plan: status.plan, expired: status.expired,
      draft: panel.kind === "review" ? panel.draft : undefined,
      error: panel.kind === "review" && panel.interrupted ? "planningInterrupted" : undefined,
    };
    if (panel.kind === "planning" && panel.previous) {
      const { status: previous } = await read(panel.previous);
      if (previous?.kind === "review") return {
        kind: "review", plan: previous.plan, expired: previous.expired, draft: panel.draft, error: "planningInterrupted",
      };
    }
    return { kind: "goal", goal: panel.goal, error: panel.kind === "planning" ? "planningInterrupted" : "reviewUnavailable" };
  }

  async restore(signal: AbortSignal): Promise<void> {
    this.flushPanel();
    const request = this.active;
    try {
      const { status } = await this.call({ type: "workflow.status", request }, signal);
      if (!signal.aborted && this.active === request && status?.kind === "run") this.follow(status);
    } catch { /* The next chat binding takes a fresh snapshot. */ }
  }

  private follow(status: Extract<WorkflowStatus, { kind: "run" }>): void {
    this.active = status.run.plan.id;
    if (current !== this) return;
    this.track?.abort();
    window.ccb.setWorkflowRun(workflowRun(status.run));
    const track = this.track = new AbortController();
    void this.watch(status, AbortSignal.any([track.signal, binding.signal]));
  }

  private async watch(status: Extract<WorkflowStatus, { kind: "run" }>, signal: AbortSignal): Promise<void> {
    const request = status.run.plan.id;
    while (!signal.aborted && (status.run.state === "running" || status.run.state === "cancelling")) {
      try {
        const { status: next } = await this.call({ type: "workflow.status", request, after: status.version }, signal);
        if (signal.aborted) return;
        if (next?.kind !== "run") { window.ccb.setWorkflowRun(null); return; }
        status = next;
        window.ccb.setWorkflowRun(workflowRun(next.run));
      } catch {
        if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 1_000));
      }
    }
  }
}

export function setWorkflowChat(botId: string | null): void {
  if (connection.signal.aborted) connection = new AbortController();
  else if ((current?.botId ?? null) === botId) {
    window.ccb.setWorkflow(current);
    return;
  }
  if (current && current.botId !== botId && !window.ccb.flushWorkflowDraft?.(true)) current.flushPanel(true);
  binding.abort();
  binding = new AbortController();
  let next = botId === null ? null : chats.get(botId);
  if (botId !== null && !next) {
    next = new WorkflowChat(botId);
    chats.set(botId, next);
  }
  current = next ?? null;
  bindInlineWorkflow(current);
  window.ccb.setWorkflow(current);
  void current?.restore(binding.signal);
}

onTransportDisconnect(() => {
  // Leave the current composer attached so an interrupted attempt can show its error and draft.
  window.ccb.flushWorkflowDraft?.();
  const error = new WorkflowRequestError("disconnected");
  connection.abort(error);
  binding.abort(error);
  bindInlineWorkflow(null);
});
