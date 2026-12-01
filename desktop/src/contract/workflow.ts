import { z } from "zod";
import { ContractId } from "./editor-card";
import { Effort, ModelId, type ModelEngine } from "./model-discovery";
import { EFFORTS_BY_ENGINE } from "./efforts";

const coordinatorEngine = z.enum(["claude", "codex", "agy"]);
const workflowOutcome = z.enum(["completed", "failed", "stopped"]);
export const WorkflowCoordinator = z.strictObject({
  engine: coordinatorEngine, model: ModelId.nullable(), effort: Effort.nullable(),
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
  z.strictObject({ type: z.literal("workflow.plan"), botId: ContractId, request: z.string().uuid(),
    goal: z.string().trim().min(1).max(4_000), revision: z.strictObject({
      request: z.string().uuid(), instruction: z.string().trim().min(1).max(2_000),
    }).optional() }),
  z.strictObject({ type: z.literal("workflow.status"), botId: ContractId, request: z.string().uuid().optional(),
    after: z.string().uuid().optional(), inline: z.literal(true).optional(), includeExpired: z.literal(true).optional() }),
  z.strictObject({ type: z.literal("workflow.action"), botId: ContractId, request: z.string().uuid(), action: z.enum(["approve", "cancel", "request", "cancel-inline", "retry", "dismiss"]) }),
] as const;
export const WorkflowCommand = z.discriminatedUnion("type", WORKFLOW_COMMANDS);

export const WorkflowReplyError = z.enum(["disconnected", "chatChanged", "reviewUnavailable", "unavailable"]);
export type WorkflowReplyError = z.infer<typeof WorkflowReplyError>;
export const WorkflowPlanningFailure = z.enum(["headFailed", "planningStopped", "notValidated"]);
export type WorkflowPlanningFailure = z.infer<typeof WorkflowPlanningFailure>;

export interface WorkflowReviewStep {
  id: string;
  task: string;
  engine: ModelEngine;
  model: string;
  effort: string | null;
  access: "read" | "write";
  workspaceWrite?: false | "sandboxed" | "unsandboxed";
  needs: string[];
  monitor?: { maxMinutes: number; stopOn: "task-terminal" };
}

export interface WorkflowPlanView {
  id: string;
  goal: string;
  workspace: string;
  steps: WorkflowReviewStep[];
}

export interface WorkflowRunView {
  plan: WorkflowPlanView;
  state: "running" | "cancelling" | "done" | "failed" | "cancelled";
  steps: { id: string; state: "waiting" | "running" | "done" | "failed" | "skipped" | "cancelled"; result: string | null }[];
  report: string | null;
  startedAt?: number;
  endedAt?: number;
}

export type PipelineCardView = {
  attempt: string;
  plan: WorkflowPlanView;
  retrySteps?: string[];
} & (
  | { state: "ready"; approvalRequested: boolean }
  | { state: "denied" | "expired" }
  | { state: WorkflowRunView["state"]; run: WorkflowRunView; canRetry: boolean }
);

export type WorkflowStatus = { version: string } & (
  | { kind: "idle" | "planning" }
  | { kind: "unavailable"; reason?: WorkflowPlanningFailure }
  | { kind: "review"; plan: WorkflowPlanView; expired?: true }
  | { kind: "run"; run: WorkflowRunView }
  | { kind: "pipeline"; pipeline: PipelineCardView }
);
