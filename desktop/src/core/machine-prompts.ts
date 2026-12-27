// Where the per-machine instructions live: `<data>/machine-prompts.json`, its own file so no settings reader, plugin or
// bot tool carries it along, and an older build simply never opens it (CS-25). Read at each use; an unreadable or
// damaged file reads as no text (the damaged bytes are kept aside before the next write).
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { ContractError } from "../contract";
import { MACHINE_PROMPT_MAX, type MachinePromptsView } from "../contract/machine-prompts";
import { stateFile } from "./state-file";

/** Keys this build does not know are kept as they are. */
const Stored = z.looseObject({
  local: z.string().optional().catch(undefined),
  satellites: z.record(z.string(), z.unknown()).optional().catch(undefined),
});

const file = (dataDir: string) => stateFile<z.infer<typeof Stored>>({
  path: join(dataDir, "machine-prompts.json"), schema: Stored, fallback: () => ({}), onCorrupt: "keep-and-rename", space: 2, maxBytes: 4_000_000,
});

const usable = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && value.length <= MACHINE_PROMPT_MAX;

export function readMachinePrompts(dataDir: string): MachinePromptsView {
  let stored: z.infer<typeof Stored>;
  try { stored = file(dataDir).read(); } catch { return { local: "", satellites: {} }; }
  return {
    local: usable(stored.local) ? stored.local : "",
    satellites: Object.fromEntries(Object.entries(stored.satellites ?? {}).filter((entry): entry is [string, string] => usable(entry[1]))),
  };
}

/** The text for the machine a process runs on: this one (`satelliteId` absent) or that satellite; "" when none. */
export function machinePromptFor(dataDir: string, satelliteId?: string): string {
  const texts = readMachinePrompts(dataDir);
  if (satelliteId === undefined) return texts.local;
  return Object.hasOwn(texts.satellites, satelliteId) ? texts.satellites[satelliteId]! : "";
}

/** Saves one machine's text (blank: removes it). Refused whole when too long. */
export function setMachinePrompt(dataDir: string, satelliteId: string | undefined, text: string): MachinePromptsView {
  const words = text.trim();
  if (words.length > MACHINE_PROMPT_MAX) {
    throw new ContractError("bad_request", `The machine prompt is ${words.length} characters; the limit is ${MACHINE_PROMPT_MAX}. Nothing was saved.`);
  }
  const state = file(dataDir);
  const stored = state.read();
  const satellites = new Map(Object.entries(stored.satellites ?? {}));
  if (satelliteId !== undefined) {
    if (words) satellites.set(satelliteId, words);
    else satellites.delete(satelliteId);
  }
  state.write({ ...stored, ...(satelliteId === undefined ? { local: words } : {}), satellites: Object.fromEntries(satellites) });
  return readMachinePrompts(dataDir);
}

/** A removed satellite's text goes with it. */
export function forgetSatellitePrompt(dataDir: string, satelliteId: string): void {
  if (Object.hasOwn(readMachinePrompts(dataDir).satellites, satelliteId)) setMachinePrompt(dataDir, satelliteId, "");
}

/** What a head's pluginStamp carries for this machine's text, so a change reaches running heads like a skill change; none without text. */
export function machinePromptStamp(dataDir: string): string[] {
  const text = machinePromptFor(dataDir);
  return text ? [`machine-prompt:${createHash("sha256").update(text).digest("hex").slice(0, 16)}`] : [];
}
