import { WORKFLOW_WORKER_LIMIT, type WorkflowRun } from "../../contract/workflow";
import type { Engine } from "../heads";
import type { BotProfile } from "../store/workspace";
import type { WorkerCore, WorkerCoreOptions } from "../worker-core";

const workers = new WeakMap<WorkflowRun, Map<Engine, WorkerCore>>();
const finishing = new WeakSet<WorkflowRun>();

export function registerWorkflowWorkers(profile: BotProfile, engine: Engine, core: WorkerCore): void {
  if (!profile.workflow) return;
  const cores = workers.get(profile.workflow) ?? new Map<Engine, WorkerCore>();
  cores.set(engine, core);
  workers.set(profile.workflow, cores);
}

export function workflowWorkerPolicy(profile: BotProfile): WorkerCoreOptions["workflow"] {
  const workflow = profile.workflow;
  if (!workflow) return undefined;
  return {
    group: profile.name,
    refuseStart() {
      if (finishing.has(workflow) || workflow.endedAt !== undefined) return "This workflow is ending or has ended.";
      const cores = workers.get(workflow);
      if (!cores?.size) return "Workflow worker capacity is unavailable.";
      let active = 0;
      for (const core of cores.values()) active += core.runningIds().length;
      if (active >= WORKFLOW_WORKER_LIMIT) return `This workflow already has ${WORKFLOW_WORKER_LIMIT} active workers.`;
    },
  };
}

export function workflowEnding(workflow: WorkflowRun): boolean {
  return finishing.has(workflow);
}

/** Serialize completion against other finish calls and against fresh or resumed worker runs. */
export async function drainWorkflow(workflow: WorkflowRun, finish: () => Promise<void>, coordinatorExited = false): Promise<void> {
  if (finishing.has(workflow)) throw new Error("This workflow is already ending.");
  finishing.add(workflow);
  try {
    const cores = workers.get(workflow);
    const stopped = await Promise.allSettled([...cores?.values() ?? []].flatMap(core => core.runningIds().map(id => core.cancelManaged(id))));
    if (!coordinatorExited && stopped.some(result => result.status === "rejected" || !result.value)) {
      throw new Error("Workflow worker cleanup could not be confirmed.");
    }
    await finish();
  } finally {
    finishing.delete(workflow);
  }
}
