import type { WorkflowPlan, WorkflowWorker } from "../../desktop/src/contract/workflow";
import { formatDuration } from "../../desktop/src/contract/duration";
import { ENGINE_ICONS, ENGINE_NAMES } from "./engine-icons";
import { language, t, type Key } from "./i18n";
import { post } from "./bridge";
import { cardButton, el, iconButton, inlineCard, stateIcons, type CardState } from "./inline-card";

export type { WorkflowWorker };

export interface WorkflowCardView {
  subBotId: string;
  name: string;
  goal: string;
  state: "planning" | "confirm" | "retry-start" | "start-uncertain" | "idle" | "running" | "waiting" | "done" | "failed" | "stopped" | "unavailable";
  available: boolean;
  confirmation?: WorkflowConfirmation;
  reconciliationPlanId?: string;
  startedAt: number;
  endedAt?: number;
  latest?: string;
  summary?: string;
  workers: readonly WorkflowWorker[];
}

export interface WorkflowCardHandlers {
  open?(): void;
  begin?(planId: string): void;
  reconcile?(planId: string): void;
  stop?(): void;
  resume?(): void;
  remove?(): void;
}

type WorkflowConfirmation = { plan: WorkflowPlan; busy: boolean; retry?: boolean };

export interface WorkflowDockItem {
  id: string;
  name: string;
  state: Exclude<WorkflowCardView["state"], "done" | "stopped" | "unavailable">;
  confirmation?: WorkflowConfirmation;
  reconciliationPlanId?: string;
  workers: readonly WorkflowWorker[];
}

