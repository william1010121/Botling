import { bindInlineWorkflow, type InlineWorkflowController } from "../../../../Web/src/inline-workflow";
import { WorkflowRequestError, type WorkflowController, type WorkflowPlan, type WorkflowRun } from "../../../../Web/src/workflow";
import type { WorkflowRunView, WorkflowStatus } from "../../contract/workflow";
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

class WorkflowChat implements WorkflowController, InlineWorkflowController {
  private readonly lifetime = new AbortController();
  private readonly pending = new Map<string, (reply: Reply) => void>();
  private readonly unsubscribe: () => void;
  private track?: AbortController;
  private active?: string;

  constructor(readonly botId: string) {
    this.unsubscribe = fromShell(message => {
      if (message?.botling === "workflowReply") this.pending.get(message.id)?.(message);
    });
    void this.restore();
  }

  close(): void {
    this.lifetime.abort();
    this.unsubscribe();
  }

  private call(command: ScopedCommand, signal: AbortSignal = this.lifetime.signal): Promise<WorkflowStatus | undefined> {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const abortReason = () => signal.reason?.name === "TimeoutError" ? "planningTimedOut" : "unavailable";
      if (signal.aborted) { reject(new WorkflowRequestError(abortReason())); return; }
      const finish = (status?: WorkflowStatus, error?: ConstructorParameters<typeof WorkflowRequestError>[0]) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        this.pending.delete(id);
        if (error) reject(new WorkflowRequestError(error));
        else resolve(status);
      };
      const cancel = () => finish(undefined, abortReason());
      const timer = setTimeout(() => finish(undefined, "requestTimedOut"), requestTimeout);
      signal.addEventListener("abort", cancel, { once: true });
      this.pending.set(id, reply => finish(reply.status, reply.error));
      if (!toShell({ botling: "workflow", id, command: { ...command, botId: this.botId } })) {
        finish(undefined, "disconnected");
      }
    });
  }

  async pipelineStatus(request: string, after?: string): Promise<WorkflowStatus> {
    const status = await this.call({ type: "workflow.status", request, after, inline: true });
    if (!status) throw new Error("Missing pipeline status.");
    return status;
  }

  async pipelineAction(request: string, action: Parameters<InlineWorkflowController["pipelineAction"]>[1]): Promise<WorkflowStatus> {
    const status = await this.call({ type: "workflow.action", request, action });
    if (!status) throw new Error("Missing pipeline status.");
    return status;
  }

  async plan(goal: string, caller: AbortSignal, previous?: WorkflowPlan, instruction?: string): Promise<WorkflowPlan> {
    const signal = AbortSignal.any([caller, this.lifetime.signal, AbortSignal.timeout(planningTimeout)]);
    const request = crypto.randomUUID();
    await this.call({ type: "workflow.plan", request, goal, ...(previous && instruction ? {
      revision: { request: previous.id, instruction },
    } : {}) }, signal);
    let after: string | undefined;
    while (!signal.aborted) {
      const status = await this.call({ type: "workflow.status", request, after }, signal);
      if (status?.kind === "review") return status.plan;
      if (status?.kind !== "planning") throw new WorkflowRequestError(status?.kind === "unavailable" ? status.reason ?? "notValidated" : "notValidated");
      after = status.version;
    }
    throw new WorkflowRequestError(signal.reason?.name === "TimeoutError" ? "planningTimedOut" : "unavailable");
  }

  async run(plan: WorkflowPlan): Promise<void> {
    const result = await this.call({ type: "workflow.action", request: plan.id, action: "approve" });
    if (result?.kind !== "run") throw new WorkflowRequestError("reviewUnavailable");
    this.follow(result);
  }

  async cancel(): Promise<void> {
    if (!this.active) return;
    const request = this.active;
    const result = await this.call({ type: "workflow.action", request, action: "cancel" });
    if (this.active === request && result?.kind === "run") this.follow(result);
  }

  private async restore(): Promise<void> {
    try {
      const status = await this.call({ type: "workflow.status" });
      if (!this.active && status?.kind === "run") this.follow(status);
    } catch { /* The next chat binding takes a fresh snapshot. */ }
  }

  private follow(status: Extract<WorkflowStatus, { kind: "run" }>): void {
    if (this.lifetime.signal.aborted) return;
    this.track?.abort();
    this.active = status.run.plan.id;
    window.ccb.setWorkflowRun(workflowRun(status.run));
    const track = this.track = new AbortController();
    void this.watch(status, AbortSignal.any([track.signal, this.lifetime.signal]));
  }

  private async watch(status: Extract<WorkflowStatus, { kind: "run" }>, signal: AbortSignal): Promise<void> {
    const request = status.run.plan.id;
    while (!signal.aborted && (status.run.state === "running" || status.run.state === "cancelling")) {
      try {
        const next = await this.call({ type: "workflow.status", request, after: status.version }, signal);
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

let current: WorkflowChat | null = null;
export function setWorkflowChat(botId: string | null): void {
  if ((current?.botId ?? null) !== botId) {
    current?.close();
    current = botId ? new WorkflowChat(botId) : null;
    bindInlineWorkflow(current);
  }
  window.ccb.setWorkflow(current);
}
onTransportDisconnect(() => setWorkflowChat(null));
