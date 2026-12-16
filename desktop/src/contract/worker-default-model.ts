import type { BotSettingsView } from "./views-settings";
import { EFFORTS_BY_ENGINE } from "./efforts";

type Engine = BotSettingsView["engines"][number];

type Route = { engine: Engine; model: string | null; effort?: string | null };

/** The worker route in effect for `coordinator`: this project's own override first, else the app's route for that coordinator. */
export function effectiveWorkerRoute(
  coordinator: Engine,
  projectRoute: Route | null | undefined,
  globalRoutes?: Partial<Record<Engine, Route>>,
): Route | undefined {
  if (projectRoute) return projectRoute;
  return globalRoutes && Object.hasOwn(globalRoutes, coordinator) ? globalRoutes[coordinator] : undefined;
}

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

/** A worker's model and effort (null: the engine's own default). */
export type WorkerChoice = { model: string | null; effort: string | null };

type EngineEfforts = Partial<Record<Engine, string | null>>;
type WorkerSettings = EngineModels & {
  subagentEffort?: string | null; agyWorkerEffort?: string | null; codexWorkers?: { model: string | null; effort?: string | null } | null;
  efforts?: EngineEfforts | null;
};

/** An effort this engine takes: as given, `max` as `xhigh` where the engine stops at `xhigh`, else none. */
function takenEffort(engine: Engine, effort: string | null | undefined): string | null {
  const levels: readonly string[] = EFFORTS_BY_ENGINE[engine];
  if (effort && levels.includes(effort)) return effort;
  return effort === "max" && levels.includes("xhigh") ? "xhigh" : null;
}

/** What this bot's workers on `engine` run with when a handoff names neither: its ⚙ worker choice, else its head's. */
export function botWorkerPreset(engine: Engine, settings: WorkerSettings): WorkerChoice {
  const { model } = defaultWorkerModel(engine, undefined, settings);
  const own = { claude: settings.subagentEffort, codex: settings.codexWorkers?.effort, agy: settings.agyWorkerEffort };
  const worker = Object.hasOwn(own, engine) ? own[engine] : null;
  const head = settings.efforts && Object.hasOwn(settings.efforts, engine) ? settings.efforts[engine] : null;
  return { model, effort: takenEffort(engine, worker) ?? takenEffort(engine, head) };
}

/** The default for a handoff to `engine` from a `coordinator` head: the app's worker route when it sends there, else the bot's preset. */
export function workerDefaultFor(coordinator: Engine, route: Route | undefined, engine: Engine, preset: WorkerChoice): WorkerChoice {
  const routed = defaultWorkerRoute(coordinator, route);
  if (routed.engine !== engine) return preset;
  return { model: routed.model ?? preset.model, effort: routed.effort ?? preset.effort };
}

/** A worker's engine with its model and effort. */
export type EngineChoice = WorkerChoice & { engine: Engine };

/**
 * A worker the bot started off its default: what it ran with, and that default. `engine` (on both) only when it left the
 * engine the user's worker route sends to (the user's default worker); without it the pick is a model or effort on the same engine.
 */
export type WorkerPick = WorkerChoice & { engine?: Engine; default: WorkerChoice & { engine?: Engine } };

const choiceText = (choice: WorkerChoice) => `${choice.model ?? "the engine's default model"}, effort ${choice.effort ?? "the engine's default"}`;

/**
 * The sentence the handoff receipt gives a head that left the user's default worker: what it runs on instead, the
 * default it left (both defaults when it left the route's engine: the user's default worker and that engine's own), and
 * the rule the app_handoff descriptions state (CS-20: the guard repeated where the choice lands).
 */
export function leftDefaultNote(used: EngineChoice, userDefault: EngineChoice, engineDefault?: WorkerChoice | null): string {
  const left = used.engine === userDefault.engine
    ? `This worker runs on ${choiceText(used)} instead of the user's worker default (${choiceText(userDefault)}).`
    : `This worker runs on ${used.engine} (${choiceText(used)}${engineDefault ? `; ${used.engine}'s own worker default is ${choiceText(engineDefault)}` : ""}) ` +
      `instead of the user's default worker (${userDefault.engine}, ${choiceText(userDefault)}).`;
  return `${left} Leave the user's worker defaults only when the user asked for it in this chat or in instructions the user saved; otherwise omit engine, model and effort.`;
}

const sameChoice = (a: string | null, b: string | null) => (a?.trim().toLowerCase() || null) === (b?.trim().toLowerCase() || null);

/** The pick when `used` differs from `preset`, else null (it ran on the default). */
export function workerPick(used: WorkerChoice, preset: WorkerChoice): WorkerPick | null {
  if (sameChoice(used.model, preset.model) && sameChoice(used.effort, preset.effort)) return null;
  return { ...used, default: preset };
}
