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
export const WORKFLOW_PLAN_TOOL = "app_workflow_plan";
export const WORKFLOW_FINISH_TOOL = "app_workflow_finish";
export const WORKFLOW_START_TOOL = "app_workflow_start";
export const WORKFLOW_MOVE_WORKERS_TOOL = "app_workflow_move_workers";
export const WORKFLOW_HANDOFF_TOOL = "app_workflow_handoff";
export const PROJECT_WORKFLOW_TOOLS = [WORKFLOW_START_TOOL, WORKFLOW_MOVE_WORKERS_TOOL, WORKFLOW_HANDOFF_TOOL] as const;
export type ProjectWorkflowTool = typeof PROJECT_WORKFLOW_TOOLS[number];
export function isProjectWorkflowTool(name: string): name is ProjectWorkflowTool {
  return PROJECT_WORKFLOW_TOOLS.some(tool => tool === name);
}
export const WORKFLOW_PROJECT_LIMIT = 3;
export const WORKFLOW_WORKER_LIMIT = 8;

const PlanStep = z.strictObject({
  title: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(240),
  engine: coordinatorEngine,
});
export const WorkflowPlanArgs = z.strictObject({ steps: z.array(PlanStep).min(1).max(WORKFLOW_WORKER_LIMIT) });
export const WorkflowPlan = WorkflowPlanArgs.extend({ id: z.uuid() });
export type WorkflowPlan = z.infer<typeof WorkflowPlan>;
const WorkflowReview = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("planning") }),
  z.strictObject({ state: z.literal("pending"), plan: WorkflowPlan }),
  z.strictObject({
    state: z.literal("approved"), plan: WorkflowPlan,
    launch: z.enum(["ready", "attempted", "settled"]).optional(),
    reconciled: z.literal(true).optional(),
  }),
]);

export const WorkflowRun = z.strictObject({
  startedAt: z.number(),
  endedAt: z.number().optional(),
  outcome: workflowOutcome.optional(),
  lastActivityAt: z.number().optional(),
  review: WorkflowReview.optional(),
});
export type WorkflowRun = z.infer<typeof WorkflowRun>;

/** Saved runs created before plan review keep their existing execution state. */
export function workflowAwaitingReview(run: WorkflowRun | undefined): boolean {
  const review = run?.review;
  return !!review && (review.state !== "approved" || review.launch === "ready");
}

/** A human reconciliation permits future recovery while retaining the original dispatch evidence. */
export function workflowRecoveryPaused(run: WorkflowRun | undefined): boolean {
  const review = run?.review;
  return review?.state === "approved" && review.launch === "attempted" && review.reconciled !== true;
}

export function workflowStartState(run: WorkflowRun | undefined, userId: string | null | undefined) {
  const review = run?.review;
  return review?.state === "approved" && review.plan.id === userId ? review.launch : undefined;
}

export function isWorkflowTool(name: string): name is typeof WORKFLOW_PLAN_TOOL | typeof WORKFLOW_FINISH_TOOL {
  return name === WORKFLOW_PLAN_TOOL || name === WORKFLOW_FINISH_TOOL;
}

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

const requestId = z.uuid();
const workflowGoalText = z.string().trim().min(1).max(4_000);
export const WorkflowStartToolArgs = z.strictObject({ goal: workflowGoalText, requestId, engine: coordinatorEngine.optional() });
export const WorkflowMoveWorkersArgs = z.strictObject({
  subBotId: ContractId, taskIds: z.array(z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:-]+$/)).min(1).max(WORKFLOW_WORKER_LIMIT),
});
export const WorkflowHandoffArgs = z.strictObject({ subBotId: ContractId, task: workflowGoalText, requestId });

export const WorkflowControl = z.strictObject({
  type: z.literal("workflow.control"), botId: ContractId, subBotId: ContractId,
  action: z.enum(["stop", "remove", "continue", "begin", "reconcile"]), planId: z.uuid().optional(),
}).refine(cmd => cmd.action === "begin" || cmd.action === "reconcile" ? cmd.planId !== undefined : cmd.action === "stop" || cmd.planId === undefined);
export const WORKFLOW_COMMANDS = [
  z.strictObject({ type: z.literal("workflow.start"), botId: ContractId, goal: workflowGoalText, requestId, coordinator: WorkflowCoordinator.optional() }),
  WorkflowControl,
] as const;
