// What a new worker runs on: the half of `WorkerCore` for the handoff's engine, model and effort (its default, its receipt, the report writer).
import type { WorkerSendResult } from "../agent/workers";
import type { Engine } from "../heads";
import { defaultWorkerRoute, leftDefaultNote, workerDefaultFor, workerPick, type EngineChoice, type WorkerChoice } from "../../contract/worker-default-model";
import { effortForModel } from "../../contract/efforts";
import { REPORT_WRITER_GROUP, REPORT_WRITER_KEEP_MS } from "../../contract/research-tickets";
import { capabilitiesOf } from "../agent/capabilities";
import { ROUTE_MODEL_EFFORT, routeHost, type HandoffArgs } from "./adapter";
import { refuseColdCache, type RanModelSources } from "./cache-window";
import type { ChoiceReceipt, HandoffResult, WorkerCoreOptions } from "./core-types";
import type { WorkerLedgerRecord } from "./ledger";
import type { WorkerLives } from "./lives";
import type { StartedBy } from "./started-by";
import { knownWriterModel } from "./writer-model";

export const firstText = (...values: unknown[]) => values.find((value): value is string => typeof value === "string" && !!value.trim());
/** The engine, model and effort a report writer runs on (`WorkerCore.reportWriterChoice`). */
type WriterChoice = { engine: Engine; model: string | null; effort: string | null };
/** A handoff to the project's report writer (app_handoff's `group`, research tickets). */
export const isReportWriter = (args: { group?: unknown }) => firstText(args.group)?.trim() === REPORT_WRITER_GROUP;

export abstract class WorkerChoices {
  protected abstract options: WorkerCoreOptions;
  protected abstract records: Map<string, WorkerLedgerRecord>;
  protected abstract runs: WorkerLives;
  protected abstract now(): number;
  protected abstract visible(r: WorkerLedgerRecord | undefined): r is WorkerLedgerRecord;
  protected abstract requirePriorReport(r: WorkerLedgerRecord): void;
  protected abstract ranModelSources(r: WorkerLedgerRecord): RanModelSources;
  abstract sendToWorker(id: string, words: string, from?: string, via?: StartedBy, supersedes?: boolean): WorkerSendResult | Promise<WorkerSendResult>;
  /** The receipt each worker this process handed off got (`receiptOf`); a forgotten record takes its receipt along. */
  protected readonly receipts = new WeakMap<WorkerLedgerRecord, Partial<ChoiceReceipt>>();

  get inPluginTurn(): boolean { return this.options.pluginTurn?.() === true; }

  isAdvertisedModel(engine: Engine, id: string): boolean {
    if (this.inPluginTurn) return false;
    if (this.options.advertisedModel?.(engine, id)) return true;
    // The local worker settings may select an exact runtime ID newer than the CLI catalog.
    const choice = this.options.workerRoute?.();
    return choice?.effort !== undefined && choice.engine === engine && choice.model === id;
  }

  /** What a handoff to `engine` that names no model or effort runs with: the app's worker route, else the bot's preset (its model as the provider's id). */
  workerDefault(engine: Engine): WorkerChoice | null {
    const preset = this.options.workerPreset?.(engine);
    if (!preset) return null;
    const choice = workerDefaultFor(this.options.adapters[0]!.engine, this.options.workerRoute?.(), engine, preset);
    const model = this.modelId(engine, choice.model);
    // The effort it runs with: an Antigravity model id that names its level runs at it (contract/efforts.ts).
    return { ...choice, model, effort: effortForModel(engine, model, choice.effort) };
  }

  /** A model as `engine`'s adapter names it (a short or display name such as "luna" as its id); as given when it has no resolver or does not know it. */
  protected modelId(engine: Engine, model: string | null): string | null {
    const adapter = this.options.adapters.find(candidate => candidate.engine === engine && candidate.kind !== "component-editor");
    if (!model || !adapter?.resolveModel) return model;
    try {
      const resolved = adapter.resolveModel({}, model, id => this.isAdvertisedModel(engine, id));
      return "model" in resolved ? resolved.model : model;
    } catch { return model; }
  }

