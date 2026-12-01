// The workflow button in the input box's toolbar, the panel it opens (describe → the head plans → review and run) and the
// progress dock over the box once a run is going. It is the face of the app's PipelineRunner (`app_pipeline_preflight` /
// `_run` / `_status` / `_cancel` and the one-click approval card): the page only draws views and calls a `WorkflowController`;
// the app owns the plan, the approval and the run. With no controller the button stays hidden.
import type { WorkflowPanelDraft, WorkflowPlanningFailure, WorkflowPlanView, WorkflowReplyError, WorkflowReviewStep } from "../../desktop/src/contract/workflow";
import { ENGINE_ICONS, ENGINE_NAMES, type EngineKey } from "./engine-icons";
import { t, type Key } from "./i18n";

export type StepState = "pending" | "running" | "done" | "failed" | "skipped" | "cancelled";
export type WorkflowStep = WorkflowReviewStep;
export type WorkflowPlan = WorkflowPlanView;
export interface StepProgress { state: StepState; note?: string }
export interface WorkflowRun {
  goal: string;
  steps: WorkflowStep[];
  progress: ReadonlyMap<string, StepProgress>;
  elapsed: string;
  state: "running" | "cancelling" | "done" | "failed" | "cancelled";
  report: string | null;
}

export interface WorkflowController {
  plan(goal: string, signal: AbortSignal, plan?: WorkflowPlan, instruction?: string, request?: string): Promise<WorkflowPlan>;
  run(plan: WorkflowPlan): Promise<void>;
  cancel(): Promise<void>;
  dismissRun?(): void | Promise<void>;
  savePanel?(panel: WorkflowPanelDraft, switching?: true): void;
  loadPanel?(signal: AbortSignal): Promise<WorkflowRestoredPanel>;
}

type WorkflowError = WorkflowReplyError | WorkflowPlanningFailure | "requestTimedOut" | "planningTimedOut" | "planningInterrupted" | "reviewExpired";

export class WorkflowRequestError extends Error {
  constructor(readonly reason: WorkflowError) { super(reason); }
}

function workflowError(error: unknown): WorkflowError {
  return error instanceof WorkflowRequestError ? error.reason : "unavailable";
}

const svg = (body: string, size = 16, extra = "") => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${body}</svg>`;
const forkBody = `<circle cx="5.5" cy="12" r="2.2"/><circle cx="18.5" cy="5.5" r="2.2"/><circle cx="18.5" cy="18.5" r="2.2"/><path d="M7.7 12h3c2.6 0 2.4-6.5 5.6-6.5M7.7 12h3c2.6 0 2.4 6.5 5.6 6.5"/>`;
export const workflowIcon = svg(forkBody);
const icons = {
  fork: svg(forkBody, 13),
  close: svg(`<path d="M6 6l12 12M18 6 6 18"/>`, 14),
  chevron: svg(`<path d="m6 9 6 6 6-6"/>`, 14),
  caret: svg(`<path d="m7 10 5 5 5-5"/>`, 11, 'stroke-width="2.4"'),
  play: svg(`<path d="M7 5.5v13l11-6.5z" fill="currentColor"/>`, 14),
  stop: svg(`<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/>`, 14),
  spark: svg(`<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z" fill="currentColor" stroke="none"/>`, 14),
  send: svg(`<path d="M12 19V5M6 11l6-6 6 6"/>`, 14, 'stroke-width="2.4"'),
  read: svg(`<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.6"/>`, 14),
  write: svg(`<path d="M4 20l1-4L16.5 4.5a2 2 0 0 1 3 3L8 19z"/>`, 14),
  report: svg(`<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5M10 13h6M10 17h4"/>`, 14),
  state: {
    pending: svg(`<circle cx="12" cy="12" r="8" stroke-dasharray="3 3.6"/>`, 16),
    running: svg(`<circle cx="12" cy="12" r="8" opacity=".22"/><path d="M12 4a8 8 0 0 1 8 8"/>`, 16, 'class="wf-spin"'),
    done: svg(`<circle cx="12" cy="12" r="9" fill="currentColor" stroke="none"/><path d="m8 12.4 2.8 2.8L16.2 9.6" stroke="var(--ground)" stroke-width="2.4"/>`, 16),
    failed: svg(`<circle cx="12" cy="12" r="9" fill="currentColor" stroke="none"/><path d="M9 9l6 6M15 9l-6 6" stroke="var(--ground)" stroke-width="2.4"/>`, 16),
    skipped: svg(`<circle cx="12" cy="12" r="8"/><path d="M8.5 12h7"/>`, 16),
    cancelled: svg(`<circle cx="12" cy="12" r="8"/><path d="M8.5 12h7"/>`, 16),
  } satisfies Record<StepState, string>,
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}
function iconButton(cls: string, html: string, label: string, onClick: () => void): HTMLButtonElement {
  const button = el("button", cls);
  button.type = "button";
  button.innerHTML = html;
  button.title = label;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", onClick);
  return button;
}
function engineMark(engine: EngineKey): HTMLElement {
  const mark = el("span", "wf-engine-mark");
  mark.title = ENGINE_NAMES[engine];
  mark.innerHTML = ENGINE_ICONS[engine];
  return mark;
}
const w = (key: string, values?: Record<string, string | number>) => t(`workflow.${key}` as Key, values);

