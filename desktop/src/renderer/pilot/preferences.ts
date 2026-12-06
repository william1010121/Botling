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
const pinnedProjects = z.array(pilotId);

export function readPinnedProjects(machineId: string): ReadonlySet<string> {
  try {
    const parsed = pinnedProjects.safeParse(JSON.parse(localStorage.getItem(pinnedKey(machineId)) ?? "[]"));
    return new Set(parsed.success ? parsed.data : []);
  } catch {
    return new Set();
  }
}

export function savePinnedProjects(machineId: string, pins: ReadonlySet<string>) {
  try {
    localStorage.setItem(pinnedKey(machineId), JSON.stringify([...pins]));
    return true;
  } catch {
    return false;
  }
}