  /**
   * The receipt for a worker whose handoff resolved to `given` (an adapter's engineData model and effort); {} without a
   * preset. What `given` leaves out the adapter fills from the bot's own preset when it launches, not from the route:
   * route() has already put the route's model and effort in `given` where they apply.
   */
  choiceReceipt(engine: Engine, given: Readonly<Record<string, unknown>>): ChoiceReceipt | Record<string, never> {
    const preset = this.options.workerPreset?.(engine);
    const fallback = this.workerDefault(engine);
    if (!preset || !fallback) return {};
    const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
    const usedModel = this.modelId(engine, text(given.model) ?? preset.model);
    const used = { model: usedModel, effort: effortForModel(engine, usedModel, text(given.effort) ?? preset.effort) };
    const userDefault = this.userDefaultWorker();
    // Another engine than the user's default worker's leaves that default whatever its model (the Math bot's agy workers
    // ran on agy's own preset under a route to Codex and were told usesDefault: true).
    if (userDefault && userDefault.engine !== engine) {
      return { engine, ...used, usesDefault: false, default: userDefault, engineDefault: fallback,
        defaultNote: leftDefaultNote({ engine, ...used }, userDefault, fallback) };
    }
    const pick = workerPick(used, fallback);
    if (!pick) return { ...used, usesDefault: true };
    return { ...used, usesDefault: false, default: pick.default, defaultNote: leftDefaultNote({ engine, ...used }, { engine, ...pick.default }) };
  }

  /** The user's default worker: the engine the app's worker route sends a handoff that names none to, on that engine's default; null without a preset. */
  userDefaultWorker(): EngineChoice | null {
    const engine = defaultWorkerRoute(this.options.adapters[0]!.engine, this.options.workerRoute?.()).engine;
    const choice = this.workerDefault(engine);
    return choice ? { engine, ...choice } : null;
  }

  /** The receipt `handoff` gave the worker `taskId` (the same one its row's pick came from); {} when it gave none. */
  receiptOf(taskId: string): Partial<ChoiceReceipt> {
    const record = this.records.get(taskId);
    return (record && this.receipts.get(record)) ?? {};
  }

  /** Resolve the destination before the provider validates its own arguments. Continuations use the ledger. */
  route(args: HandoffArgs, coordinatorModel?: string | null) {
    const hosted = routeHost(this.options.adapters, args);
    if ("route" in hosted) return hosted.route;
    args = this.asReportWriter(hosted.args);
    const coordinator = this.options.adapters[0]!.engine;
    const fallback = defaultWorkerRoute(coordinator, this.options.workerRoute?.());
    const engine = args.engine === undefined ? fallback.engine : args.engine;
    const adapter = this.options.adapters.find(candidate => candidate.engine === engine && candidate.kind !== "component-editor");
    if (!adapter) throw new Error("Unsupported worker engine.");
    const route = fallback.engine === engine ? fallback : undefined;
    const model = args.model ?? route?.model;
    // 3.2.3 routes omit effort and keep the original adapter fallback. Edited routes carry an explicit effort or null.
    const configured = fallback.effort !== undefined;
    const compareInheritedModel = route?.effort && !route.model && typeof args.model === "string";
    const alternateDefaults = configured && (adapter.kind === "codex-thread" || compareInheritedModel)
      ? this.options.alternateWorkerDefaults?.(adapter.engine) : undefined;
    const headModel = engine === coordinator && coordinatorModel !== undefined ? coordinatorModel : alternateDefaults?.headModel;
    const routeModel = route?.model ?? alternateDefaults?.model ?? headModel;
    const routedArgs: HandoffArgs = { ...args, engine, ...(model ? { model } : {}) };
    if (args.effort == null && route?.effort) {
      if (args.model == null) routedArgs.effort = route.effort;
      else if (routeModel && typeof args.model === "string") {
        if (adapter.resolveModel) {
          routedArgs[ROUTE_MODEL_EFFORT] = { model: routeModel, effort: route.effort };
        } else if (args.model.trim() === routeModel) routedArgs.effort = route.effort;
      }
    }
    return { kind: adapter.kind, configured, alternateDefaults, args: routedArgs };
  }

