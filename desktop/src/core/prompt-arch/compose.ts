// Composes a text from a layout: the fragments in order, each left out when its `when` says so, joined by a line break. No fragment reads another's text,
// and nothing is added to the result afterwards (the invariant of design.md §1: one text written in one go, no sentence appended after the fact).
import { ACTIONS_FRAGMENTS } from "./fragments/actions";
import { BOT_FRAGMENTS } from "./fragments/bot";
import { ENGINE_FRAGMENTS } from "./fragments/engine";
import { INVARIANTS_FRAGMENTS } from "./fragments/invariants";
import { REPLY_FRAGMENTS } from "./fragments/reply";
import { ROLE_FRAGMENTS } from "./fragments/role";
import { SLOT_FRAGMENTS } from "./fragments/slots";
import { STATE_FRAGMENTS } from "./fragments/state";
import { V2_FRAGMENTS } from "./fragments/v2";
import { WORK_FRAGMENTS } from "./fragments/work";
import { LEGACY_AGY_SYSTEM, LEGACY_SYSTEM, LEGACY_WORKER, V2_SECTIONS } from "./layouts";
import type { Composed, Fragment, ManifestEntry, PromptContext, SectionId } from "./types";

export const ALL_FRAGMENTS: readonly Fragment[] = [
  ...ROLE_FRAGMENTS, ...INVARIANTS_FRAGMENTS, ...REPLY_FRAGMENTS, ...WORK_FRAGMENTS, ...STATE_FRAGMENTS, ...ACTIONS_FRAGMENTS, ...ENGINE_FRAGMENTS, ...BOT_FRAGMENTS, ...SLOT_FRAGMENTS, ...V2_FRAGMENTS,
];
const REGISTRY = new Map<string, Fragment>();
for (const fragment of ALL_FRAGMENTS) {
  if (REGISTRY.has(fragment.id)) throw new Error(`prompt-arch: two fragments have the id ${fragment.id}`);
  REGISTRY.set(fragment.id, fragment);
}
export const fragmentById = (id: string): Fragment | undefined => REGISTRY.get(id);

export function compose(layout: readonly string[], ctx: PromptContext): Composed {
  const manifest: ManifestEntry[] = [];
  const parts: string[] = [];
  let length = 0;
  for (const id of layout) {
    const fragment = REGISTRY.get(id);
    if (!fragment) throw new Error(`prompt-arch: the layout names ${id}, which no fragment has`);
    if (fragment.when && !fragment.when(ctx)) continue;
    const text = fragment.text(ctx);
    const start = length + (parts.length ? 1 : 0);
    manifest.push({ id, section: fragment.section, start, end: start + text.length });
    parts.push(text);
    length = start + text.length;
  }
  return { text: parts.join("\n"), manifest };
}

/**
 * The v2 layout (design.md §1): each section is `<name>` + its fragments, one per line, + `</name>`, the sections one blank line apart; a section with no fragment is left out.
 * The manifest's offsets are into the whole text; the tags themselves belong to no fragment.
 */
export function composeV2(ctx: PromptContext): Composed {
  const manifest: ManifestEntry[] = [];
  const blocks: string[] = [];
  let length = 0;
  for (const { section, fragments } of V2_SECTIONS) {
    const parts: { id: string; text: string }[] = [];
    for (const id of fragments) {
      const fragment = REGISTRY.get(id);
      if (!fragment) throw new Error(`prompt-arch: the v2 layout names ${id}, which no fragment has`);
      if (fragment.when && !fragment.when(ctx)) continue;
      parts.push({ id, text: fragment.text(ctx) });
    }
    if (parts.length === 0) continue;
    const open = `<${section}>\n`;
    const start = length + (blocks.length ? 2 : 0) + open.length;
    let at = start;
    for (const part of parts) {
      const end = at + part.text.length;
      manifest.push({ id: part.id, section, start: at, end });
      at = end + 1;
    }
    const block = `${open}${parts.map((part) => part.text).join("\n")}\n</${section}>`;
    blocks.push(block);
    length = start - open.length + block.length;
  }
  return { text: blocks.join("\n\n"), manifest };
}

/** The characters each section of a composed text takes: the fragments' words, not the tags or the line breaks between them. */
export function sectionSizes(composed: Composed): Partial<Record<SectionId, number>> {
  const sizes: Partial<Record<SectionId, number>> = {};
  for (const entry of composed.manifest) sizes[entry.section] = (sizes[entry.section] ?? 0) + (entry.end - entry.start);
  return sizes;
}

/** The instructions of the bot the context describes. */
export const composeSystem = (ctx: PromptContext): Composed => (ctx.flags.v2 ? composeV2(ctx) : compose(ctx.engine === "agy" ? LEGACY_AGY_SYSTEM : LEGACY_SYSTEM, ctx));
/** What the bot's app-managed workers are told. */
export const composeWorker = (ctx: PromptContext): Composed => compose(LEGACY_WORKER, ctx);
