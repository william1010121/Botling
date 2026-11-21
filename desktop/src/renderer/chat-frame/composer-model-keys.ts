/**
 * The `bot.configure` fields the chat page's pickers may write: the engines' pickers in the "Answer with" row (model,
 * codexModel, agyModel, effort) and the ⚙ popover beside send (the workers' models and efforts, where Claude workers
 * run, an engine's own effort). The core's command validation stays the authority on every value. Not here on purpose:
 * `primary` (the bot's own engine) and anything else only the bot settings page writes.
 */
export const COMPOSER_MODEL_KEYS: readonly string[] = [
  "model", "codexModel", "agyModel", "effort",
  "subagentModel", "subagentEffort", "codexWorkers", "agyWorkerModel", "agyWorkerEffort", "workerMachine", "efforts",
];

/**
 * The chat page's `save` value as a `bot.configure` change, or null when it is not one: not a plain object, empty, or
 * with a key outside COMPOSER_MODEL_KEYS (an array lookup, so "constructor" and "__proto__" are refused too).
 */
export function composerModelChange(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (!keys.length || keys.some((key) => !COMPOSER_MODEL_KEYS.includes(key))) return null;
  return value as Record<string, unknown>;
}

/** What the ⚙ popover may know of Settings › Machines: each machine's name and trust (no ssh alias, fingerprint or relay URL). */
export interface MachineChoicesView { enabled: boolean; machines: { name: string; trust: string }[] }

export function machineChoices(view: { enabled: boolean; machines: { name: string; trust: string }[] }): MachineChoicesView {
  return { enabled: view.enabled, machines: view.machines.map((machine) => ({ name: machine.name, trust: machine.trust })) };
}
