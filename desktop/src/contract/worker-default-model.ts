import type { BotSettingsView } from "./views-settings";

type Engine = BotSettingsView["engines"][number];

type Route = { engine: Engine; model: string | null; effort?: string | null };

/** The app route is keyed by the dispatching head. Without one the worker stays on that head's engine. */
export function defaultWorkerRoute(coordinator: Engine, route: Route | undefined): Route {
  return route ?? { engine: coordinator, model: null };
}

/** A worker whose engine settings leave the model unset inherits its head's model, then the runtime default. */
export function workerModelOrHead(model: string | null | undefined, head: string | null | undefined): string | null {
  return model ?? head ?? null;
}

type EngineModels = Partial<Pick<BotSettingsView, "model" | "codexModel" | "agyModel" | "subagentModel" | "agyWorkerModel">> & {
  codexWorkers?: { model: string | null } | null;
};

/** The configured default for a new handoff with no requested engine or model. */
export function defaultWorkerModel(coordinator: Engine, route: Route | undefined, settings: EngineModels) {
  const { engine, model } = defaultWorkerRoute(coordinator, route);
  const models = {
    claude: { worker: settings.subagentModel, head: settings.model },
    codex: { worker: settings.codexWorkers?.model, head: settings.codexModel },
    agy: { worker: settings.agyWorkerModel, head: settings.agyModel },
  };
  const prefs = Object.hasOwn(models, engine) ? models[engine] : undefined;
  const workerModel = prefs?.worker ?? null;
  const headModel = prefs?.head ?? null;
  return { engine, model: model ?? workerModelOrHead(workerModel, headModel), workerModel, headModel };
}
