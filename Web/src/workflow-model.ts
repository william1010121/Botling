import { composerHost, type ModelCatalog, type WorkflowCoordinator as Coordinator } from "./composer-host";
import { ENGINE_ICONS, ENGINE_NAMES } from "./engine-icons";
import { el, icon } from "./inline-card";
import { t } from "./i18n";

export class WorkflowModelPicker {
  readonly button = el("button", "workflow-model");
  private panel?: HTMLElement;
  private lifetime?: AbortController;
  private botId: string | null = null;
  private efforts?: Record<Coordinator["engine"], readonly string[]>;
  private forkContext?: Record<Coordinator["engine"], boolean>;
  private engine: Coordinator["engine"] = "claude";

  constructor(private readonly root: HTMLElement, onOpen: () => void) {
    this.button.type = "button";
    this.button.hidden = true;
    this.button.setAttribute("aria-haspopup", "dialog");
    this.button.setAttribute("aria-expanded", "false");
    this.button.onclick = () => {
      if (this.panel) { this.close(); return; }
      onOpen();
      this.open();
    };
  }

  sync(botId: string | null, engine: Coordinator["engine"] = "claude", efforts?: Record<Coordinator["engine"], readonly string[]>,
    forkContext?: Record<Coordinator["engine"], boolean>): void {
    if (botId !== this.botId) this.close();
    this.botId = botId;
    this.engine = engine;
    this.efforts = efforts;
    this.forkContext = forkContext;
    this.button.hidden = !botId || !composerHost?.modelCatalog;
    if (botId) this.drawButton(composerHost?.workflowCoordinator?.(botId) ?? { engine, model: null, effort: null });
  }

  close(focus = false): void {
    this.lifetime?.abort();
    this.panel?.remove();
    this.panel = undefined;
    this.button.setAttribute("aria-expanded", "false");
    if (focus) this.button.focus();
  }

  private drawButton(choice: Coordinator): void {
    this.button.title = [t("workflow.model.picker"), ENGINE_NAMES[choice.engine], choice.model, choice.effort].filter(Boolean).join(" · ");
    this.button.setAttribute("aria-label", this.button.title);
    this.button.innerHTML = icon("workflow", 15) + ENGINE_ICONS[choice.engine] + icon("chevron", 11);
  }

  private open(): void {
    const botId = this.botId;
    if (!botId || !composerHost?.modelCatalog) return;
    const panel = el("div", "model-popover workflow-model-picker");
    this.panel = panel;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", t("workflow.model.picker"));
    this.root.append(panel);
    const root = this.root.getBoundingClientRect(), anchor = this.button.getBoundingClientRect();
    panel.style.left = `${Math.max(8, Math.min(anchor.left - root.left, root.width - 288))}px`;
    panel.style.bottom = `${root.bottom - anchor.top + 8}px`;
    this.button.setAttribute("aria-expanded", "true");
    this.lifetime = new AbortController();
    const { signal } = this.lifetime;
    document.addEventListener("pointerdown", event => {
      if (!panel.contains(event.target as Node) && !this.button.contains(event.target as Node)) this.close();
    }, { signal });
    panel.addEventListener("keydown", event => {
      if (event.key === "Escape") { event.stopPropagation(); event.preventDefault(); this.close(true); }
    });

    let choice = composerHost?.workflowCoordinator?.(botId) ?? { engine: this.engine, model: null, effort: null };
    const save = (next: { engine: string; model: string | null; effort: string | null; forkContext?: boolean }) => {
      const saved = composerHost?.saveWorkflowCoordinator?.(botId, next);
      if (!saved) return false;
      choice = saved;
      this.drawButton(saved);
      return true;
    };
    const field = (label: string) => {
      const row = el("label", "workflow-model-field", label);
      const select = el("select");
      row.append(select);
      panel.append(row);
      return select;
    };
    const engine = field(t("workflow.model.engine"));
    const model = field(t("workflow.model.model"));
    const effort = field(t("workflow.model.effort"));
    const context = field(t("workflow.model.context"));
    context.add(new Option(t("workflow.model.context.tail"), "tail"));
    context.add(new Option(t("workflow.model.context.fork"), "fork"));
    const showContext = () => {
      context.parentElement!.hidden = !this.forkContext?.[choice.engine];
      context.value = choice.forkContext ? "fork" : "tail";
    };
    showContext();
    const status = el("div", "model-footer");
    status.setAttribute("role", "status");
    panel.append(status);
    for (const [id, name] of Object.entries(ENGINE_NAMES)) engine.add(new Option(name, id));
    engine.value = choice.engine;

    const showEfforts = (catalog?: ModelCatalog) => {
      const selected = catalog?.models.find(row => choice.model ? row.id === choice.model : row.isDefault);
      const levels = (this.efforts?.[choice.engine] ?? []).filter(level => !selected?.efforts || selected.efforts.includes(level));
      effort.replaceChildren(new Option(t("workflow.model.default"), ""), ...levels.map(level => new Option(level, level)));
      if (choice.effort && !levels.includes(choice.effort)) effort.add(new Option(choice.effort, choice.effort));
      effort.value = choice.effort ?? "";
    };

    let catalog: ModelCatalog | undefined;
    let generation = 0;
    const load = async () => {
      const epoch = ++generation;
      const selectedEngine = choice.engine;
      catalog = undefined;
      const defaultModel = new Option(t("workflow.model.default"), "");
      model.replaceChildren(defaultModel);
      if (choice.model) model.add(new Option(choice.model, choice.model));
      model.value = choice.model ?? "";
      showEfforts();
      status.textContent = t("workflow.model.loading");
      let result: ModelCatalog | undefined;
      try { result = await composerHost?.modelCatalog?.(botId, selectedEngine); }
      catch { if (!signal.aborted && epoch === generation) status.textContent = t("workflow.model.unavailable"); return; }
      if (signal.aborted || epoch !== generation) return;
      catalog = result;
      if (catalog?.status !== "ready") {
        status.textContent = catalog?.message || t("workflow.model.unavailable");
        return;
      }
      status.textContent = "";
      const models = catalog.models.filter(row => row.id !== "default");
      model.replaceChildren(defaultModel, ...models.map(row => new Option(row.name, row.id)));
      if (choice.model && !models.some(row => row.id === choice.model)) model.add(new Option(choice.model, choice.model));
      model.value = choice.model ?? "";
      showEfforts(catalog);
    };
    engine.onchange = () => {
      if (save({ engine: engine.value, model: null, effort: null })) { showContext(); void load(); }
    };
    model.onchange = () => {
      if (!save({ ...choice, model: model.value || null, effort: null })) model.value = choice.model ?? "";
      showEfforts(catalog);
    };
    effort.onchange = () => {
      if (!save({ ...choice, effort: effort.value || null })) effort.value = choice.effort ?? "";
    };
    context.onchange = () => { save({ ...choice, forkContext: context.value === "fork" }); showContext(); };
    engine.focus();
    void load();
  }
}
