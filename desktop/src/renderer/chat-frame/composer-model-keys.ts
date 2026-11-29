/** Only head settings are editable in chat. Worker preferences belong to the bot settings panel. */
export const COMPOSER_MODEL_KEYS: readonly string[] = [
  "model", "codexModel", "agyModel", "effort",
  "efforts",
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