  /**
   * What this report writer's handoff runs on: the Report writer setting's engine whatever the coordinator named, and
   * the model and effort it named for this one handoff when it knows them (user decision 2026-12-16: the user asks in
   * chat for a better redo, e.g. Neon High), else the setting's. A model or effort it does not know falls back to the
   * setting's, never through.
   */
  private reportWriterFor(args: HandoffArgs): { engine: Engine; model: string | null; effort: string | null } | undefined {
    const writer = this.options.reportWriter?.();
    if (!writer) return undefined;
    const named = firstText(args.model)?.trim();
    const model = named && knownWriterModel(this.options.adapters, (engine, id) => this.isAdvertisedModel(engine, id), writer.engine, named, writer.model)
      ? named : writer.model;
    const effort = firstText(args.effort)?.trim();
    const efforts: readonly string[] = capabilitiesOf(writer.engine).effortLevels;
    return { engine: writer.engine, model, effort: effort && efforts.includes(effort) ? effort : writer.effort ?? null };
  }

  /** The report writer runs on `reportWriterFor`: the setting's engine, a model or effort the coordinator named only when known. */
  private asReportWriter(args: HandoffArgs): HandoffArgs {
    const writer = isReportWriter(args) ? this.reportWriterFor(args) : undefined;
    if (!writer) return args;
    const routed: HandoffArgs = { ...args, engine: writer.engine };
    delete routed.model;
    delete routed.effort;
    return { ...routed, ...(writer.model ? { model: writer.model } : {}), ...(writer.effort ? { effort: writer.effort } : {}) };
  }

  /**
   * `reportWriterFor(args)` as a writer runs on it now: a null model or effort is the engine's worker default
   * (`workerDefault`), a model is named as its adapter names it, so "Default" and that same model are one choice.
   * Idempotent on routed args (their model is already the writer's), so `route` and `handoff` agree.
   */
  protected reportWriterChoice(args: HandoffArgs): WriterChoice | null {
    const writer = this.reportWriterFor(args);
    if (!writer) return null;
    const fallback = this.workerDefault(writer.engine);
    const model = writer.model ? this.modelId(writer.engine, writer.model) : fallback?.model ?? null;
    return { engine: writer.engine, model, effort: effortForModel(writer.engine, model, writer.effort ?? fallback?.effort ?? null) };
  }

  /**
   * One report writer per project: a handoff to it while the last one was at work within REPORT_WRITER_KEEP_MS, on
   * the engine, model and effort this handoff's writer resolves to (user decision 2026-12-15: a different choice starts a
   * new writer at once), and still inside its model's worker cache window, is that writer's next run, so it keeps what it
   * read and wrote. Null: a new writer starts (none recent, its cache likely cold, the choice changed, moved, its report
   * not settled yet, or it cannot take words now).
   */
  protected async continueReportWriter(choice: WriterChoice | null, instructions: string): Promise<HandoffResult | null> {
    const last = [...this.records.values()].filter(r => r.group === REPORT_WRITER_GROUP && this.visible(r) && !r.owner).at(-1);
    if (!last) return null;
    const ran = last.engineData.reportWriter as { engine?: unknown; model?: unknown; effort?: unknown } | undefined;
    if (!choice || !ran || ran.engine !== choice.engine || ran.model !== choice.model || ran.effort !== choice.effort) return null;
    const used = last.status === "running" ? this.now() : last.endedAt ?? last.createdAt;
    if (this.now() - used > REPORT_WRITER_KEEP_MS) return null;
    // The follow-up check's own window, saved choices included; "No limit" leaves REPORT_WRITER_KEEP_MS alone.
    try { refuseColdCache(last, this.now(), this.options.cacheWindowMs, this.ranModelSources(last)); this.requirePriorReport(last); }
    catch { return null; }
    // Its next run would replace a report not given yet, and a handoff's receipt carries none.
    if (this.runs.unreadReport(last)) return null;
    const sent = await this.sendToWorker(last.id, instructions, "coordinator");
    if (!sent.ok) {
      this.options.log(`report writer ${last.id} not continued (${sent.reason}): a new one starts`);
      return null;
    }
    return { accepted: true, task_id: last.id, run: sent.run, continued: true };
  }
}
