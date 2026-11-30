import { z } from "zod";
import { ContractId } from "./editor-card";
import type { ModelEngine } from "./model-discovery";

export const WORKFLOW_COMMANDS = [
  z.strictObject({ type: z.literal("workflow.plan"), botId: ContractId, request: z.string().uuid(),
    goal: z.string().trim().min(1).max(4_000), revision: z.strictObject({
      request: z.string().uuid(), instruction: z.string().trim().min(1).max(2_000),
    }).optional() }),
  z.strictObject({ type: z.literal("workflow.status"), botId: ContractId, request: z.string().uuid().optional(), after: z.string().uuid().optional(), inline: z.literal(true).optional() }),
  z.strictObject({ type: z.literal("workflow.action"), botId: ContractId, request: z.string().uuid(), action: z.enum(["approve", "cancel", "request", "cancel-inline", "retry"]) }),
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
  | { kind: "review"; plan: WorkflowPlanView }
  | { kind: "run"; run: WorkflowRunView }
  | { kind: "pipeline"; pipeline: PipelineCardView }
);
