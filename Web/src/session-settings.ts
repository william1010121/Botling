// The ⚙ popover beside the send button (Botling 3's compact redesign): this bot's Head and Workers models and efforts,
// where its workers run, and the other engines' workers folded in one row, in a grid (label | model ▾ | effort ▾).
// There is no session-only backend: every change is written to the bot's own settings, with the calls the bot settings page
// makes (`bot.configure`, through `composerHost.configureModels`), which is why the title says "This bot". "Full settings…"
// opens that page. No skills here, and the engines' own pickers in the "Answer with" row stay as they are.
import { composerHost, type MachineChoices, type ModelCatalog, type ModelChange, type ModelEngine, type ModelPreferences } from "./composer-host";
import { t } from "./i18n";

const ENGINE_NAMES: Record<ModelEngine, string> = { claude: "Claude", codex: "Codex", agy: "Antigravity" };
const EFFORT_NAMES: Record<string, string> = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
const BASE_EFFORTS = ["low", "medium", "high"];
const ENGINE_ICONS: Record<ModelEngine, string> = {
  claude: `<svg class="engine-icon claude" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2l1.6 6.2L19 5l-3.2 5.4L22 12l-6.2 1.6L19 19l-5.4-3.2L12 22l-1.6-6.2L5 19l3.2-5.4L2 12l6.2-1.6L5 5l5.4 3.2z"/></svg>`,
  codex: `<svg class="engine-icon codex" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="2.2"/><ellipse cx="12" cy="12" rx="9" ry="4"/><ellipse cx="12" cy="12" rx="9" ry="4" transform="rotate(60 12 12)"/><ellipse cx="12" cy="12" rx="9" ry="4" transform="rotate(120 12 12)"/></svg>`,
  agy: `<svg class="engine-icon agy" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2c.6 5.2 4.8 9.4 10 10-5.2.6-9.4 4.8-10 10-.6-5.2-4.8-9.4-10-10 5.2-.6 9.4-4.8 10-10z"/></svg>`,
};
const gearIcon = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></svg>`;
const chevronRight = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>`;

/** One row of the grid: which engine and which side (its head, or its workers), and the settings fields it edits. */
interface Row { engine: ModelEngine; side: "head" | "workers"; model: string | null; effort: string | null; modelChange(value: string | null): ModelChange; effortChange(value: string | null): ModelChange }

/** The bot's rows, from its settings view: the head and workers of the primary engine, then the other engines' workers. */
export function sessionRows(settings: ModelPreferences): { head: Row; workers: Row; others: Row[] } {
  const engine = settings.primaryEffective && settings.engines.includes(settings.primaryEffective) ? settings.primaryEffective : settings.engines[0] ?? "claude";
  const headModel = (e: ModelEngine) => (e === "claude" ? settings.model : e === "codex" ? settings.codexModel : settings.agyModel ?? null);
  const headEffort = (e: ModelEngine) => settings.efforts?.[e] ?? settings.effort ?? null;
  const own = settings.codexWorkers ?? { model: null, effort: null, fast: null };
  const headOf = (e: ModelEngine): Row => ({
    engine: e, side: "head", model: headModel(e), effort: headEffort(e),
    modelChange: (value) => (e === "claude" ? { model: value } : e === "codex" ? { codexModel: value } : { agyModel: value }),
    effortChange: (value) => ({ efforts: { [e]: value } }),
  });
  const workersOf = (e: ModelEngine): Row => e === "claude"
    ? { engine: e, side: "workers", model: settings.subagentModel ?? null, effort: settings.subagentEffort ?? null, modelChange: (value) => ({ subagentModel: value }), effortChange: (value) => ({ subagentEffort: value }) }
    : e === "codex"
      ? { engine: e, side: "workers", model: own.model, effort: own.effort, modelChange: (value) => ({ codexWorkers: { ...own, model: value } }), effortChange: (value) => ({ codexWorkers: { ...own, effort: value } }) }
      : { engine: e, side: "workers", model: settings.agyWorkerModel ?? null, effort: settings.agyWorkerEffort ?? null, modelChange: (value) => ({ agyWorkerModel: value }), effortChange: (value) => ({ agyWorkerEffort: value }) };
  return { head: headOf(engine), workers: workersOf(engine), others: settings.engines.filter((other) => other !== engine).map(workersOf) };
}

