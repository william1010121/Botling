import type { WorkflowPlanView, WorkflowReviewStep, WorkflowRunView, WorkflowWorker } from "../../desktop/src/contract/workflow";
import { formatDuration } from "../../desktop/src/contract/duration";
import { ENGINE_ICONS, ENGINE_NAMES } from "./engine-icons";
import { language, t, type Key } from "./i18n";
import { cardButton, el, icon, iconButton, inlineCard, stateIcons, type CardState } from "./inline-card";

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
  const row = el("div", "wfc-step wfc-worker");
  const engine = el("span", "wfc-engine bare");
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

// PipelineRunner cards remain available until their retirement.
/** Steps by the wave they start in: a step waits for every step it needs, so a wave is what can run together. */
function waves(steps: WorkflowReviewStep[]): WorkflowReviewStep[][] {
  const depth = new Map<string, number>();
  const byId = new Map(steps.map((step) => [step.id, step]));
  const of = (step: WorkflowReviewStep): number => {
    const known = depth.get(step.id);
    if (known !== undefined) return known;
    depth.set(step.id, 0);
    const value = step.needs.reduce((max, id) => { const need = byId.get(id); return need ? Math.max(max, of(need) + 1) : max; }, 0);
    depth.set(step.id, value);
    return value;
  };
  const out: WorkflowReviewStep[][] = [];
  for (const step of steps) (out[of(step)] ??= []).push(step);
  return out.filter(Boolean);
}

export type StepRunState = WorkflowRunView["steps"][number]["state"];

/** What the card needs besides the app's views: when it was drawn from a saved run, how long steps took, who got cut off. */
export interface WorkflowRunExtras {
  elapsed?: string;
  /** Per-step elapsed text ("1:12"). */
  times?: Record<string, string>;
  /** The run came back from disk after the app restarted ("14:08" is when it was last seen alive). */
  restoredAt?: string;
  /** Steps the restart cut off: shown, never started again by themselves. */
  interrupted?: string[];
  /** Folded to its head (an old finished card). */
  collapsed?: boolean;
  result?: HTMLElement;
}

export type PipelineCardView =
  | { kind: "proposed"; plan: WorkflowPlanView; starting?: boolean; approvalRequested?: boolean; retrySteps?: string[] }
  | ({ kind: "run"; run: WorkflowRunView } & WorkflowRunExtras);

/** What the buttons do; each is the user's own press. Missing: the button is not drawn. */
export interface PipelineCardHandlers {
  approve?(plan: WorkflowPlanView): void;
  decline?(plan: WorkflowPlanView): void;
  revise?(plan: WorkflowPlanView): void;
  stop?(): void;
  retry?(): void;
  rerun?(): void;
  openReport?(): void;
}

const w = (key: string, values?: Record<string, string | number>) => t(`workflow.${key}` as Key, values);
const c = (key: string, values?: Record<string, string | number>) => t(`wfcard.${key}` as Key, values);

function engineChip(step: WorkflowReviewStep, bare = false): HTMLElement {
  const { engine } = step;
  const chip = el("span", "wfc-engine" + (bare ? " bare" : ""));
  const name = step.effort ? `${step.model} (${step.effort})` : step.model;
  chip.title = Object.hasOwn(ENGINE_NAMES, engine) ? `${ENGINE_NAMES[engine]} · ${name}` : name;
  if (Object.hasOwn(ENGINE_ICONS, engine)) chip.innerHTML = ENGINE_ICONS[engine];
  if (!bare) chip.append(el("span", "", name));
  return chip;
}

function accessMark(step: WorkflowReviewStep): HTMLElement {
  if (step.access !== "write") {
    const mark = el("span", "wfc-access read");
    mark.innerHTML = icon("eye", 15);
    mark.title = w(step.engine === "codex" ? "access.codexRead" : "access.read");
    return mark;
  }
  const unsandboxed = step.workspaceWrite === "unsandboxed";
  const mark = el("span", `wfc-access write${unsandboxed ? " unsandboxed" : ""}`);
  mark.innerHTML = icon(unsandboxed ? "shield" : "pen", 13);
  mark.append(el("span", "", c(unsandboxed ? "writeUnsandboxed" : "writeSandboxed")));
  mark.title = w(unsandboxed ? "access.unsandboxed" : "access.sandboxed");
  return mark;
}

interface RowContext {
  order: Map<string, number>;
  /** Run: each step's state; proposal: undefined. */
  states?: Map<string, WorkflowRunView["steps"][number]>;
  times?: Record<string, string>;
  interrupted?: Set<string>;
  showNeeds: boolean;
}

