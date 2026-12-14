import type { TabToolName } from "../app-tools/tab-tools";
import type { Bot } from "../bot";
import type { ToolCaller } from "../bot-tools";
import { isEngine, type Engine } from "../heads";
import type { WorkerChoice } from "../../contract/worker-default-model";
import { Satellites } from "../worker-core/satellite";

export class RoutedWorkerTools {
  private readonly advertisedModels = new Map<Engine, Set<string>>();
  constructor(private readonly host: Readonly<Pick<Bot, "owner" | "turn" | "options" | "shuttingDown" | "engine">> & {
    readonly headRun: { readonly offersHost: boolean };
  }) {}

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
