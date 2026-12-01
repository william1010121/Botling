import { isMaintainer, type BotView } from "../contract";
import { workflowWorkers, type WorkflowCard } from "../contract/workflow";
import type { WorkflowCardView } from "../../../Web/src/workflow-card";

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
    latest: outcome ? undefined : coordinator?.workflowProgress?.latest,
    summary: snapshot || !run || outcome ? record.summary : undefined,
    workers,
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
  if (bot.approvals || bot.workflowProgress?.waiting) return "waiting";
  return bot.working || bot.subagentRows.some(worker => !worker.subBot && worker.status === "running") ? "running" : "idle";
}