function stepRow(step: WorkflowReviewStep, ctx: RowContext): HTMLElement {
  const info = ctx.states?.get(step.id);
  const state: StepRunState = info?.state ?? "waiting";
  const row = el("div", `wfc-step is-${state}`);
  row.dataset.step = step.id;
  const mark = el("span", "wfc-st");
  const stateIcon = state === "waiting" ? "pending" : state;
  if (Object.hasOwn(stateIcons, stateIcon)) mark.innerHTML = stateIcons[stateIcon];
  if (ctx.states) mark.title = w(`state.${state === "waiting" ? "pending" : state}` as string);

  const main = el("div", "wfc-main");
  const name = el("div", "wfc-name");
  name.append(el("span", "wfc-num", String(ctx.order.get(step.id))), el("span", "wfc-title", step.id));
  if (ctx.showNeeds && step.needs.length) {
    const steps = step.needs.map((id) => ctx.order.get(id) ?? id).join("、");
    name.append(el("span", "wfc-needs", step.needs.length > 1 ? w("waitAll", { steps }) : w("needs", { steps })));
  }
  main.append(name);
  let note = step.task;
  let tone = "";
  if (state === "done") { note = info?.result ?? step.task; }
  else if (ctx.interrupted?.has(step.id)) { note = c("interrupted"); tone = " bad"; }
  else if (state === "running") { note = info?.result ?? step.task; tone = " live"; }
  else if (state === "failed") { note = info?.result ?? w("state.failed"); tone = " bad"; }
  else if (state === "skipped") {
    const blocker = step.needs.find((id) => ctx.states?.get(id)?.state === "failed" || ctx.states?.get(id)?.state === "skipped");
    note = blocker ? w("skippedBy", { step: ctx.order.get(blocker) ?? blocker }) : w("state.skipped");
  } else if (state === "waiting" && ctx.states) {
    const open = step.needs.filter((id) => ctx.states?.get(id)?.state !== "done");
    note = open.length ? w("waiting", { steps: open.map((id) => ctx.order.get(id)).join("、") }) : step.task;
  }
  const task = el("div", `wfc-task${tone}`, note);
  task.title = note;
  main.append(task);
  if (!ctx.states && step.monitor) main.append(el("div", "wfc-monitor", w("monitor", { minutes: step.monitor.maxMinutes })));

  const side = el("div", "wfc-side");
  side.append(engineChip(step));
  if (!ctx.states || step.access === "write") side.append(accessMark(step));
  const time = ctx.times && Object.hasOwn(ctx.times, step.id) ? ctx.times[step.id] : undefined;
  if (time && state !== "waiting") side.append(el("span", "wfc-time", time));
  row.append(mark, main, side);
  return row;
}

function stepList(steps: WorkflowReviewStep[], states?: RowContext["states"], extra: Partial<RowContext> = {}): HTMLElement {
  const order = new Map(steps.map((step, index) => [step.id, index + 1]));
  const list = el("div", "wfc-steps");
  for (const group of waves(steps)) {
    if (group.length < 2) { list.append(stepRow(group[0]!, { order, states, showNeeds: !states, ...extra })); continue; }
    const kinds = group.map((step) => states?.get(step.id)?.state);
    const wave = el("div", "wfc-wave" + (kinds.includes("running") ? " is-live" : kinds.includes("failed") ? " is-failed" : kinds.length && kinds.every((k) => k === "done") ? " is-done" : ""));
    const head = el("div", "wfc-wave-head");
    head.innerHTML = icon("workflow", 13);
    head.append(el("span", "wfc-wave-title", w("waveRun", { n: group.length })));
    const first = [...group[0]!.needs].sort().join(",");
    const shared = group.every((step) => [...step.needs].sort().join(",") === first);
    if (shared && group[0]!.needs.length) head.append(el("span", "wfc-wave-needs", w("waveWait", { steps: group[0]!.needs.map((id) => order.get(id) ?? id).join("、") })));
    head.append(el("span", "wfc-gap"));
    if (states) head.append(el("span", "wfc-count", w("progress", { done: kinds.filter((k) => k === "done").length, total: group.length })));
    wave.append(head, ...group.map((step) => stepRow(step, { order, states, showNeeds: !shared && !states, ...extra })));
    list.append(wave);
  }
  return list;
}

function segments(steps: WorkflowReviewStep[], states: RowContext["states"]): HTMLElement {
  const box = el("span", "wfc-segs");
  box.setAttribute("role", "img");
  for (const group of waves(steps)) {
    const column = el("span", "wf-seg-col" + (group.length > 1 ? " parallel" : ""));
    for (const step of group) {
      const state = states?.get(step.id)?.state;
      column.append(el("span", `wf-seg is-${!state || state === "waiting" ? "pending" : state}`));
    }
    box.append(column);
  }
  return box;
}

const mmss = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
export { mmss as workflowElapsed };

/** The card for one moment of a workflow. Redraw it with `replaceWith` when the app's view changes: the frame stays put. */
export function pipelineCard(view: PipelineCardView, on: PipelineCardHandlers = {}): HTMLElement {
  if (view.kind === "proposed") return proposedCard(view, on);
  return runCard(view, on);
}

