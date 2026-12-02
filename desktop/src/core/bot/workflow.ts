import { WORKFLOW_WORKER_LIMIT, workflowAwaitingReview, type WorkflowRun } from "../../contract/workflow";
import { capabilitiesOf } from "../agent/capabilities";
import type { AgentPort } from "../agent-registry";
import type { AgentHead } from "./types";
import type { Engine } from "../heads";
import type { BotProfile } from "../store/workspace";
import type { WorkerCore, WorkerCoreOptions } from "../worker-core";

const workers = new WeakMap<WorkflowRun, Map<Engine, WorkerCore>>();
export const WORKFLOW_RECOVERY_PAUSED = "Workflow start is unconfirmed. Review the coordinator chat before enabling recovery.";

const finishing = new WeakSet<WorkflowRun>();

type ForkIntent = { source(engine: Engine, cwd: string): string | undefined; userId: string; goal: string };
const forks = new WeakMap<WorkflowRun, ForkIntent>();
const forkedHeads = new WeakMap<AgentHead, Pick<ForkIntent, "userId" | "goal">>();

export function prepareWorkflowFork(workflow: WorkflowRun, intent: ForkIntent): void {
  forks.set(workflow, intent);
}

export function takeWorkflowFork(workflow: WorkflowRun | undefined, engine: Engine, resume: boolean, userId: string | null | undefined, cwd: string) {
  if (!workflow || resume || !capabilitiesOf(engine).forkContext) return;
  const intent = forks.get(workflow);
  if (!intent || intent.userId !== userId) return;
  forks.delete(workflow);
  const source = intent.source(engine, cwd);
  if (source) return { source, goal: intent.goal, userId: intent.userId };
}

export function recordWorkflowFork(head: AgentHead, intent: Pick<ForkIntent, "goal" | "userId">): void {
  forkedHeads.set(head, intent);
}

export function workflowForkGoal(head: AgentHead, userId: string | null): string | undefined {
  const fork = forkedHeads.get(head);
  if (fork && fork.userId === userId) return fork.goal;
}

/** Restore the app's authority and the accepted steps even when the engine starts a fresh session. */
export function workflowTurnNote(run: WorkflowRun | undefined, userId: string | null): string {
  if (!run) return "";
  const review = run.review;
  if (review?.state === "approved") {
    if (review.launch === "ready" && review.plan.id !== userId) {
      return "Workflow status from Botling: the plan is confirmed and its start is pending. The user can retry Start from the workflow card.";
    }
    const steps = JSON.stringify(review.plan.steps).replaceAll("<", "\\u003c");
    return `<workflow_confirmed_plan>
${steps}
</workflow_confirmed_plan>`;
  }
  return review ? "Workflow status from Botling: the user has not confirmed a plan. This turn is for planning."
    : "Workflow status from Botling: this run started before plan confirmation was introduced. Continue execution.";
}

export function registerWorkflowWorkers(profile: BotProfile, engine: Engine, core: WorkerCore): void {
  if (!profile.workflow) return;
  const cores = workers.get(profile.workflow) ?? new Map<Engine, WorkerCore>();
  cores.set(engine, core);
  workers.set(profile.workflow, cores);
}

export function workflowWorkerPolicy(profile: BotProfile, agents?: Pick<AgentPort, "movedInRows">): WorkerCoreOptions["workflow"] {
  const workflow = profile.workflow;
  if (!workflow) return undefined;
  return {
    group: profile.name,
    refuseStart() {
      if (finishing.has(workflow) || workflow.endedAt !== undefined) return "This workflow is ending or has ended.";
      if (workflowAwaitingReview(workflow)) return "Wait for the user to confirm the workflow plan.";
      const cores = workers.get(workflow);
      if (!cores?.size) return "Workflow worker capacity is unavailable.";
      let active = agents?.movedInRows().filter(row => row.status === "running").length ?? 0;
      for (const core of cores.values()) active += core.runningIds().length;
      if (active >= WORKFLOW_WORKER_LIMIT) return `This workflow already has ${WORKFLOW_WORKER_LIMIT} active workers.`;
    },
  };
}

export function workflowEnding(workflow: WorkflowRun): boolean {
  return finishing.has(workflow);
}

/** Serialize completion against other finish calls and against fresh or resumed worker runs. */
export async function drainWorkflow(
  workflow: WorkflowRun, finish: () => Promise<void>, coordinatorExited = false, stopAdopted?: () => Promise<boolean>[],
): Promise<void> {
  if (finishing.has(workflow)) throw new Error("This workflow is already ending.");
  finishing.add(workflow);
  try {
    const cores = workers.get(workflow);
    const stopped = await Promise.allSettled([...cores?.values() ?? []].flatMap(core => core.runningIds().map(id => core.cancelManaged(id))));
    if (!coordinatorExited && stopped.some(result => result.status === "rejected" || !result.value)) {
      throw new Error("Workflow worker cleanup could not be confirmed.");
    }
    const adopted = await Promise.allSettled(stopAdopted?.() ?? []);
    if (!coordinatorExited && adopted.some(result => result.status === "rejected" || !result.value)) {
      throw new Error("Workflow worker cleanup could not be confirmed.");
    }
    await finish();
  } finally {
    finishing.delete(workflow);
  }
}
