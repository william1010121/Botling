import { z } from "zod";
import { Engine as EngineSchema } from "../../contract";
import { Effort, ModelId, WorkerRoute } from "../../contract/views-settings";
import type { TabToolName } from "../app-tools/tab-tools";
import type { Bot } from "../bot";
import type { ToolCaller } from "../bot-tools";
import { displayName, isEngine, type Engine } from "../heads";
import { defaultWorkerRoute, effectiveWorkerRoute, workerDefaultFor, type WorkerChoice } from "../../contract/worker-default-model";
import { newId, toSwiftDate } from "../store/records";
import { Satellites } from "../worker-core/satellite";

const WorkerDefaultInput = z.union([
  z.strictObject({ clear: z.literal(true) }),
  z.strictObject({
    clear: z.literal(false).optional(),
    engine: EngineSchema,
    model: ModelId.nullable().optional(),
    effort: Effort.nullable().optional(),
  }).refine(
    input => input.effort == null || WorkerRoute.safeParse({ engine: input.engine, model: input.model ?? null, effort: input.effort }).success,
    "Unsupported worker effort for this engine.",
  ),
]);

function sameWorkerRoute(a: WorkerRoute | null, b: WorkerRoute | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.engine === b.engine && (a.model ?? null) === (b.model ?? null) && (a.effort ?? null) === (b.effort ?? null);
}

function sanitizeLine(text: string): string {
  return text.replace(/[\x00-\x1f\x7f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim();
}

function workerDefaultDividerText(route: WorkerRoute | null): string {
  if (!route) return "Default worker reset to app global default";
  const parts = [
    displayName(route.engine),
    ...(route.model ? [sanitizeLine(route.model)] : []),
    ...(route.effort ? [`effort ${route.effort}`] : []),
  ];
  return `Default worker set to ${parts.join(" · ")}`;
}

export class RoutedWorkerTools {
  private readonly advertisedModels = new Map<Engine, Set<string>>();
  constructor(private readonly host: Readonly<Pick<Bot, "owner" | "turn" | "options" | "shuttingDown" | "engine">> & {
    readonly headRun: { readonly offersHost: boolean };
  }) {}

  activeRoute(engine: Engine) {
    return effectiveWorkerRoute(engine, this.host.owner.choices().workerRoute, this.host.options.launch?.().workerRoutes);
  }

  advertised(engine: Engine, id: string): boolean {
    return this.advertisedModels.get(engine)?.has(id) === true;
  }

  /**
   * app_list_models: the engine's catalog, with `workerDefault` (what app_handoff runs a worker there with when it names
   * neither), and R13's `places` (the hosts this head's app_handoff may name now) only while it may name one.
   */
  async models(args: Record<string, unknown>, caller: ToolCaller, workerDefault?: (engine: Engine) => WorkerChoice): Promise<unknown> {
    if (caller !== "coordinator" || this.host.turn?.plugin) throw new Error("Model discovery requires a coordinator outside a plugin turn.");
    const engine = args?.engine;
    if (!args || !Object.hasOwn(args, "engine") || Object.keys(args).length !== 1 || !isEngine(engine)) {
      throw new Error("Supply only engine (agy, claude or codex).");
    }
    if (!this.host.options.engineModels) throw new Error("Model discovery is unavailable in this runtime.");
    const turn = this.host.turn;
    const result = await this.host.options.engineModels(engine, this.host.owner.profile);
    if (this.host.turn !== turn || this.host.turn?.plugin) throw new Error("The coordinator turn changed during model discovery.");
    if (result.status !== "ready") {
      this.advertisedModels.delete(engine);
      throw new Error(`${engine} model discovery (${result.status}): ${result.message}`);
    }
    this.advertisedModels.set(engine, new Set(result.models.map(model => model.id)));
    // R13: read after the await (CS-02), so the list is what `host` would accept now; no key while it may name none, nor
    // for a head whose app_handoff has no `host` (a planning turn, one started before the switch was on: CS-18).
    const listed = this.host.headRun.offersHost ? Satellites.places(this.host.engine, this.host.options) : undefined;
    return { engine, ...(workerDefault ? { workerDefault: workerDefault(engine) } : {}), ...result, ...(listed ? { places: listed } : {}) };
  }

  /**
   * app_worker_default: set or clear this bot's own project-level default worker route in bot.json.
   * Direct effect with a chat divider and structured receipt; strictly scoped to `this.host.owner`.
   */
  setWorkerDefault(
    args: Record<string, unknown>,
    caller: ToolCaller,
    presetFor: (engine: Engine) => WorkerChoice,
  ): Record<string, unknown> {
    if (caller !== "coordinator") throw new Error("Only the coordinator can change this project's default worker.");
    if (this.host.turn?.plugin) throw new Error("Project default worker cannot be changed during a plugin turn.");
    const owner = this.host.owner;
    if (this.host.shuttingDown || owner.shuttingDown) throw new Error("The bot is stopping.");
    if (owner.readOnly || owner.problem || owner.profile.problem) {
      throw new Error(owner.problem ?? owner.profile.problem ?? "This bot is read-only.");
    }
    if (owner.profile.tab) throw new Error("Tab-bound bots cannot set a project default worker.");
    if (owner.profile.ephemeral) throw new Error("Ephemeral discussion rooms cannot set a project default worker.");

    const parsed = WorkerDefaultInput.safeParse(args);
    if (!parsed.success) {
      throw new Error("Invalid project worker default arguments: supply engine (claude, codex or agy) with optional model and supported effort, or clear: true alone.");
    }
    const after: WorkerRoute | null = parsed.data.clear === true
      ? null
      : { engine: parsed.data.engine, model: parsed.data.model ?? null, effort: parsed.data.effort ?? null };

    const before = owner.choices().workerRoute;
    const changed = !sameWorkerRoute(before, after);
    if (changed) {
      owner.configure({ workerRoute: after });
      owner.add({ id: newId(), role: "divider", text: workerDefaultDividerText(after), date: toSwiftDate() });
    }
    const activeRoute = effectiveWorkerRoute(this.host.engine, after, this.host.options.launch?.().workerRoutes);
    const target = defaultWorkerRoute(this.host.engine, activeRoute).engine;
    return {
      changed,
      before,
      after,
      effectiveDefault: { engine: target, ...workerDefaultFor(this.host.engine, activeRoute, target, presetFor(target)) },
      usesGlobalDefault: after === null,
    };
  }

  tab(name: TabToolName, args: Record<string, unknown>, caller: ToolCaller): Promise<unknown> {
    const turn = this.host.turn;
    const current = () => !this.host.shuttingDown && (caller === "worker" ||
      !!turn?.open && !turn.plugin && this.host.turn === turn);
    const call = this.host.options.tabTool;
    if (!call) throw new Error("Tab tools are unavailable here.");
    return call(name, args, caller, current, text => this.approveTabWrite(text, current));
  }

  private approveTabWrite(text: string, current: () => boolean): Promise<boolean> {
    if (!current()) return Promise.resolve(false);
    return new Promise(resolve => {
      const id = this.host.owner.appNotice(text, [{ label: "Allow" }, { label: "Deny", recommended: true }], index => {
        clearTimeout(timer);
        resolve(index === 0 && current());
      });
      const timer = setTimeout(() => {
        this.host.owner.settleAppQuestion(id, { answer: "Approval expired" });
        resolve(false);
      }, this.host.options.approvalTimeoutMs);
      timer.unref();
    });
  }

}