/** Steps by the wave they start in: a step waits for every step it needs, so a wave is what can run together. */
export function waves(steps: WorkflowStep[]): WorkflowStep[][] {
  const depth = new Map<string, number>();
  const byId = new Map(steps.map((step) => [step.id, step]));
  const of = (step: WorkflowStep): number => {
    const known = depth.get(step.id);
    if (known !== undefined) return known;
    depth.set(step.id, 0);
    const value = step.needs.reduce((max, id) => { const need = byId.get(id); return need ? Math.max(max, of(need) + 1) : max; }, 0);
    depth.set(step.id, value);
    return value;
  };
  const out: WorkflowStep[][] = [];
  for (const step of steps) (out[of(step)] ??= []).push(step);
  return out.filter(Boolean);
}

/** What every step in `group` waits for, when it is the same for all (else null: each shows its own). */
function sharedNeeds(group: WorkflowStep[]): string[] | null {
  const key = (step: WorkflowStep) => [...step.needs].sort().join(",");
  return group.every((step) => key(step) === key(group[0])) ? group[0].needs : null;
}

function getStepProgress(run: WorkflowRun, id: string): StepProgress | undefined {
  return run.progress.get(id);
}

type GoalStage = { kind: "goal"; goal: string; error?: WorkflowError };
type ReviewStage = { kind: "review"; plan: WorkflowPlan; error?: WorkflowError; draft?: string; expired?: true };
export type WorkflowRestoredPanel = GoalStage | ReviewStage | null;
type Stage = GoalStage | { kind: "planning"; goal: string; request: string }
  | (ReviewStage & ({ busy?: "starting" } | { busy: "revising"; request: string }));

type WorkflowPanelState = { stage: Stage | null; attempt?: AbortController; initialized?: true };

export class WorkflowLauncher {
  readonly button: HTMLButtonElement;
  readonly dock: HTMLElement;
  private panel: HTMLElement | null = null;
  // The transport gives each bot a stable controller while the chat page lives.
  private readonly panels = new WeakMap<WorkflowController, WorkflowPanelState>();
  private panelState: WorkflowPanelState = { stage: null };
  private controller: WorkflowController | null = null;
  private run: WorkflowRun | null = null;
  private expanded = false;
  private reportOpen = false;
  private cancelling = false;
  private dockError = false;
  private dismissing?: WorkflowRun;
  private hydration?: AbortController;
  private draftTimer?: ReturnType<typeof setTimeout>;
  private queuedDraft?: Stage;
  private menu: HTMLElement | null = null;
  private lifetime: AbortController | null = null;

  constructor(private readonly root: HTMLElement, private readonly seed: () => string = () => "") {
    this.button = el("button", "workflow-open");
    this.button.type = "button";
    this.button.hidden = true;
    this.button.innerHTML = workflowIcon;
    this.button.setAttribute("aria-haspopup", "dialog");
    this.button.setAttribute("aria-expanded", "false");
    this.button.addEventListener("click", () => (this.panel ? this.close() : this.openGoal()));
    this.dock = el("div", "workflow-dock");
    this.dock.hidden = true;
  }

