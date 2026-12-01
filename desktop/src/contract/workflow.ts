import { z } from "zod";
import { ContractId } from "./editor-card";
import { Effort, ModelId } from "./model-discovery";
import { EFFORTS_BY_ENGINE } from "./efforts";

const coordinatorEngine = z.enum(["claude", "codex", "agy"]);
const workflowOutcome = z.enum(["completed", "failed", "stopped"]);
export const WorkflowCoordinator = z.strictObject({
  engine: coordinatorEngine, model: ModelId.nullable(), effort: Effort.nullable(), forkContext: z.boolean().optional(),
}).refine(choice => choice.effort === null || EFFORTS_BY_ENGINE[choice.engine].includes(choice.effort));
export type WorkflowCoordinator = z.infer<typeof WorkflowCoordinator>;

export function workflowGoal(text: string): string | undefined {
  const start = text.trimStart();
  return /^\/workflow(?:\s|$)/.test(start) ? start.slice("/workflow".length).trim() : undefined;
}
export const WorkflowRun = z.strictObject({
  startedAt: z.number(),
  endedAt: z.number().optional(),
  outcome: workflowOutcome.optional(),
  lastActivityAt: z.number().optional(),
});
export type WorkflowRun = z.infer<typeof WorkflowRun>;

export const WORKFLOW_FINISH_TOOL = "app_workflow_finish";
export const WORKFLOW_PROJECT_LIMIT = 3;
export const WORKFLOW_WORKER_LIMIT = 8;
export const WORKFLOW_SUMMARY_BYTES = 4_096;
export const WORKFLOW_SUMMARY_MAX_CHARS = 4_096;
export const WorkflowFinishArgs = z.strictObject({ summary: z.string().trim().min(1).max(WORKFLOW_SUMMARY_MAX_CHARS) });
const WorkflowWorker = z.strictObject({
  id: z.string().max(96), title: z.string().max(160), head: coordinatorEngine.nullable(),
  status: z.enum(["running", "completed", "failed", "stopped"]), startedAt: z.number(), endedAt: z.number().nullable(),
});
export type WorkflowWorker = z.infer<typeof WorkflowWorker>;
/** Compact the row for the card and its bounded history frame. */
export function workflowWorkers(rows: readonly (WorkflowWorker & { subBot?: string })[]): WorkflowWorker[] {
  return rows.filter(row => !row.subBot).slice(0, 100).map(({ id, title, head, status, startedAt, endedAt }) =>
    ({ id: id.slice(0, 96), title: title.slice(0, 160), head, status, startedAt, endedAt }));
}

export const WorkflowSnapshot = z.strictObject({
  startedAt: z.number(), endedAt: z.number(), outcome: workflowOutcome, workers: z.array(WorkflowWorker).max(100),
});
export type WorkflowSnapshot = z.infer<typeof WorkflowSnapshot>;

export const WorkflowCard = z.strictObject({
  subBotId: ContractId,
  name: z.string().max(200),
  summary: z.string().max(WORKFLOW_SUMMARY_MAX_CHARS).optional(),
  snapshot: WorkflowSnapshot.optional(),
});
export type WorkflowCard = z.infer<typeof WorkflowCard>;

const requestId = z.string().uuid();
export const WorkflowControl = z.strictObject({
  type: z.literal("workflow.control"), botId: ContractId, subBotId: ContractId, action: z.enum(["stop", "remove", "continue"]),
});
export const WORKFLOW_COMMANDS = [
  z.strictObject({ type: z.literal("workflow.start"), botId: ContractId, goal: z.string().trim().min(1).max(4_000), requestId, coordinator: WorkflowCoordinator.optional() }),
  WorkflowControl,
] as const;