const cardStates: Record<WorkflowCardView["state"], CardState> = {
  planning: "running", confirm: "pending", "retry-start": "pending", "start-uncertain": "pending",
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

function workerStatus(worker: WorkflowWorker): HTMLElement {
  const state = el("span", "wfc-step-state");
  state.title = t(`workflow.card.${worker.status === "completed" ? "done" : worker.status}`);
  state.dataset.state = workerStates[worker.status];
  state.setAttribute("aria-label", state.title);
  state.innerHTML = stateIcons[workerStates[worker.status]];
  return state;
}

function engineIcon(head: WorkflowWorker["head"]): HTMLElement {
  const engine = el("span", "wfc-engine");
  if (head) {
    engine.title = ENGINE_NAMES[head];
    engine.setAttribute("aria-label", engine.title);
    engine.innerHTML = ENGINE_ICONS[head];
  }
  return engine;
}

function workerRow(worker: WorkflowWorker, workflowEnd?: number): HTMLElement {
  const row = el("div", "wfc-worker");
  const title = el("span", "wfc-step-title", worker.title);
  title.title = worker.title;
  row.append(engineIcon(worker.head), title, workerStatus(worker), elapsed(worker.startedAt, worker.endedAt ?? workflowEnd));
  return row;
}

function planSteps(plan: WorkflowPlan): HTMLElement {
  const list = el("ul", "wfc-plan");
  for (const step of plan.steps) {
    const row = el("li", "wfc-plan-step");
    row.title = step.description;
    const words = el("div", "wfc-plan-words");
    words.append(el("strong", "", step.title), el("span", "wfc-plan-description", step.description));
    row.append(engineIcon(step.engine), words);
    list.append(row);
  }
  return list;
}

function planActions(confirmation: WorkflowConfirmation, handlers: WorkflowCardHandlers): HTMLButtonElement[] {
  const { plan, busy, retry } = confirmation;
  const actions: HTMLButtonElement[] = [];
  const cancel = handlers.stop ? cardButton({ text: t(retry ? "workflow.plan.stopIfStarted" : "workflow.plan.cancel"), onClick: handlers.stop }) : undefined;
  if (cancel) actions.push(cancel);
  if (handlers.open) actions.push(cardButton({ icon: "message", text: t("workflow.plan.adjust"), onClick: handlers.open }));
  if (handlers.begin) {
    actions.push(cardButton({
      text: t(retry ? "workflow.plan.retryStart" : "workflow.plan.start"), kind: "primary", disabled: busy,
      onClick: () => {
        if (cancel) {
          const label = t("workflow.plan.stopIfStarted");
          cancel.firstElementChild!.textContent = label;
          cancel.title = label;
          cancel.setAttribute("aria-label", label);
        }
        handlers.begin?.(plan.id);
      },
    }));
  }
  return actions;
}

export function workflowCard(view: WorkflowCardView, handlers: WorkflowCardHandlers = {}): HTMLElement {
  const actions: HTMLElement[] = [];
  const ended = view.endedAt !== undefined;
  const reconcile = view.reconciliationPlanId;
  if (view.available && !view.confirmation) {
    if (handlers.open) actions.push(iconButton("message", t(view.state === "done" ? "workflow.card.resume" : "workflow.card.open"), handlers.open));
    if (view.state === "failed" && handlers.resume && !reconcile) actions.push(iconButton("play", t("workflow.card.resume"), handlers.resume));
    if (ended && handlers.remove) actions.push(iconButton("close", t("workflow.card.remove"), handlers.remove));
    if (!ended && handlers.stop) actions.push(iconButton("stop", t("workflow.card.stop"), handlers.stop));
  }
  const body = view.confirmation ? [planSteps(view.confirmation.plan)] : view.workers.map(worker => workerRow(worker, view.endedAt));
  if (view.latest) {
    const latest = el("div", view.state === "unavailable" ? "wfc-summary" : "wfc-latest", view.latest);
    latest.title = view.latest;
    body.push(latest);
  }
  if (reconcile) body.push(el("div", "wfc-plan-description", t("workflow.plan.reconcile")));
  if (view.summary) body.push(el("div", "wfc-summary", view.summary));
  const card = inlineCard({
    kind: "workflow", icon: "workflow", title: view.name, actions, body,
    state: cardStates[view.state], statusText: t(`workflow.card.${view.state}`),
    statusIcon: view.state === "waiting" || view.state === "confirm" ? "choices" : undefined,
    buttons: view.available && view.confirmation ? planActions(view.confirmation, handlers)
      : reconcile && handlers.reconcile ? [cardButton({ text: t("workflow.plan.reconciled"), onClick: () => handlers.reconcile?.(reconcile) })] : undefined,
    sub: elapsed(view.startedAt, view.endedAt ?? (view.state === "unavailable" ? view.startedAt : undefined)),
  });
  card.dataset.workflowState = view.state;
  card.querySelector<HTMLElement>(".ic-title")!.title = view.goal;
  return card;
}

const dockStates: Record<WorkflowDockItem["state"], Key> = {
  planning: "workflow.card.planning", confirm: "workflow.card.confirm", "retry-start": "workflow.card.retry-start",
  "start-uncertain": "workflow.card.start-uncertain",
  idle: "workflow.card.idle", running: "workflow.card.running", waiting: "workflow.card.waiting", failed: "workflow.card.failed",
};
const DOCK_COLLAPSED = "botling.workflowDock.collapsed";
const doneCount = (workers: readonly WorkflowWorker[]) => workers.filter(worker => worker.status === "completed").length;
function readDockCollapsed(fallback: boolean): boolean {
  try { return localStorage.getItem(DOCK_COLLAPSED) === "1"; } catch { return fallback; }
}

/** Drawn in the desktop chat document so the native editor remains interactive underneath. */
export class WorkflowDock {
  private readonly root = el("section", "workflow-dock");
  private items: readonly WorkflowDockItem[] = [];
  private botId = "";
  private selectedId: string | undefined;
  private collapsed = false;
  private shownKey = "";

  constructor(host: HTMLElement) {
    this.root.hidden = true;
    host.append(this.root);
    this.root.addEventListener("keydown", event => {
      if (event.key !== "Escape" || this.collapsed) return;
      event.preventDefault();
      event.stopPropagation();
      this.fold(true);
    });
  }

  show(botId: string, items: readonly WorkflowDockItem[]): void {
    if (botId !== this.botId || (!this.items.length && items.length)) {
      this.selectedId = undefined;
      this.collapsed = readDockCollapsed(this.collapsed);
    }
    const key = JSON.stringify([botId, language(), items]);
    if (this.shownKey === key) return;
    this.shownKey = key;
    this.botId = botId;
    this.items = items;
    this.draw();
  }

  private fold(collapsed: boolean): void {
    this.collapsed = collapsed;
    this.draw();
    this.root.querySelector<HTMLButtonElement>(".workflow-ring[aria-pressed='true'], .workflow-ring[aria-expanded]")?.focus();
    try { localStorage.setItem(DOCK_COLLAPSED, collapsed ? "1" : "0"); } catch { return; }
  }

  private ring(label: string, state: WorkflowDockItem["state"], workers: readonly WorkflowWorker[], click: () => void): HTMLButtonElement {
    const progress = state === "confirm" || state === "retry-start" || state === "start-uncertain" ? 100 : workers.length ? Math.round(100 * doneCount(workers) / workers.length) : 0;
    const ring = iconButton("workflow", label, click, "workflow-ring");
    ring.dataset.state = state;
    ring.style.setProperty("--workflow-progress", `${progress}%`);
    return ring;
  }

  private draw(): void {
    const selected = this.items.find(item => item.id === this.selectedId) ?? this.items[0];
    this.selectedId = selected?.id;
    this.root.hidden = !selected;
    this.root.setAttribute("aria-label", t("workflow.dock.title"));
    if (!selected) { this.root.replaceChildren(); return; }

    const active = this.root.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.workflowFocus : undefined;
    const rail = el("div", "workflow-rings");
    if (this.collapsed) {
      const tone = ["failed", "start-uncertain", "retry-start", "confirm", "waiting", "running", "planning", "idle"] as const;
      const state = tone.find(value => this.items.some(item => item.state === value)) ?? selected.state;
      const label = this.items.length === 1 ? selected.name : t("workflow.dock.count", { n: this.items.length });
      const ring = this.ring(`${t("card.expand")} · ${label} · ${t(dockStates[state])}`, state, this.items.flatMap(item => item.workers), () => this.fold(false));
      ring.setAttribute("aria-expanded", "false");
      ring.dataset.workflowFocus = "expand";
      if (this.items.length > 1) ring.append(el("span", "workflow-ring-count", String(this.items.length)));
      rail.append(ring);
      this.root.replaceChildren(rail);
    } else {
      const choices = el("div", "workflow-ring-list");
      for (const item of this.items) {
        const label = `${item.name} · ${t(dockStates[item.state])}`;
        const ring = this.ring(label, item.state, item.workers, () => { this.selectedId = item.id; this.draw(); });
        ring.setAttribute("aria-pressed", String(selected === item));
        ring.dataset.workflowFocus = `ring:${item.id}`;
        choices.append(ring);
      }
      const collapse = iconButton("chevron", t("card.collapse"), () => this.fold(true));
      collapse.dataset.workflowFocus = "collapse";
      rail.append(choices, collapse);
      this.root.replaceChildren(rail, this.details(selected));
    }
    if (active) Array.from(this.root.querySelectorAll<HTMLElement>("[data-workflow-focus]"))
      .find(button => button.dataset.workflowFocus === active)?.focus({ preventScroll: true });
  }

  private details(item: WorkflowDockItem): HTMLElement {
    const details = el("div", "workflow-dock-details");
    const head = el("div", "workflow-dock-head");
    const open = el("button", "workflow-dock-name", item.name);
    open.type = "button";
    open.title = t("workflow.card.open");
    open.dataset.workflowFocus = "open";
    open.addEventListener("click", () => post({ type: "workflowOpen", botID: this.botId, coordinatorID: item.id }));
    const state = el("span", "workflow-dock-state", t(dockStates[item.state]));
    state.dataset.state = item.state;
    head.append(open, state);
    if (item.workers.length) head.append(el("span", "workflow-dock-progress", `${doneCount(item.workers)}/${item.workers.length}`));
    details.append(head);
    if (item.confirmation) {
      const { id: planId } = item.confirmation.plan;
      details.tabIndex = 0;
      details.dataset.workflowFocus = "plan-details";
      details.setAttribute("role", "region");
      details.setAttribute("aria-label", item.name);
      const actions = el("div", "workflow-dock-actions");
      const buttons = planActions(item.confirmation, {
        stop: () => post({ type: "workflowControl", botID: this.botId, coordinatorID: item.id, action: "stop", planId }),
        open: () => post({ type: "workflowOpen", botID: this.botId, coordinatorID: item.id }),
        begin: planId => post({ type: "workflowControl", botID: this.botId, coordinatorID: item.id, action: "begin", planId }),
      });
      buttons.forEach((button, index) => { button.dataset.workflowFocus = `plan:${item.id}:${index}`; });
      actions.append(...buttons);
      details.append(planSteps(item.confirmation.plan), actions);
    } else if (item.workers.length) {
      const steps = el("ul", "workflow-dock-steps");
      for (const worker of item.workers) {
        const row = el("li");
        row.append(workerStatus(worker), el("span", "wfc-step-title", worker.title));
        steps.append(row);
      }
      details.append(steps);
    }
    if (item.reconciliationPlanId) {
      const planId = item.reconciliationPlanId;
      const actions = el("div", "workflow-dock-actions");
      const button = cardButton({
        text: t("workflow.plan.reconciled"),
        onClick: () => post({ type: "workflowControl", botID: this.botId, coordinatorID: item.id, action: "reconcile", planId }),
      });
      button.dataset.workflowFocus = "reconcile";
      actions.append(button);
      details.append(el("div", "wfc-plan-description", t("workflow.plan.reconcile")), actions);
    }
    return details;
  }
}
