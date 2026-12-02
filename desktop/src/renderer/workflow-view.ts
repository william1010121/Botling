import { isMaintainer, type BotView } from "../contract";
import { workflowRecoveryPaused, workflowWorkers, type WorkflowCard } from "../contract/workflow";
import type { WorkflowCardView, WorkflowDockItem } from "../../../Web/src/workflow-card";

export function workflowCardView(record: WorkflowCard, goal: string, time: number, parentId: string, bots: BotView[]): WorkflowCardView {
  const coordinator = bots.find(bot => bot.id === record.subBotId && bot.parent === parentId && bot.workflow);
  const run = coordinator?.workflow;
  const snapshot = !run || run.endedAt !== undefined ? record.snapshot : undefined;
  const outcome = run?.outcome ?? snapshot?.outcome;
  const workers = snapshot?.workers ?? workflowWorkers(coordinator?.subagentRows ?? []);
  const available = !!coordinator && !coordinator.problem;
  const state = outcome === "completed" ? "done" : outcome ?? (coordinator
    ? workflowState(coordinator) : record.summary ? "done" : "unavailable");
  return {
    name: record.name, subBotId: record.subBotId, goal, state, available,
    startedAt: run?.startedAt ?? snapshot?.startedAt ?? time,
    endedAt: run?.endedAt ?? snapshot?.endedAt,
    latest: coordinator?.problem ?? (outcome ? undefined : coordinator?.workflowProgress?.latest),
    summary: snapshot || !run || outcome ? record.summary : undefined,
    workers, confirmation: outcome ? undefined : workflowConfirmation(coordinator),
    reconciliationPlanId: available ? reconciliationPlanId(coordinator) : undefined,
  };
}

/** Other project chats need updates when their coordinator or its workers change. */
export function workflowViewKey(bot: BotView): string {
  return JSON.stringify([bot.workflow, bot.workflowProgress, bot.working, bot.approvals, bot.problem, bot.subagentRows]);
}

export function canStartWorkflow(bot: BotView): boolean {
  return bot.role === "manager" && !bot.parent && !bot.problem && !!bot.folder && !isMaintainer(bot);
}

export function workflowState(bot: BotView): WorkflowCardView["state"] {
  if (bot.workflow?.outcome) return bot.workflow.outcome === "completed" ? "done" : bot.workflow.outcome;
  if (bot.problem) return "unavailable";
  const review = bot.workflow?.review;
  if (review?.state === "pending") return "confirm";
  if (review?.state === "planning") return "planning";
  if (review?.state === "approved" && review.launch === "ready") return "retry-start";
  if (workflowRecoveryPaused(bot.workflow) && !bot.working) return "start-uncertain";
  if (bot.approvals || bot.workflowProgress?.waiting) return "waiting";
  return bot.working || bot.subagentRows.some(worker => !worker.subBot && worker.status === "running") ? "running" : "idle";
}

function workflowConfirmation(bot?: BotView): WorkflowCardView["confirmation"] {
  const review = bot?.workflow?.review;
  if (!bot || !review || review.state === "planning") return;
  const retry = review.state === "approved" && review.launch === "ready";
  if (review.state === "pending" || retry) return { plan: review.plan, busy: bot.working, retry };
}

function reconciliationPlanId(bot: BotView): string | undefined {
  const run = bot.workflow;
  if (bot.working || run?.outcome === "stopped" || run?.outcome === "completed" || !workflowRecoveryPaused(run)) return;
  if (run?.review?.state === "approved") return run.review.plan.id;
}

/** The live toolbar is independent of which page of the parent chat's history is loaded. */
export function workflowDockItems(botId: string, bots: readonly BotView[]): WorkflowDockItem[] {
  return bots.flatMap(bot => {
    if (bot.parent !== botId || !bot.workflow || bot.problem) return [];
    const state = workflowState(bot);
    if (state === "done" || state === "stopped" || state === "unavailable") return [];
    return [{
      id: bot.id, name: bot.name, state, workers: workflowWorkers(bot.subagentRows),
      confirmation: state === "failed" ? undefined : workflowConfirmation(bot),
      reconciliationPlanId: reconciliationPlanId(bot),
    }];
  });
}