function proposedCard(view: Extract<PipelineCardView, { kind: "proposed" }>, on: PipelineCardHandlers): HTMLElement {
  const { plan } = view;
  const shown = view.retrySteps ? plan.steps.filter(step => view.retrySteps?.includes(step.id)) : plan.steps;
  const widest = Math.max(...waves(shown).map((group) => group.length));
  const order = new Map(shown.map((step, index) => [step.id, index + 1]));
  const body: Node[] = [stepList(shown)];
  const unsandboxed = shown.filter((step) => step.workspaceWrite === "unsandboxed");
  if (unsandboxed.length) {
    const warn = el("div", "ic-alert note");
    warn.setAttribute("role", "note");
    warn.innerHTML = icon("alert", 15);
    warn.append(el("span", "", w("writeWarn", { steps: unsandboxed.map((step) => order.get(step.id)).join("、") })));
    body.push(warn);
  }
  if (view.approvalRequested) body.push(el("div", "ic-alert note", c("approvalRequested")));
  const buttons: HTMLElement[] = [];
  if (on.decline) buttons.push(cardButton({ kind: "ghost", icon: "close", label: c("decline"), onClick: () => on.decline!(plan), disabled: view.starting }));
  if (on.revise) buttons.push(cardButton({ kind: "ghost", icon: "message", label: c("revise"), onClick: () => on.revise!(plan), disabled: view.starting }));
  if (on.approve) buttons.push(cardButton({ kind: "primary", icon: "play", text: view.starting ? w("starting") : c("approve"), disabled: view.starting, onClick: () => on.approve?.(plan) }));
  const noteNode = el("span", "");
  noteNode.style.display = "contents";
  noteNode.innerHTML = icon("folder", 13);
  noteNode.append(el("span", "", plan.workspace));
  noteNode.title = w("workspace", { path: plan.workspace });
  return inlineCard({
    kind: "workflow", icon: "workflow", title: view.retrySteps ? c("retryReview") : plan.goal, state: "pending",
    sub: w("meta", { n: shown.length, p: widest }),
    body, note: noteNode, buttons,
  });
}

function runCard(view: Extract<PipelineCardView, { kind: "run" }>, on: PipelineCardHandlers): HTMLElement {
  const { run } = view;
  const steps = run.plan.steps;
  const states = new Map(run.steps.map((step) => [step.id, step]));
  const done = run.steps.filter((step) => step.state === "done").length;
  const failed = run.steps.find((step) => step.state === "failed");
  const order = new Map(steps.map((step, index) => [step.id, index + 1]));
  const state: CardState = run.state === "cancelling" ? "running" : run.state;
  const interrupted = new Set(view.interrupted ?? []);

  const sub = el("span", "");
  sub.style.display = "contents";
  if (view.restoredAt) {
    sub.innerHTML = icon("history", 12);
    sub.append(el("span", "wfc-restored", c("restored", { time: view.restoredAt })));
  } else {
    sub.append(segments(steps, states), el("span", "", w("progress", { done, total: steps.length })));
    if (view.elapsed) sub.append(el("span", "", view.elapsed));
  }

  const statusText = run.state === "done" ? w("allDone") : run.state === "cancelling" ? w("cancelling") : undefined;
  const body: Node[] = [stepList(steps, states, { times: view.times, interrupted })];
  if (view.result) body.push(view.result);

  let note: string | Node | undefined;
  const buttons: HTMLElement[] = [];
  if (run.state === "running" || run.state === "cancelling") {
    note = c("running", { done, total: steps.length }) + (view.elapsed ? ` · ${view.elapsed}` : "");
    if (on.stop) buttons.push(cardButton({ kind: "danger", icon: "stop", text: w("stop"), disabled: run.state === "cancelling", onClick: on.stop }));
  } else if (run.state === "done") {
    note = view.elapsed ? `${w("progress", { done, total: steps.length })} · ${view.elapsed}` : w("progress", { done, total: steps.length });
    if (run.report && on.openReport) buttons.push(cardButton({ kind: "accent", icon: "report", text: w("report"), onClick: on.openReport }));
  } else if (run.state === "failed") {
    note = failed ? c("failedStep", { step: order.get(failed.id) ?? failed.id }) : w("state.failed");
    if (run.report && on.openReport) buttons.push(cardButton({ kind: "ghost", icon: "report", text: w("report"), onClick: on.openReport }));
    if (on.retry) buttons.push(cardButton({ kind: "primary", icon: "retry", text: c("retry"), onClick: on.retry }));
  } else {
    note = c("cancelledAt", { done, total: steps.length });
    if (run.report && on.openReport) buttons.push(cardButton({ kind: "ghost", icon: "report", text: w("report"), onClick: on.openReport }));
    if (on.rerun) buttons.push(cardButton({ kind: "ghost", icon: "workflow", text: c("rerun"), onClick: on.rerun }));
  }
  const card = inlineCard({
    kind: "workflow", icon: "workflow", title: run.plan.goal, sub, state, statusText,
    body, note, buttons, collapsed: view.collapsed ?? false,
  });
  card.dataset.restored = view.restoredAt ? "true" : "false";
  return card;
}
