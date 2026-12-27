// The user's own instructions for one machine: one plain text for this machine and one per SSH satellite, given to every
// bot and worker that runs there. Only the user reads or writes them, in this machine's own window (`USER_ONLY_COMMAND_TYPES`).
import { z } from "zod";
import { SatelliteKey } from "./satellites";

/** The longest text one machine takes (UTF-16 units, what the editor counts). A longer one is refused whole, never cut. */
export const MACHINE_PROMPT_MAX = 4_000;
/** The most a command carries: over `MACHINE_PROMPT_MAX` is still read, so the refusal can say how long it was. */
const TEXT_MAX = 100_000;

export const MACHINE_PROMPT_COMMANDS = [
  z.strictObject({ type: z.literal("machinePrompts.get") }),
  /** `satelliteId` absent: this machine. An empty (or blank) `text` removes that machine's instructions. */
  z.strictObject({ type: z.literal("machinePrompts.set"), satelliteId: SatelliteKey.optional(), text: z.string().max(TEXT_MAX) }),
] as const;

export interface MachinePromptsView {
  /** This machine's text ("" when none). */
  local: string;
  /** By satellite id; a satellite with no text is left out. */
  satellites: Record<string, string>;
}
