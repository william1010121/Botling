import { z } from "zod";
import { pilotComposerEngines, pilotEfforts, pilotEngineModel, pilotId, type PilotEffort, type PilotEngineModel } from "../../contract/pilot";

type Engine = typeof pilotComposerEngines[number];

// The machine-wide composer default of the first Pilot builds; only read now, to seed a bot that has no engine settings yet.
const legacyDefaults = z.object({
  engine: z.enum(pilotComposerEngines).optional(),
  model: pilotEngineModel.optional(),
  effort: pilotEfforts.optional(),
}).refine(({ engine, model, effort }) => (!model && !effort) || (
  engine !== undefined && (!effort || (model?.efforts.includes(effort) && (effort !== "max" || engine === "claude")))
));

/** One engine's remembered model and reasoning level (a level only with a model that offers it; "max" only on Claude). */
export type EngineChoice = { model?: PilotEngineModel; effort?: PilotEffort };
/**
 * A bot's engines on this machine: which of Claude, Codex and Antigravity the composer offers (all three by default), the
 * engine a message goes to (none: Core decides), and each engine's remembered model and reasoning level.
 */
export type BotEngines = {
  enabled: readonly Engine[];
  primary?: Engine;
  choices: Readonly<Partial<Record<Engine, EngineChoice>>>;
};

export const defaultBotEngines: BotEngines = Object.freeze({ enabled: pilotComposerEngines, choices: Object.freeze({}) });

const choiceFor = (engine: Engine) => z.object({ model: pilotEngineModel.optional(), effort: pilotEfforts.optional() })
  .refine(({ model, effort }) => !effort || (!!model && model.efforts.includes(effort) && (effort !== "max" || engine === "claude")))
  .optional().catch(undefined);
const botEngines = z.object({
  enabled: z.array(z.enum(pilotComposerEngines)).min(1).max(pilotComposerEngines.length)
    .refine((list) => new Set(list).size === list.length).catch([...pilotComposerEngines]),
  primary: z.enum(pilotComposerEngines).optional().catch(undefined),
  choices: z.object({ claude: choiceFor("claude"), codex: choiceFor("codex"), agy: choiceFor("agy") }).catch({}),
});

/** The canonical form: engines in the fixed order, a primary that is enabled, and no empty choices. */
export function normalizeBotEngines(value: { enabled: readonly Engine[]; primary?: Engine; choices: Partial<Record<Engine, EngineChoice | undefined>> }): BotEngines {
  const parsed = botEngines.safeParse(value);
  if (!parsed.success) return defaultBotEngines;
  const enabled = pilotComposerEngines.filter((engine) => parsed.data.enabled.includes(engine));
  const choices: Partial<Record<Engine, EngineChoice>> = {};
  for (const engine of pilotComposerEngines) {
    const choice = parsed.data.choices[engine];
    if (choice?.model) choices[engine] = choice.effort ? { model: choice.model, effort: choice.effort } : { model: choice.model };
  }
  const primary = parsed.data.primary && enabled.includes(parsed.data.primary) ? parsed.data.primary : undefined;
  return primary ? { enabled, primary, choices } : { enabled, choices };
}

/** The same engines with one engine's remembered model and level replaced. */
export function withChoice(engines: BotEngines, engine: Engine, choice: EngineChoice): BotEngines {
  const choices: Partial<Record<Engine, EngineChoice>> = { ...engines.choices };
  choices[engine] = choice;
  return { ...engines, choices };
}

const enginesKey = (machineId: string, botId: string) => "pilot:engines:" + machineId + ":" + botId;
const legacyKey = (machineId: string) => "pilot:defaults:" + machineId;

function fromLegacy(raw: string | null): BotEngines {
  if (!raw) return defaultBotEngines;
  const parsed = legacyDefaults.safeParse(JSON.parse(raw));
  if (!parsed.success || !parsed.data.engine) return defaultBotEngines;
  const { engine, model, effort } = parsed.data;
  const choices: Partial<Record<Engine, EngineChoice>> = {};
  if (model) choices[engine] = effort ? { model, effort } : { model };
  return normalizeBotEngines({ enabled: pilotComposerEngines, primary: engine, choices });
}

// localStorage is the source of truth; `memo` keeps one object per stored text (a stable snapshot for React), and the value
// last saved when the write itself failed (a full or blocked storage), so the page still follows the user's choice.
const memo = new Map<string, { stored: string; value: BotEngines }>();
const listeners = new Set<() => void>();

function storedText(key: string, machineId: string) {
  try {
    const raw = localStorage.getItem(key);
    return raw ?? "legacy:" + (localStorage.getItem(legacyKey(machineId)) ?? "");
  } catch {
    return "unavailable";
  }
}

export function readBotEngines(machineId: string, botId: string): BotEngines {
  const key = enginesKey(machineId, botId);
  const stored = storedText(key, machineId);
  const known = memo.get(key);
  if (known?.stored === stored) return known.value;
  let value = defaultBotEngines;
  try {
    if (stored.startsWith("legacy:")) value = fromLegacy(stored.slice(7) || null);
    else if (stored !== "unavailable") value = normalizeBotEngines(botEngines.parse(JSON.parse(stored)));
  } catch { value = defaultBotEngines; }
  memo.set(key, { stored, value });
  return value;
}

/** Save a bot's engines; answers false when the browser storage refused it (the page keeps the choice until it reloads). */
export function saveBotEngines(machineId: string, botId: string, next: BotEngines): boolean {
  const key = enginesKey(machineId, botId);
  const value = normalizeBotEngines(next);
  const text = JSON.stringify(value);
  let ok = true;
  try { localStorage.setItem(key, text); } catch { ok = false; }
  memo.set(key, { stored: ok ? text : storedText(key, machineId), value });
  for (const listener of listeners) listener();
  return ok;
}

export function subscribeBotEngines(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => { if (event.key?.startsWith("pilot:")) listener(); };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

const pinnedKey = (machineId: string) => "pilot:pinned:" + machineId;
const idleKey = (machineId: string) => "pilot:idle:" + machineId;
const projectIds = z.array(pilotId);

function readProjectIds(storageKey: string): ReadonlySet<string> {
  try {
    const parsed = projectIds.safeParse(JSON.parse(localStorage.getItem(storageKey) ?? "[]"));
    return new Set(parsed.success ? parsed.data : []);
  } catch {
    return new Set();
  }
}

function saveProjectIds(storageKey: string, ids: ReadonlySet<string>) {
  try {
    localStorage.setItem(storageKey, JSON.stringify([...ids]));
    return true;
  } catch {
    return false;
  }
}

export const readPinnedProjects = (machineId: string) => readProjectIds(pinnedKey(machineId));
export const savePinnedProjects = (machineId: string, ids: ReadonlySet<string>) => saveProjectIds(pinnedKey(machineId), ids);
export const readManuallyIdleProjects = (machineId: string) => readProjectIds(idleKey(machineId));
export const saveManuallyIdleProjects = (machineId: string, ids: ReadonlySet<string>) => saveProjectIds(idleKey(machineId), ids);
