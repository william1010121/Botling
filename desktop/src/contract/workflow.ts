import { z } from "zod";
import { ContractId } from "./editor-card";
import type { ModelEngine } from "./model-discovery";

// Store only the goal and pointers into the core's validated pipeline ledger.
export const WorkflowRun = z.strictObject({
  startedAt: z.number(),
  endedAt: z.number().optional(),
  outcome: z.enum(["completed", "failed", "stopped"]).optional(),
});
export type WorkflowRun = z.infer<typeof WorkflowRun>;

export const WORKFLOW_FINISH_TOOL = "app_workflow_finish";
export const WORKFLOW_PROJECT_LIMIT = 3;
export const WORKFLOW_WORKER_LIMIT = 8;
export const WORKFLOW_SUMMARY_BYTES = 4_096;
export const WORKFLOW_SUMMARY_MAX_CHARS = 4_096;
export const WorkflowFinishArgs = z.strictObject({ summary: z.string().trim().min(1).max(WORKFLOW_SUMMARY_MAX_CHARS) });
export const WorkflowCard = z.strictObject({
  subBotId: ContractId,
  name: z.string().max(200),
  summary: z.string().max(WORKFLOW_SUMMARY_MAX_CHARS).optional(),
});
export type WorkflowCard = z.infer<typeof WorkflowCard>;

const goalDraft = z.string().max(4_000);
const revisionDraft = z.string().max(2_000).optional();
const requestId = z.string().uuid();
const interrupted = z.literal(true).optional();
export const WorkflowPanelDraft = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("goal"), goal: goalDraft, interrupted }),
  z.strictObject({ kind: z.literal("planning"), goal: goalDraft, request: requestId, previous: requestId.optional(), draft: revisionDraft }),
  z.strictObject({ kind: z.literal("review"), goal: goalDraft, request: requestId, draft: revisionDraft, interrupted }),
]).nullable();
export type WorkflowPanelDraft = z.infer<typeof WorkflowPanelDraft>;

export const WORKFLOW_COMMANDS = [
  z.strictObject({ type: z.literal("workflow.start"), botId: ContractId, goal: z.string().trim().min(1).max(4_000), requestId }),
  z.strictObject({ type: z.literal("workflow.panel"), botId: ContractId, panel: WorkflowPanelDraft.optional() }),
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
