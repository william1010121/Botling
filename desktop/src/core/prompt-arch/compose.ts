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
import { WORK_FRAGMENTS } from "./fragments/work";
import { LEGACY_AGY_SYSTEM, LEGACY_SYSTEM, LEGACY_WORKER } from "./layouts";
import type { Composed, Fragment, ManifestEntry, PromptContext } from "./types";

export const ALL_FRAGMENTS: readonly Fragment[] = [
  ...ROLE_FRAGMENTS, ...INVARIANTS_FRAGMENTS, ...REPLY_FRAGMENTS, ...WORK_FRAGMENTS, ...STATE_FRAGMENTS, ...ACTIONS_FRAGMENTS, ...ENGINE_FRAGMENTS, ...BOT_FRAGMENTS, ...SLOT_FRAGMENTS,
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

/** The instructions of the bot the context describes. */
export const composeSystem = (ctx: PromptContext): Composed => compose(ctx.engine === "agy" ? LEGACY_AGY_SYSTEM : LEGACY_SYSTEM, ctx);
/** What the bot's app-managed workers are told. */
export const composeWorker = (ctx: PromptContext): Composed => compose(LEGACY_WORKER, ctx);