  /** The app's controller, or null where the chat cannot run workflows (the button then hides). */
  setController(controller: WorkflowController | null): void {
    if (this.controller !== controller) {
      this.flushDraft();
      this.hydration?.abort();
      this.hydration = undefined;
      this.hidePanel();
      this.setRun(null, false);
      this.controller = controller;
      this.panelState = (controller && this.panels.get(controller)) || { stage: null };
      if (controller) this.panels.set(controller, this.panelState);
      if (this.panelState.stage) this.renderPanel(this.panelState.stage, false);
    }
    if (controller?.loadPanel && !this.panelState.initialized && !this.hydration) {
      const hydration = this.hydration = new AbortController();
      void controller.loadPanel(hydration.signal).then(stage => {
        if (hydration.signal.aborted) return;
        this.panelState.initialized = true;
        if (!stage) return;
        this.panelState.stage = stage;
        // Commit the fallback so a late reply from the old document cannot reopen it.
        if (stage.error === "planningInterrupted") this.savePanel(stage);
        this.renderPanel(stage, false);
      }).catch(() => { /* Rebinding can request the saved panel again. */ }).finally(() => {
        if (this.hydration === hydration) this.hydration = undefined;
      });
    }
    this.button.hidden = !controller;
    const label = w("open");
    this.button.title = label;
    this.button.setAttribute("aria-label", label);
  }

  isOpen(): boolean { return !!this.panel; }

  close(focus = true): void {
    this.invalidateAttempt();
    if (this.panelState.initialized) this.show(null);
    else {
      this.panelState.stage = null;
      this.hidePanel();
    }
    if (focus) this.button.focus();
  }

  private hidePanel(): void {
    this.closeMenu();
    this.lifetime?.abort();
    this.lifetime = null;
    this.panel?.remove();
    this.panel = null;
    this.button.setAttribute("aria-expanded", "false");
  }

  openGoal(goal = this.seed()): void {
    const stage: GoalStage = { kind: "goal", goal: goal.slice(0, 4_000) };
    if (this.controller?.loadPanel && !this.panelState.initialized) {
      // Opening the editor is provisional until the read succeeds or the user edits/submits.
      this.panelState.stage = stage;
      this.renderPanel(stage, true);
    } else this.show(stage);
  }

  /** Shows the head's plan for review (also what the planning call returns). */
  showPlan(plan: WorkflowPlan): void { this.show({ kind: "review", plan }); }

  private invalidateAttempt(): void {
    const { attempt } = this.panelState;
    this.panelState.attempt = undefined;
    attempt?.abort();
  }

  /** The newest status from the app (`app_pipeline_status`); null clears the dock. */
  setRun(run: WorkflowRun | null, expanded = this.expanded): void {
    if (!run) { this.reportOpen = false; this.dockError = false; }
    this.run = run;
    this.expanded = expanded;
    this.drawDock();
  }

  flushDraft(switching?: true): boolean {
    const stage = this.queuedDraft;
    this.clearDraftTimer();
    if (stage) this.savePanel(stage, switching);
    return Boolean(stage);
  }

  private clearDraftTimer(): void {
    clearTimeout(this.draftTimer);
    this.draftTimer = undefined;
    this.queuedDraft = undefined;
  }

  private queueDraft(stage: Stage): void {
    this.panelState.initialized = true;
    this.hydration?.abort();
    this.hydration = undefined;
    this.clearDraftTimer();
    this.queuedDraft = stage;
    this.draftTimer = setTimeout(() => this.flushDraft(), 300);
  }

  private savePanel(stage: Stage | null, switching?: true): void {
    const controller = this.controller;
    const save = controller?.savePanel && ((panel: WorkflowPanelDraft) => controller.savePanel?.(panel, switching));
    if (!save) return;
    if (!stage || stage.kind === "planning") { save(stage); return; }
    const interrupted = stage.error === "planningInterrupted" ? true : undefined;
    if (stage.kind === "goal") save({ kind: "goal", goal: stage.goal, interrupted });
    else if (stage.busy === "revising") save({
      kind: "planning", goal: stage.plan.goal, request: stage.request, previous: stage.plan.id, draft: stage.draft,
    });
    else save({ kind: "review", goal: stage.plan.goal, request: stage.plan.id, draft: stage.draft, interrupted });
  }

