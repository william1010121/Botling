// The lines plugins put in a slot of the schema (design.md §3.2), as the builder renders them: told to the bots of the entry's roles, on the engines and with the abilities
// it names, in the order plugin then id, within the slot's caps. A line that is not one line or is over its cap is left out (the manifest check refuses it first; this is the
// same rule where the words are used). Plugins contribute only through here: nothing in a plugin's line is ever matched, moved or rewritten by the core.
import { join } from "node:path";
import type { PluginSlotId, SlotCapability } from "./schema";
import { SLOT_CAPS } from "./schema";
import type { PromptContext, SlotEntry } from "./types";
import { fillSection } from "./words";

/** The abilities the text's engine has (a line that requires one it lacks is not told: L-023). */
export function hasCapability(ctx: PromptContext, need: SlotCapability): boolean {
  // Antigravity draws no components (no <show>, <component> or <card>).
  return need === "components" ? !ctx.flags.agy : false;
}

/** A line the slot takes: one non-empty line within the slot's entry cap. */
export const fitsSlot = (entry: SlotEntry): boolean => entry.line.trim() !== "" && !/[\r\n]/.test(entry.line) && entry.line.length <= SLOT_CAPS[entry.slot].entry;

/**
 * The entries of `slot` this context is told. `worker`: in legacy (`layout !== "v2"`), `slot.worker-results` receives the head's ctx
 * rather than the worker's, so only the role counts; in v2, workers receive their own engine/flags in ctx and `engines`/`requires` are
 * always enforced (L-023: never leak Claude-only or components-only slots to Antigravity workers).
 * Sorted by plugin, then id; the entries that fit the slot's total are kept in that order, the first one that does not fit ends the list.
 */
export function slotEntries(ctx: PromptContext, slot: PluginSlotId, worker = false): SlotEntry[] {
  const d = ctx.desktop;
  if (!d) return [];
  const ignoreEngine = worker && d.layout !== "v2";
  const told = d.slots.filter((entry) => entry.slot === slot && entry.roles.includes(d.profile.role) && fitsSlot(entry)
    && (ignoreEngine || ((!entry.engines || entry.engines.includes(ctx.engine)) && (entry.requires ?? []).every((need) => hasCapability(ctx, need)))));
  told.sort((a, b) => compare(a.plugin ?? "", b.plugin ?? "") || compare(a.id, b.id));
  const kept: SlotEntry[] = [];
  let total = 0;
  for (const entry of told) {
    const next = total + entry.line.length;
    if (next > SLOT_CAPS[slot].total) break;
    total = next;
    kept.push(entry);
  }
  return kept;
}
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function artifactsFolder(ctx: PromptContext): string {
  const p = ctx.desktop!.profile;
  return p.folder ? join(p.folder, p.role === "main" ? "artifacts" : ".bot/artifacts") : "<your artifacts folder>";
}

/** The lines of `slot` as list items (`- …`) with `{{command}}`, `{{docs}}` and `{{artifacts:…}}` filled in for this bot. */
export function slotLines(ctx: PromptContext, slot: PluginSlotId, worker = false): string[] {
  const artifacts = ctx.desktop ? artifactsFolder(ctx) : "";
  return slotEntries(ctx, slot, worker).map((entry) => `- ${fillSection(entry.line, entry.tool, artifacts)}`);
}

/**
 * The lines of `slot` as plain text, one entry each (the v2 layout writes its own markers). The folder a line names with `{{artifacts:…}}` is told as
 * "<artifacts folder>": the bot's own path is in <bot>, so sections 1–7 stay the same for every bot of a kind (design §5).
 */
export const NEUTRAL_ARTIFACTS = "<artifacts folder>";
export function slotTexts(ctx: PromptContext, slot: PluginSlotId, worker = false): string[] {
  return slotEntries(ctx, slot, worker).map((entry) => fillSection(entry.line, entry.tool, NEUTRAL_ARTIFACTS));
}
