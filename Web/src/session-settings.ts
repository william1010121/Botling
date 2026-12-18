// The ⚙ popover beside the send button (Botling 3's compact redesign): this bot's Head and Workers models and efforts,
// where its workers run, and the other engines' workers folded in one row, in a grid (label | model ▾ | effort ▾).
// There is no session-only backend: every change is written to the bot's own settings, with the calls the bot settings page
// makes (`bot.configure`, through `composerHost.configureModels`), which is why the title says "This bot". "Full settings…"
// opens that page. No skills here, and the engines' own pickers in the "Answer with" row stay as they are.
import { composerHost, type ModelCatalog, type ModelChange, type ModelEngine, type ModelPreferences } from "./composer-host";
import { t } from "./i18n";
import { ENGINE_ICONS, ENGINE_NAMES, engineIcon } from "./engine-icons";
import { defaultWorkerModel, defaultWorkerRoute, effectiveWorkerRoute } from "../../desktop/src/contract/worker-default-model";
import { modelIdEffort } from "../../desktop/src/contract/efforts";

const EFFORT_NAMES: Record<string, string> = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
const BASE_EFFORTS = ["low", "medium", "high"];
const gearIcon = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></svg>`;
const chevronRight = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>`;

/**
 * One row of the grid: which engine and which side (its head, or its workers), and the settings fields it edits.
 * `runsOn`: the model its runs use (workers on "Same as head": the head's), which may name its own effort level.
 */
interface Row { engine: ModelEngine; side: "head" | "workers"; model: string | null; effort: string | null; runsOn: string | null; modelChange(value: string | null): ModelChange; effortChange(value: string | null): ModelChange }

/** The bot's rows, from its settings view: the head and workers of the primary engine, then the other engines' workers. */
export function sessionRows(settings: ModelPreferences): { head: Row; workers: Row; others: Row[] } {
  const engine = settings.primaryEffective && settings.engines.includes(settings.primaryEffective) ? settings.primaryEffective : settings.engines[0] ?? "claude";
  const headModel = (e: ModelEngine) => (e === "claude" ? settings.model : e === "codex" ? settings.codexModel : settings.agyModel ?? null);
  const headEffort = (e: ModelEngine) => settings.efforts?.[e] ?? settings.effort ?? null;
  const own = settings.codexWorkers ?? { model: null, effort: null, fast: null };
  const headOf = (e: ModelEngine): Row => ({
    engine: e, side: "head", model: headModel(e), effort: headEffort(e), runsOn: headModel(e),
    modelChange: (value) => (e === "claude" ? { model: value } : e === "codex" ? { codexModel: value } : { agyModel: value }),
    effortChange: (value) => ({ efforts: { [e]: value } }),
  });
  const workersOf = (e: ModelEngine): Row => e === "claude"
    ? { engine: e, side: "workers", model: settings.subagentModel ?? null, effort: settings.subagentEffort ?? null, runsOn: settings.subagentModel ?? settings.model ?? null, modelChange: (value) => ({ subagentModel: value }), effortChange: (value) => ({ subagentEffort: value }) }
    : e === "codex"
      ? { engine: e, side: "workers", model: own.model, effort: own.effort, runsOn: own.model ?? settings.codexModel ?? null, modelChange: (value) => ({ codexWorkers: { ...own, model: value } }), effortChange: (value) => ({ codexWorkers: { ...own, effort: value } }) }
      : { engine: e, side: "workers", model: settings.agyWorkerModel ?? null, effort: settings.agyWorkerEffort ?? null, runsOn: settings.agyWorkerModel ?? settings.agyModel ?? null, modelChange: (value) => ({ agyWorkerModel: value }), effortChange: (value) => ({ agyWorkerEffort: value }) };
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
      const coordinator = sessionRows(settings).head.engine;
      const destination = defaultWorkerRoute(coordinator, effectiveWorkerRoute(coordinator, settings.workerRoute, settings.workerRoutes)).engine;
      const engines = [...new Set([...settings.engines, destination])];
      const catalogs = await Promise.all(
        engines.map(async (engine) => [engine, await composerHost!.modelCatalog!(bot, engine).catch((): ModelCatalog => ({ status: "error", message: "", models: [] }))] as const),
      );
      if (epoch !== this.generation) return;
      this.catalogs = Object.fromEntries(catalogs);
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
    for (const extra of [row.effort, modelIdEffort(row.engine, row.runsOn)]) {
      if (extra && !options.some((option) => option.value === extra)) options.push({ value: extra, label: EFFORT_NAMES[extra] ?? extra });
    }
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
    // A model whose id names its level (Antigravity's gemini-4-neon-low) runs at it: shown, greyed out, so the two cannot disagree.
    const fixed = modelIdEffort(row.engine, row.runsOn);
    const effort = this.select(t("session.effort", { who }), fixed ?? row.effort ?? "", this.effortOptions(row),
      (value) => void this.save(row.effortChange(value || null)), busy || this.loading || !!fixed);
    if (fixed) effort.title = t("session.effortInModel", { level: fixed });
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
      panel.append(grid);
      const route = defaultWorkerModel(head.engine, effectiveWorkerRoute(head.engine, settings.workerRoute, settings.workerRoutes), settings);
      const catalog = this.catalogs[route.engine];
      const model = route.model
        ? catalog?.models.find((entry) => entry.id === route.model)?.name ?? route.model
        : t("session.engineDefault");
      const dispatch = document.createElement("div");
      dispatch.className = "session-status";
      dispatch.append(t("session.dispatchModel"), " · ", engineIcon(route.engine), " ", t("session.resolvedDefault", { model }));
      panel.append(dispatch);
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