  private show(stage: Stage | null, state = this.panelState): void {
    state.stage = stage;
    state.initialized = true;
    if (state !== this.panelState) return;
    this.clearDraftTimer();
    this.hydration?.abort();
    this.hydration = undefined;
    this.savePanel(stage);
    if (stage) this.renderPanel(stage, true);
    else this.hidePanel();
  }

  private renderPanel(stage: Stage, focus: boolean): void {
    if (!this.panel) {
      this.panel = el("div", "workflow-popover");
      this.panel.setAttribute("role", "dialog");
      this.panel.tabIndex = -1;
      this.root.append(this.panel);
      this.button.setAttribute("aria-expanded", "true");
      this.lifetime = new AbortController();
      const signal = this.lifetime.signal;
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) this.flushDraft();
      }, { signal });
      window.addEventListener("pagehide", () => this.flushDraft(), { signal });
      document.addEventListener("pointerdown", (event) => {
        const target = event.target as Node;
        if (this.menu && !this.menu.contains(target)) this.closeMenu();
        if (!this.panelState.attempt && !this.panel?.contains(target) && !this.button.contains(target)) this.close(false);
      }, { signal });
      this.panel.addEventListener("keydown", (event) => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); this.menu ? this.closeMenu() : this.close(); }
      });
    }
    this.panel.setAttribute("aria-label", stage.kind === "review" ? w("review") : w("new"));
    this.panel.replaceChildren(...this.draw(stage, focus));
  }

  private head(title: string, meta = ""): HTMLElement {
    const head = el("div", "wf-head");
    const icon = el("span", "wf-head-icon"); icon.innerHTML = workflowIcon;
    head.append(icon, el("span", "wf-title", title));
    if (meta) head.append(el("span", "wf-meta", meta));
    head.append(el("span", "wf-gap"), iconButton("wf-icon-btn", icons.close, w("close"), () => this.close()));
    return head;
  }

  private draw(stage: Stage, focus: boolean): HTMLElement[] {
    if (stage.kind === "goal") return this.drawGoal(stage, focus);
    if (stage.kind === "planning") return this.drawPlanning(stage.goal);
    return this.drawReview(stage);
  }

  private drawGoal(stage: Extract<Stage, { kind: "goal" }>, focus: boolean): HTMLElement[] {
    const box = el("textarea", "wf-goal");
    box.rows = 2;
    box.maxLength = 4_000;
    box.value = stage.goal;
    box.placeholder = w("goalPlaceholder");
    const go = el("button", "wf-primary");
    go.type = "button";
    go.innerHTML = `${icons.spark}<span>${w("plan")}</span>`;
    const submit = () => { if (box.value.trim()) void this.requestPlan(box.value); };
    go.addEventListener("click", submit);
    box.addEventListener("input", () => {
      stage.goal = box.value;
      this.queueDraft(stage);
      go.disabled = !stage.goal.trim();
    });
    box.addEventListener("blur", () => this.flushDraft());
    box.addEventListener("keydown", (event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); submit(); } });
    go.disabled = !stage.goal.trim();
    if (focus) queueMicrotask(() => box.focus());
    return [this.head(w("new")), box, ...(stage.error ? [this.error(stage.error)] : []), this.foot(go)];
  }

  private error(reason: WorkflowError = "unavailable"): HTMLElement {
    const note = el("div", "wf-warn", t(`workflow.${reason}`));
    note.setAttribute("role", "alert");
    return note;
  }

  private drawPlanning(goal: string): HTMLElement[] {
    const status = el("div", "wf-status");
    status.setAttribute("role", "status");
    status.innerHTML = `${icons.state.running}<span>${w("planning")}</span>`;
    const skeleton = el("div", "wf-steps wf-skeleton");
    for (let i = 0; i < 4; i += 1) {
      const row = el("div", "wf-step");
      row.append(el("span", "wf-num"), el("span", "wf-bar wf-bar-title"), el("span", "wf-bar wf-bar-engine"));
      skeleton.append(row);
    }
    const cancel = el("button", "wf-ghost", w("cancel"));
    cancel.type = "button";
    cancel.addEventListener("click", () => {
      this.invalidateAttempt();
      this.openGoal(goal);
    });
    return [this.head(w("review")), this.goalLine(goal), status, skeleton, this.foot(cancel)];
  }

  private goalLine(goal: string): HTMLElement {
    const line = el("div", "wf-goal-line", goal);
    line.title = goal;
    return line;
  }

  private drawReview(stage: Extract<Stage, { kind: "review" }>): HTMLElement[] {
    const { plan, busy, error, expired } = stage;
    const groups = waves(plan.steps);
    const widest = Math.max(...groups.map((group) => group.length));
    const order = new Map(plan.steps.map((step, index) => [step.id, index + 1]));
    const list = el("div", "wf-steps");
    groups.forEach((group, index) => {
      if (index) list.append(el("span", "wf-link"));
      list.append(group.length > 1 ? this.parallelWave(plan, group, order, !!(busy || expired)) : this.stepRow(plan, group[0], order, true, !!(busy || expired)));
    });
    const warn = plan.steps.filter((step) => step.workspaceWrite === "unsandboxed");
    const parts: HTMLElement[] = [this.head(w("review"), w("meta", { n: plan.steps.length, p: widest })), this.goalLine(plan.goal), list];
    const scope = el("div", "wf-workspace", plan.workspace);
    scope.title = plan.workspace;
    scope.setAttribute("aria-label", w("workspace", { path: plan.workspace }));
    parts.splice(2, 0, scope);
    if (warn.length) {
      const note = el("div", "wf-warn");
      note.setAttribute("role", "note");
      note.innerHTML = icons.write;
      note.append(el("span", "", w("writeWarn", { steps: warn.map((step) => order.get(step.id)).join("、") })));
      parts.push(note);
    }
    const input = el("input", "wf-revise");
    input.type = "text";
    input.placeholder = w("revisePlaceholder");
    input.disabled = !!(busy || expired);
    input.maxLength = 2_000;
    input.value = stage.draft ?? "";
    input.addEventListener("input", () => {
      stage.draft = input.value;
      this.queueDraft(stage);
    });
    input.addEventListener("blur", () => this.flushDraft());
    const send = iconButton("wf-icon-btn wf-revise-send", icons.send, w("revise"), () => void this.requestPlan(plan.goal, plan, input.value.trim()));
    send.disabled = !!(busy || expired);
    input.addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); void this.requestPlan(plan.goal, plan, input.value.trim()); } });
    const field = el("label", "wf-revise-field");
    if (busy === "revising") input.placeholder = w("planning");
    field.append(input, send);
    const run = el("button", "wf-primary");
    run.type = "button";
    run.disabled = !!busy;
    run.innerHTML = expired ? `${icons.spark}<span>${w("plan")}</span>`
      : `${busy === "starting" ? icons.state.running : icons.play}<span>${w(busy === "starting" ? "starting" : "run")}</span>`;
    run.addEventListener("click", () => void (expired ? this.requestPlan(plan.goal) : this.approve(plan)));
    if (expired || error) parts.push(this.error(expired ? "reviewExpired" : error));
    parts.push(this.foot(field, run));
    return parts;
  }

  /** Steps that start together: one frame, a side-by-side lane each, and the wait they share said once in its head. */
  private parallelWave(plan: WorkflowPlan, group: WorkflowStep[], order: Map<string, number>, busy: boolean): HTMLElement {
    const wave = el("div", "wf-wave parallel");
    const head = el("div", "wf-wave-head");
    const mark = el("span", "wf-wave-mark"); mark.innerHTML = icons.fork;
    head.append(mark, el("span", "wf-wave-title", w("waveRun", { n: group.length })));
    const shared = sharedNeeds(group);
    if (shared?.length) head.append(el("span", "wf-needs", w("waveWait", { steps: shared.map((id) => order.get(id)).join("、") })));
    wave.append(head);
    const lanes = el("div", "wf-lanes");
    for (const step of group) lanes.append(this.stepRow(plan, step, order, !shared, busy));
    wave.append(lanes);
    const writers = group.filter((step) => step.access === "write");
    if (writers.length > 1) {
      const note = el("div", "wf-wave-warn");
      note.innerHTML = icons.write;
      note.append(el("span", "", w("waveWrite", { steps: writers.map((step) => order.get(step.id)).join("、") })));
      wave.append(note);
    }
    return wave;
  }

  private stepRow(plan: WorkflowPlan, step: WorkflowStep, order: Map<string, number>, showNeeds: boolean, busy: boolean): HTMLElement {
    const row = el("div", "wf-step");
    row.dataset.step = step.id;
    const text = el("div", "wf-text");
    const name = el("div", "wf-name");
    name.append(el("span", "wf-step-title", step.id));
    if (showNeeds && step.needs.length) {
      const steps = step.needs.map((id) => order.get(id)).join("、");
      name.append(el("span", "wf-needs", step.needs.length > 1 ? w("waitAll", { steps }) : w("needs", { steps })));
    }
    const task = el("div", "wf-task", step.task);
    task.title = step.task;
    text.append(name, task);
    if (step.monitor) text.append(el("div", "wf-needs", w("monitor", { minutes: step.monitor.maxMinutes })));
    const pick = el("button", "wf-engine");
    pick.type = "button";
    pick.disabled = busy;
    pick.setAttribute("aria-haspopup", "menu");
    pick.title = `${w("engine")} · ${ENGINE_NAMES[step.engine]}`;
    pick.append(engineMark(step.engine), el("span", "wf-model", step.effort ? `${step.model} (${step.effort})` : step.model));
    pick.insertAdjacentHTML("beforeend", icons.caret);
    pick.addEventListener("click", () => this.openMenu(pick, plan, step));
    const access = el("span", `wf-access ${step.access}`);
    access.innerHTML = step.access === "write" ? icons.write : icons.read;
    access.title = w(step.workspaceWrite === "sandboxed" ? "access.sandboxed" :
      step.workspaceWrite === "unsandboxed" ? "access.unsandboxed" : step.engine === "codex" ? "access.codexRead" : "access.read");
    row.append(el("span", "wf-num", String(order.get(step.id))), text, pick, access);
    return row;
  }

  private openMenu(anchor: HTMLElement, plan: WorkflowPlan, step: WorkflowStep): void {
    this.closeMenu();
    const menu = el("div", "wf-menu");
    menu.setAttribute("role", "menu");
    (["claude", "codex", "agy"] as EngineKey[]).forEach((engine) => {
      const item = el("button", "wf-menu-item" + (engine === step.engine ? " picked" : ""));
      item.type = "button";
      item.setAttribute("role", "menuitemradio");
      item.setAttribute("aria-checked", String(engine === step.engine));
      item.append(engineMark(engine), el("span", "wf-menu-name", ENGINE_NAMES[engine]));
      item.addEventListener("click", () => {
        this.closeMenu();
        if (engine !== step.engine) void this.requestPlan(plan.goal, plan, `Change step "${step.id}" to an available ${ENGINE_NAMES[engine]} model. Keep the other steps unchanged.`);
      });
      menu.append(item);
    });
    const panel = this.panel!;
    const box = anchor.getBoundingClientRect();
    const host = panel.getBoundingClientRect();
    panel.append(menu);
    menu.style.top = `${box.bottom - host.top + 4}px`;
    menu.style.right = `${host.right - box.right}px`;
    this.menu = menu;
  }

  private closeMenu(): void { this.menu?.remove(); this.menu = null; }

  private foot(...parts: HTMLElement[]): HTMLElement {
    const foot = el("div", "wf-foot");
    foot.append(...parts);
    return foot;
  }

  private async requestPlan(goal: string, previous?: WorkflowPlan, instruction?: string): Promise<void> {
    const state = this.panelState;
    if (!this.controller || (previous && (!instruction || (state.stage?.kind === "review" && state.stage.expired))) || state.attempt) return;
    const attempt = state.attempt = new AbortController();
    const request = crypto.randomUUID();
    this.show(previous ? { kind: "review", plan: previous, busy: "revising", request, draft: instruction } : { kind: "planning", goal, request });
    try {
      const plan = await this.controller.plan(goal.trim(), attempt.signal, previous, instruction, request);
      if (state.attempt === attempt) this.show({ kind: "review", plan }, state);
    } catch (cause) {
      const error = workflowError(cause);
      if (state.attempt === attempt) this.show(previous ? { kind: "review", plan: previous, error, draft: instruction } : { kind: "goal", goal, error }, state);
    } finally {
      if (state.attempt === attempt) state.attempt = undefined;
    }
  }

  private async approve(plan: WorkflowPlan): Promise<void> {
    const state = this.panelState;
    if (!this.controller || state.stage?.kind !== "review" || state.stage.plan !== plan || state.stage.expired || state.attempt) return;
    const attempt = state.attempt = new AbortController();
    const { draft } = state.stage;
    this.show({ kind: "review", plan, busy: "starting", draft });
    try {
      await this.controller.run(plan);
      if (state.attempt === attempt) this.show(null, state);
    } catch (cause) {
      if (state.attempt === attempt) this.show({ kind: "review", plan, draft, error: workflowError(cause) }, state);
    } finally {
      if (state.attempt === attempt) state.attempt = undefined;
    }
  }

  private async stop(): Promise<void> {
    if (!this.controller || this.cancelling) return;
    const controller = this.controller;
    this.cancelling = true;
    this.dockError = false;
    this.drawDock();
    try { await controller.cancel(); }
    catch { if (this.controller === controller) this.dockError = true; }
    finally {
      this.cancelling = false;
      if (this.controller === controller) this.drawDock();
    }
  }

  private async dismiss(run: WorkflowRun): Promise<void> {
    if (this.run !== run || this.dismissing === run) return;
    this.dismissing = run;
    this.dockError = false;
    this.drawDock();
    try {
      await this.controller?.dismissRun?.();
      if (this.run === run) this.setRun(null);
    } catch {
      if (this.run === run) this.dockError = true;
    } finally {
      if (this.dismissing === run) this.dismissing = undefined;
      if (this.run === run) this.drawDock();
    }
  }

  private drawDock(): void {
    const run = this.run;
    this.dock.hidden = !run;
    this.root.classList.toggle("has-workflow", !!run);
    if (!run) { this.dock.replaceChildren(); return; }
    const kind = run.state;
    const done = run.steps.filter(step => getStepProgress(run, step.id)?.state === "done").length;
    const running = run.steps.filter(step => getStepProgress(run, step.id)?.state === "running");
    const failed = run.steps.find(step => getStepProgress(run, step.id)?.state === "failed");
    this.dock.dataset.state = kind;
    const order = new Map(run.steps.map((step, index) => [step.id, index + 1]));
    const bar = el("div", "wf-dock-bar");
    const state = el("span", `wf-dock-state is-${kind}`);
    state.innerHTML = icons.state[kind === "cancelling" ? "running" : kind];
    const toggle = el("button", "wf-dock-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(this.expanded));
    toggle.title = w(this.expanded ? "collapse" : "expand");
    const receivedState = kind === "done" ? w("allDone") : kind === "cancelling" ? w("cancelling") : w(`state.${kind}`);
    toggle.setAttribute("aria-label", `${toggle.title} · ${run.goal} · ${receivedState} · ${done}/${run.steps.length}`);
    toggle.append(state, el("span", "wf-dock-goal", run.goal));
    const segments = el("span", "wf-segments");
    segments.setAttribute("role", "img");
    for (const group of waves(run.steps)) {
      const column = el("span", "wf-seg-col" + (group.length > 1 ? " parallel" : ""));
      for (const step of group) {
        const segment = el("span", `wf-seg is-${getStepProgress(run, step.id)?.state ?? "pending"}`);
        segment.title = `${order.get(step.id)} · ${step.id} · ${w(`state.${getStepProgress(run, step.id)?.state ?? "pending"}`)}`;
        column.append(segment);
      }
      segments.append(column);
    }
    const count = el("span", "wf-count", w("progress", { done: done, total: run.steps.length }));
    const live = el("span", "wf-live");
    if (kind === "running" && running.length) {
      for (const step of running) live.append(engineMark(step.engine));
      live.append(el("span", "", running.map((step) => step.id).join("、")));
    }
    else if (kind === "failed" && failed) live.append(el("span", "", w("failedAt", { step: failed.id })));
    else if (kind === "done") live.append(el("span", "", w("allDone")));
    else if (kind === "cancelling") live.append(el("span", "", w("cancelling")));
    else if (kind === "cancelled") live.append(el("span", "", w("state.cancelled")));
    else if (kind === "failed") live.append(el("span", "", w("state.failed")));
    toggle.append(segments, count);
    if (kind === "running" && running.length > 1) {
      const together = el("span", "wf-together", w("together", { n: running.length }));
      together.insertAdjacentHTML("afterbegin", icons.fork);
      toggle.append(together);
    }
    toggle.append(live);
    if (run.elapsed) toggle.append(el("span", "wf-elapsed", run.elapsed));
    const chev = el("span", "wf-chev"); chev.innerHTML = icons.chevron;
    toggle.append(chev);
    toggle.addEventListener("click", () => this.setRun(run, !this.expanded));
    bar.append(toggle);
    if (kind === "running" || kind === "cancelling") {
      const stop = iconButton("wf-icon-btn wf-stop", icons.stop, w("stop"), () => void this.stop());
      stop.disabled = kind === "cancelling" || this.cancelling;
      bar.append(stop);
    } else {
      const dismiss = iconButton("wf-icon-btn", icons.close, w("dismiss"), () => void this.dismiss(run));
      dismiss.disabled = this.dismissing === run;
      bar.append(dismiss);
    }
    const parts: HTMLElement[] = [bar];
    if (this.dockError) parts.push(this.error());
    if (this.expanded) {
      const list = el("div", "wf-dock-steps");
      for (const group of waves(run.steps)) {
        const rows = group.map((step) => this.runStep(run, step, order));
        if (group.length < 2) { list.append(...rows); continue; }
        const finished = group.filter((step) => getStepProgress(run, step.id)?.state === "done").length;
        const active = group.some((step) => getStepProgress(run, step.id)?.state === "running");
        const wave = el("div", "wf-run-wave" + (active ? " is-live" : ""));
        const head = el("div", "wf-wave-head");
        const mark = el("span", "wf-wave-mark"); mark.innerHTML = icons.fork;
        head.append(mark, el("span", "wf-wave-title", w("waveRun", { n: group.length })), el("span", "wf-gap"), el("span", "wf-count", w("progress", { done: finished, total: group.length })));
        wave.append(head, ...rows);
        list.append(wave);
      }
      parts.push(list);
      if (run.report) {
        const report = el("button", "wf-report");
        report.type = "button";
        report.innerHTML = `${icons.report}<span>${w("report")}</span>`;
        report.setAttribute("aria-expanded", String(this.reportOpen));
        report.addEventListener("click", () => {
          this.reportOpen = !this.reportOpen;
          this.drawDock();
          this.dock.querySelector<HTMLButtonElement>(".wf-report")?.focus();
        });
        parts.push(report);
        if (this.reportOpen) parts.push(el("pre", "wf-report-text", run.report));
      }
    }
    this.dock.replaceChildren(...parts);
  }

  private runStep(run: WorkflowRun, step: WorkflowStep, order: Map<string, number>): HTMLElement {
    const info = getStepProgress(run, step.id) ?? { state: "pending" as StepState };
    const row = el("div", `wf-run-step is-${info.state}`);
    const mark = el("span", `wf-run-state is-${info.state}`); mark.innerHTML = icons.state[info.state]; mark.title = w(`state.${info.state}`);
    const head = el("div", "wf-run-head");
    head.append(el("span", "wf-run-num", String(order.get(step.id))), el("span", "wf-step-title", step.id), engineMark(step.engine));
    const blocker = info.state === "skipped" ? step.needs.find((id) => getStepProgress(run, id)?.state === "failed" || getStepProgress(run, id)?.state === "skipped") : undefined;
    const open = info.state === "pending" ? step.needs.filter((id) => getStepProgress(run, id)?.state !== "done") : [];
    const note = info.note ?? (blocker ? w("skippedBy", { step: order.get(blocker) ?? blocker }) : open.length ? w("waiting", { steps: open.map((id) => order.get(id)).join("、") }) : "");
    const body = el("div", "wf-run-body");
    body.append(head);
    if (note) body.append(el("div", "wf-run-note", note));
    row.append(mark, body);
    return row;
  }
}
