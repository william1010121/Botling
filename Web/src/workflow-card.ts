import type { WorkflowWorker } from "../../desktop/src/contract/workflow";
import { formatDuration } from "../../desktop/src/contract/duration";
import { ENGINE_ICONS, ENGINE_NAMES } from "./engine-icons";
import { language, t } from "./i18n";
import { el, iconButton, inlineCard, stateIcons, type CardState } from "./inline-card";

export type { WorkflowWorker };

export interface WorkflowCardView {
  subBotId: string;
  name: string;
  goal: string;
  state: "idle" | "running" | "waiting" | "done" | "failed" | "stopped" | "unavailable";
  available: boolean;
  startedAt: number;
  endedAt?: number;
  latest?: string;
  summary?: string;
  workers: readonly WorkflowWorker[];
}

export interface WorkflowCardHandlers {
  open?(): void;
  stop?(): void;
  resume?(): void;
  remove?(): void;
}

const cardStates: Record<WorkflowCardView["state"], CardState> = {
  idle: "pending", running: "running", waiting: "pending", done: "done", failed: "failed", stopped: "cancelled", unavailable: "failed",
};
const workerStates = { running: "running", completed: "done", failed: "failed", stopped: "cancelled" } as const;

function elapsed(start: number, end?: number): HTMLElement {
  const time = el("span", "wfc-time", formatDuration((end ?? Date.now()) - start, { style: "exact", lang: language() }));
  if (end === undefined) time.dataset.workflowSince = String(start);
  return time;
}

export function refreshWorkflowTimes(root: ParentNode, now: number): void {
  for (const time of root.querySelectorAll<HTMLElement>("[data-workflow-since]")) {
    time.textContent = formatDuration(now - Number(time.dataset.workflowSince), { style: "exact", lang: language() });
  }
}

function workerRow(worker: WorkflowWorker, workflowEnd?: number): HTMLElement {
  const row = el("div", "wfc-worker");
  const engine = el("span", "wfc-engine");
  if (worker.head) {
    engine.title = ENGINE_NAMES[worker.head];
    engine.setAttribute("aria-label", engine.title);
    engine.innerHTML = ENGINE_ICONS[worker.head];
  }
  const state = el("span", "wfc-step-state");
  state.title = t(`workflow.card.${worker.status === "completed" ? "done" : worker.status}`);
  state.dataset.state = workerStates[worker.status];
  state.setAttribute("aria-label", state.title);
  state.innerHTML = stateIcons[workerStates[worker.status]];
  const title = el("span", "wfc-step-title", worker.title);
  title.title = worker.title;
  row.append(engine, title, state, elapsed(worker.startedAt, worker.endedAt ?? workflowEnd));
  return row;
}

export function workflowCard(view: WorkflowCardView, handlers: WorkflowCardHandlers = {}): HTMLElement {
  const actions: HTMLElement[] = [];
  const ended = view.endedAt !== undefined;
  if (view.available) {
    if (handlers.open) actions.push(iconButton("message", t("workflow.card.open"), handlers.open));
    if (view.state === "failed" && handlers.resume) actions.push(iconButton("play", t("workflow.card.resume"), handlers.resume));
    if (ended && handlers.remove) actions.push(iconButton("close", t("workflow.card.remove"), handlers.remove));
    if (!ended && handlers.stop) actions.push(iconButton("stop", t("workflow.card.stop"), handlers.stop));
  }
  const body = view.workers.map(worker => workerRow(worker, view.endedAt));
  if (view.latest) {
    const latest = el("div", "wfc-latest", view.latest);
    latest.title = view.latest;
    body.push(latest);
  }
  if (view.summary) body.push(el("div", "wfc-summary", view.summary));
  const card = inlineCard({
    kind: "workflow", icon: "workflow", title: view.name, actions, body,
    state: cardStates[view.state], statusText: t(`workflow.card.${view.state}`),
    statusIcon: view.state === "waiting" ? "choices" : undefined,
    sub: elapsed(view.startedAt, view.endedAt ?? (view.state === "unavailable" ? view.startedAt : undefined)),
  });
  card.dataset.workflowState = view.state;
  card.querySelector<HTMLElement>(".ic-title")!.title = view.goal;
  return card;
}
