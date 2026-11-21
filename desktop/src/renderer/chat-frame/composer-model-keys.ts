/**
 * The `bot.configure` fields the chat page's pickers may write: the engines' pickers in the "Answer with" row (model,
 * codexModel, agyModel, effort) and the ⚙ popover beside send (the workers' models and efforts, where Claude workers
 * run, an engine's own effort). The core's command validation stays the authority on every value.
 */
export const COMPOSER_MODEL_KEYS: readonly string[] = [
  "model", "codexModel", "agyModel", "effort",
  "subagentModel", "subagentEffort", "codexWorkers", "agyWorkerModel", "agyWorkerEffort", "workerMachine", "efforts",
];