/** The effort levels an engine's model offers: what the model reports, else the three every engine takes. */
export function effortLevels(engine: ModelEngine, modelId: string | null, catalog: ModelCatalog | undefined): string[] {
  if (engine === "agy") return BASE_EFFORTS;
  const found = catalog?.status === "ready" ? catalog.models.find((model) => (modelId ? model.id === modelId : model.isDefault)) : undefined;
  const levels = found?.efforts?.length ? found.efforts : BASE_EFFORTS;
  return engine === "codex" && levels.includes("xhigh") && !levels.includes("max") ? [...levels, "max"] : levels;
}

export class SessionSettings {
  private panel: HTMLElement | null = null;
  private lifetime: AbortController | null = null;
  private generation = 0;
  private bot = "";
  private name = "";
  private settings: ModelPreferences | null = null;
  private catalogs: Partial<Record<ModelEngine, ModelCatalog>> = {};
  private machines: MachineChoices | null = null;
  private error = "";
  private loading = false;
  private othersOpen = false;
  /** A save in flight, by bot: a second change waits for its answer (the `configure` answer carries the newest view). */
  private readonly pending = new Set<string>();
  readonly button: HTMLButtonElement;

  constructor(private readonly root: HTMLElement, private readonly changed: () => void = () => {}) {
    this.button = document.createElement("button");
    this.button.type = "button";
    this.button.className = "session-open";
    this.button.hidden = true;
    this.button.innerHTML = gearIcon;
    this.button.setAttribute("aria-haspopup", "dialog");
    this.button.setAttribute("aria-expanded", "false");
    this.button.addEventListener("click", () => { if (this.bot) void this.open(this.bot, this.name); });
  }

  /** The chat on screen: the button shows only where the app can read and write the bot's settings (the desktop app). */
  sync(bot: string, name: string, available = true): void {
    const can = available && !!composerHost?.modelSettings && !!composerHost.configureModels;
    this.button.hidden = !can;
    const label = t("session.open");
    this.button.setAttribute("aria-label", label);
    this.button.title = label;
    this.name = name;
    if (bot !== this.bot) { this.bot = bot; if (this.panel) this.close(false); }
    if (!can && this.panel) this.close(false);
  }

  isOpen(): boolean { return !!this.panel; }
  blocked(bot: string): boolean { return this.pending.has(bot); }

  close(focus = true): void {
    ++this.generation;
    this.lifetime?.abort();
    this.lifetime = null;
    this.panel?.remove();
    this.panel = null;
    this.button.setAttribute("aria-expanded", "false");
    if (focus) this.button.focus();
  }

