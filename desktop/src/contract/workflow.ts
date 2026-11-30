import type { ModelEngine } from "./model-discovery";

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
  | { kind: "idle" | "planning" | "unavailable" }
  | { kind: "review"; plan: WorkflowPlanView }
  | { kind: "run"; run: WorkflowRunView }
  | { kind: "pipeline"; pipeline: PipelineCardView }
);
