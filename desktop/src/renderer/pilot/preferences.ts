import { z } from "zod";
import { pilotComposerEngines, pilotEfforts, pilotEngineModel } from "../../contract/pilot";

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