  async open(bot: string, name: string): Promise<void> {
    if (this.panel) { this.close(); return; }
    this.bot = bot;
    this.name = name;
    this.settings = null;
    this.catalogs = {};
    this.machines = null;
    this.error = "";
    const panel = document.createElement("div");
    panel.className = "session-popover";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", t("session.title", { name }));
    panel.tabIndex = -1;
    this.panel = panel;
    this.root.append(panel);
    this.button.setAttribute("aria-expanded", "true");
    this.lifetime = new AbortController();
    const signal = this.lifetime.signal;
    document.addEventListener("pointerdown", (event) => {
      const target = event.target as Node;
      if (!panel.contains(target) && !this.button.contains(target)) this.close(false);
    }, { signal });
    panel.addEventListener("keydown", (event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); this.close(); } });
    await this.load();
  }

  private async load(): Promise<void> {
    const epoch = ++this.generation;
    const bot = this.bot;
    this.loading = true;
    this.draw();
    try {
      const settings = await composerHost!.modelSettings!(bot);
      if (epoch !== this.generation) return;
      this.settings = settings;
      this.draw();
      const [catalogs, machines] = await Promise.all([
        Promise.all(settings.engines.map(async (engine) => [engine, await composerHost!.modelCatalog!(bot, engine).catch((): ModelCatalog => ({ status: "error", message: "", models: [] }))] as const)),
        composerHost!.machines ? composerHost!.machines(bot).catch(() => null) : Promise.resolve(null),
      ]);
      if (epoch !== this.generation) return;
      this.catalogs = Object.fromEntries(catalogs);
      this.machines = machines;
    } catch (error) {
      if (epoch === this.generation) this.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (epoch === this.generation) { this.loading = false; this.draw(); }
    }
  }

  /** Writes one change to the bot's settings. One save at a time per bot (a ref-like set, checked and filled in the same turn). */
  async save(change: ModelChange): Promise<void> {
    const bot = this.bot;
    const epoch = this.generation;
    if (this.pending.has(bot) || !composerHost?.configureModels) return;
    this.pending.add(bot);
    this.error = "";
    this.changed();
    this.draw();
    try {
      const settings = await composerHost.configureModels(bot, change);
      if (epoch === this.generation) this.settings = settings;
    } catch (error) {
      if (epoch === this.generation) this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.pending.delete(bot);
      this.changed();
      if (epoch === this.generation) this.draw();
    }
  }

  private select(label: string, value: string, options: { value: string; label: string }[], onChange: (value: string) => void, disabled: boolean): HTMLSelectElement {
    const select = document.createElement("select");
    select.className = "session-select";
    select.setAttribute("aria-label", label);
    select.title = label;
    select.disabled = disabled;
    for (const option of options) {
      const el = document.createElement("option");
      el.value = option.value;
      el.textContent = option.label;
      select.append(el);
    }
    select.value = value;
    select.addEventListener("change", () => onChange(select.value));
    return select;
  }

  private modelOptions(row: Row): { value: string; label: string }[] {
    const blank = row.side === "head" ? t("session.default") : t("session.sameAsHead");
    const catalog = this.catalogs[row.engine];
    const models = catalog?.status === "ready" ? catalog.models.filter((model) => model.id !== "default") : [];
    const options = [{ value: "", label: blank }, ...models.map((model) => ({ value: model.id, label: model.name }))];
    // A saved id the list does not have stays in the list, so the select never shows a value that is not set.
    if (row.model && row.model !== "default" && !models.some((model) => model.id === row.model)) options.push({ value: row.model, label: t("session.saved", { name: row.model }) });
    return options;
  }

  private effortOptions(row: Row): { value: string; label: string }[] {
    const blank = row.side === "head" ? t("session.default") : t("session.sameAsHead");
    const levels = effortLevels(row.engine, row.model, this.catalogs[row.engine]);
    const options = [{ value: "", label: blank }, ...levels.map((level) => ({ value: level, label: EFFORT_NAMES[level] ?? level }))];
    if (row.effort && !levels.includes(row.effort)) options.push({ value: row.effort, label: row.effort });
    return options;
  }

  /** One row: the engine's icon and the side's name, then its model and effort. */
  private rowElement(row: Row, busy: boolean): HTMLElement[] {
    const who = `${ENGINE_NAMES[row.engine]} ${row.side === "head" ? t("session.head") : t("session.workers")}`;
    const label = document.createElement("div");
    label.className = "session-label";
    label.dataset.engine = row.engine;
    label.dataset.side = row.side;
    label.title = who;
    label.innerHTML = `<span class="session-label-text"></span>${ENGINE_ICONS[row.engine]}`;
    label.querySelector(".session-label-text")!.textContent = row.side === "head" ? t("session.head") : t("session.workers");
    const model = this.select(t("session.model", { who }), row.model === "default" ? "" : row.model ?? "", this.modelOptions(row), (value) => void this.save(row.modelChange(value || null)), busy || this.loading);
    model.dataset.field = `${row.engine}.${row.side}.model`;
    const effort = this.select(t("session.effort", { who }), row.effort ?? "", this.effortOptions(row), (value) => void this.save(row.effortChange(value || null)), busy || this.loading);
    effort.dataset.field = `${row.engine}.${row.side}.effort`;
    return [label, model, effort];
  }

  private draw(): void {
    const panel = this.panel;
    if (!panel) return;
    const busy = this.pending.has(this.bot);
    const focused = (document.activeElement as HTMLElement | null)?.dataset?.field;
    panel.replaceChildren();
    const title = document.createElement("div");
    title.className = "session-title";
    title.textContent = t("session.title", { name: this.name });
    panel.append(title);
    const settings = this.settings;
    if (settings) {
      const { head, workers, others } = sessionRows(settings);
      const grid = document.createElement("div");
      grid.className = "session-grid";
      grid.append(...this.rowElement(head, busy), ...this.rowElement(workers, busy));
      // Where its Claude workers run: only a bot with a Claude head, and only when there is a machine to choose (or one is set).
      const trusted = this.machines?.enabled ? this.machines.machines.filter((machine) => machine.trust === "trusted") : [];
      const current = settings.workerMachine ?? null;
      if (settings.engines.includes("claude") && (trusted.length || current)) {
        const label = document.createElement("div");
        label.className = "session-label";
        label.dataset.side = "machine";
        label.textContent = t("session.runsOn");
        const options = [{ value: "", label: t("session.thisComputer") }, ...trusted.map((machine) => ({ value: machine.name, label: machine.name }))];
        // Names match whatever their case (as the core resolves them); the select shows the listed spelling.
        const listed = current ? options.find((option) => option.value.toLowerCase() === current.toLowerCase()) : undefined;
        if (current && !listed) options.push({ value: current, label: t("session.notAvailable", { name: current }) });
        const select = this.select(t("session.runsOn"), listed?.value ?? current ?? "", options, (value) => void this.save({ workerMachine: value || null }), busy || this.loading);
        select.dataset.field = "workerMachine";
        grid.append(label, select);
      }
      panel.append(grid);
      if (others.length) {
        const more = document.createElement("div");
        more.className = "session-more";
        const toggle = document.createElement("button");
        toggle.type = "button";
        toggle.className = "session-more-toggle";
        toggle.setAttribute("aria-expanded", String(this.othersOpen));
        toggle.title = t("session.otherWorkers");
        toggle.innerHTML = `<span class="session-chev">${chevronRight}</span>${others.map((row) => ENGINE_ICONS[row.engine].replace("<svg ", `<svg data-engine="${row.engine}" `)).join("")}<span class="session-more-label"></span><span class="session-more-note"></span>`;
        toggle.querySelector(".session-more-label")!.textContent = t("session.workers");
        toggle.querySelector(".session-more-note")!.textContent = others.every((row) => !row.model && !row.effort) ? t("session.sameAsHead") : others.map((row) => [row.model, row.effort].filter(Boolean).join(" ")).join(" · ");
        toggle.addEventListener("click", () => { this.othersOpen = !this.othersOpen; this.draw(); });
        more.append(toggle);
        if (this.othersOpen) {
          const rows = document.createElement("div");
          rows.className = "session-grid session-others";
          for (const row of others) rows.append(...this.rowElement(row, busy));
          more.append(rows);
        }
        panel.append(more);
      }
    }
    const message = busy ? t("session.saving") : this.error || (this.loading ? t("session.loading") : "");
    if (message) {
      const status = document.createElement("div");
      status.className = "session-status";
      status.setAttribute("role", this.error ? "alert" : "status");
      status.textContent = message;
      panel.append(status);
    }
    const foot = document.createElement("div");
    foot.className = "session-foot";
    const full = document.createElement("button");
    full.type = "button";
    full.className = "session-full";
    full.textContent = t("session.full");
    full.addEventListener("click", () => { composerHost?.openBotSettings?.(); this.close(false); });
    foot.append(full);
    panel.append(foot);
    if (focused) panel.querySelector<HTMLElement>(`[data-field="${focused}"]`)?.focus();
  }
}
