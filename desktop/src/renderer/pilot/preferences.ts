import { z } from "zod";
import { pilotComposerEngines, pilotEfforts, pilotEngineModel, pilotId } from "../../contract/pilot";

const preferences = z.object({
  engine: z.enum(pilotComposerEngines).optional(),
  model: pilotEngineModel.optional(),
  effort: pilotEfforts.optional(),
}).refine(({ engine, model, effort }) => (!model && !effort) || (
  engine !== undefined && (!effort || (model?.efforts.includes(effort) && (effort !== "max" || engine === "claude")))
));

export type ComposerDefaults = z.infer<typeof preferences>;

const key = (machineId: string) => "pilot:defaults:" + machineId;

export function readComposerDefaults(machineId: string): ComposerDefaults {
  try {
    const value = localStorage.getItem(key(machineId));
    if (value) {
      const parsed = preferences.safeParse(JSON.parse(value));
      if (parsed.success) return parsed.data;
    }
  } catch { return {}; }
  return {};
}

export function saveComposerDefaults(machineId: string, value: ComposerDefaults) {
  localStorage.setItem(key(machineId), JSON.stringify(value));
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
