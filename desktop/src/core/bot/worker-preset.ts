// What a bot's workers run with when a handoff names no model or effort: its ⚙ worker choice, else its head's.
import { botWorkerPreset, defaultWorkerModel, type WorkerChoice } from "../../contract/worker-default-model";
import { codexWorkerConfig } from "../agent/codex-types";
import type { Bot } from "../bot";
import type { Engine } from "../heads";

/** What it reads: the bot's own choices, and the head models an engine's workers fall back to. */
export interface WorkerPresetSource { choices(): ReturnType<Bot["choices"]>; codexModel(): string | null; agyModel(): string | null }

function settingsFor(engine: Engine, source: WorkerPresetSource, choices = source.choices()) {
  return { ...choices, codexModel: engine === "codex" ? source.codexModel() : null, agyModel: engine === "agy" ? source.agyModel() : null };
}

/** Its workers' model and effort on `engine` when a handoff names neither (contract `botWorkerPreset`). */
export function workerPreset(engine: Engine, source: WorkerPresetSource): WorkerChoice {
  return botWorkerPreset(engine, settingsFor(engine, source));
}

/** For route(), which compares the worker choice with the awake head's model: the worker's own choice and that head model. */
export function alternateWorkerDefaults(engine: Engine, source: WorkerPresetSource) {
  const choices = source.choices();
  const { workerModel: model, headModel } = defaultWorkerModel(engine, undefined, settingsFor(engine, source, choices));
  const effort = engine === "claude" ? choices.subagentEffort
    : engine === "agy" ? choices.agyWorkerEffort : codexWorkerConfig(choices.codexWorkers).workerEffort;
  return { model, effort, headModel };
}
