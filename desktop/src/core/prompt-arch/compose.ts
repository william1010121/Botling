// Composes a text from a layout: the fragments in order, each left out when its `when` says so, joined by a line break. No fragment reads another's text,
// and nothing is added to the result afterwards (the invariant of design.md §1: one text written in one go, no sentence appended after the fact).
import { MONITOR_HANDBACK } from "../agent/monitor-policy";
import { CARD_CHART_RULE, INLINE_EXAMPLES } from "../inline-blocks";
import type { OrchestrationRules } from "../orchestration/default-rules";
import { agyWorkerPolicy } from "../prompts-agy";
import { SPEC_DENIED } from "../spec-guard";
import { ACTIONS_FRAGMENTS } from "./fragments/actions";
import { BOT_FRAGMENTS } from "./fragments/bot";
import { ENGINE_FRAGMENTS } from "./fragments/engine";
import { INVARIANTS_FRAGMENTS } from "./fragments/invariants";
import { REPLY_FRAGMENTS } from "./fragments/reply";
import { ROLE_FRAGMENTS } from "./fragments/role";
import { SLOT_FRAGMENTS } from "./fragments/slots";
import { STATE_FRAGMENTS } from "./fragments/state";
import { V2_FRAGMENTS } from "./fragments/v2";
import {
  V2_WORKER_FRAGMENTS, cardWorkerV2Sections, claudeWorkerV2Sections, componentEditorV2Sections,
  editorFrontmatter, legacyCardProjectDir, legacyClaudeWorkerPolicy, legacySummarizerInstructions,
  summarizerV2Sections, type V2SectionParts,
} from "./fragments/v2-workers";
import { WORK_FRAGMENTS } from "./fragments/work";
import { LEGACY_AGY_SYSTEM, LEGACY_SYSTEM, LEGACY_WORKER, V2_AGY_WORKER_SECTIONS, V2_CODEX_WORKER_SECTIONS, V2_SECTIONS, type V2SectionLayout } from "./layouts";
import { cardWorkerRules } from "./notes";
import type { CardWorkerInput, ClaudeWorkerInput, ComponentEditorInput, Composed, Fragment, ManifestEntry, PromptContext, SectionId, SummarizerInput } from "./types";

const CARD_SHOWS_MAX = 10;
const DEFAULT_CODEX_WORKER_FALLBACK = "Execute the assigned task yourself and return concrete evidence. Do not delegate.";

export const ALL_FRAGMENTS: readonly Fragment[] = [
  ...ROLE_FRAGMENTS, ...INVARIANTS_FRAGMENTS, ...REPLY_FRAGMENTS, ...WORK_FRAGMENTS, ...STATE_FRAGMENTS, ...ACTIONS_FRAGMENTS, ...ENGINE_FRAGMENTS, ...BOT_FRAGMENTS, ...SLOT_FRAGMENTS, ...V2_FRAGMENTS, ...V2_WORKER_FRAGMENTS,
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
 * Renders an ordered list of v2 sections (`<name>\n...\n</name>`, one blank line apart; empty sections omitted).
 * Every v2 composer (heads, workers, card worker, component editor, summarizer) renders through this single function.
 */
export function renderV2Sections(sections: readonly V2SectionParts[]): Composed {
  const manifest: ManifestEntry[] = [];
  const blocks: string[] = [];
  let length = 0;
  for (const { section, parts } of sections) {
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

function composeV2Sections(layout: V2SectionLayout, ctx: PromptContext): Composed {
  const resolved: V2SectionParts[] = [];
  for (const { section, fragments } of layout) {
    const parts: { id: string; text: string }[] = [];
    for (const id of fragments) {
      const fragment = REGISTRY.get(id);
      if (!fragment) throw new Error(`prompt-arch: the v2 layout names ${id}, which no fragment has`);
      if (fragment.when && !fragment.when(ctx)) continue;
      parts.push({ id, text: fragment.text(ctx) });
    }
    resolved.push({ section, parts });
  }
  return renderV2Sections(resolved);
}

/**
 * The v2 layout (design.md §1): each section is `<name>` + its fragments, one per line, + `</name>`, the sections one blank line apart; a section with no fragment is left out.
 * The manifest's offsets are into the whole text; the tags themselves belong to no fragment.
 */
export function composeV2(ctx: PromptContext): Composed {
  return composeV2Sections(V2_SECTIONS, ctx);
}

/** The characters each section of a composed text takes: the fragments' words, not the tags or the line breaks between them. */
export function sectionSizes(composed: Composed): Partial<Record<SectionId, number>> {
  const sizes: Partial<Record<SectionId, number>> = {};
  for (const entry of composed.manifest) sizes[entry.section] = (sizes[entry.section] ?? 0) + (entry.end - entry.start);
  return sizes;
}

/** The instructions of the bot the context describes. */
export const composeSystem = (ctx: PromptContext): Composed => (ctx.flags.v2 ? composeV2(ctx) : compose(ctx.engine === "agy" ? LEGACY_AGY_SYSTEM : LEGACY_SYSTEM, ctx));

/** What the bot's app-managed workers are told (v2 when `ctx.desktop?.layout === "v2"`, else legacy byte-identical). */
export const composeWorker = (ctx: PromptContext): Composed => {
  if (ctx.desktop?.layout !== "v2") return compose(LEGACY_WORKER, ctx);
  const engine: "agy" | "codex" = ctx.engine === "agy" ? "agy" : "codex";
  const workerCtx = ctx.engine === engine
    ? ctx
    : { ...ctx, engine, flags: { ...ctx.flags, codex: engine === "codex", agy: engine === "agy" } };
  return composeV2Sections(engine === "agy" ? V2_AGY_WORKER_SECTIONS : V2_CODEX_WORKER_SECTIONS, workerCtx);
};

/** Composes an app-managed Claude execution worker's system text (v2 or byte-identical legacy). */
export function composeClaudeWorker(input: ClaudeWorkerInput = {}): Composed {
  if (input.layout === "v2") return renderV2Sections(claudeWorkerV2Sections(input));
  const text = [legacyClaudeWorkerPolicy(input.rules, input.shotCommand ?? null), input.agentDefinition ?? ""].filter(Boolean).join("\n\n");
  return { text, manifest: [{ id: "legacy.worker.claude", section: "role", start: 0, end: text.length }] };
}

/** Composes an app-managed Codex worker's developerInstructions (v2 or byte-identical legacy with MONITOR_HANDBACK and optional SPEC_DENIED). */
export function composeCodexWorker(ctx: PromptContext, options: { specLocked?: boolean } = {}): Composed {
  const specLocked = options.specLocked === true;
  if (ctx.desktop?.layout === "v2") {
    return composeV2Sections(V2_CODEX_WORKER_SECTIONS, { ...ctx, flags: { ...ctx.flags, workerSpecLocked: specLocked } });
  }
  const base = compose(LEGACY_WORKER, ctx).text;
  const text = composeCodexWorkerFallback(base, specLocked);
  return { text, manifest: [{ id: "legacy.worker.codex", section: "role", start: 0, end: text.length }] };
}

/** Composes Codex worker developerInstructions from a raw fallback base string (used when no typed context callback is wired). */
export function composeCodexWorkerFallback(baseInstructions: string | null | undefined, specLocked: boolean): string {
  return [baseInstructions ?? DEFAULT_CODEX_WORKER_FALLBACK, MONITOR_HANDBACK, ...(specLocked ? [SPEC_DENIED] : [])].join("\n\n");
}

/** Composes an app-managed Antigravity worker's systemPrompt (v2 or byte-identical legacy with agyWorkerPolicy). */
export function composeAgyWorker(ctx: PromptContext, options: { rules?: OrchestrationRules } = {}): Composed {
  const workerCtx = options.rules
    ? { ...ctx, input: { ...ctx.input, rules: options.rules }, ...(ctx.desktop ? { desktop: { ...ctx.desktop, rules: options.rules } } : {}) }
    : ctx;
  if (workerCtx.desktop?.layout === "v2") return composeV2Sections(V2_AGY_WORKER_SECTIONS, workerCtx);
  const base = compose(LEGACY_WORKER, workerCtx).text;
  const text = composeAgyWorkerFallback(base, workerCtx.input.rules);
  return { text, manifest: [{ id: "legacy.worker.agy", section: "role", start: 0, end: text.length }] };
}

/** Composes Antigravity worker systemPrompt from a raw fallback base string (used when no typed context callback is wired). */
export function composeAgyWorkerFallback(baseInstructions: string | null | undefined, rules?: OrchestrationRules): string {
  return [baseInstructions ?? "", agyWorkerPolicy(rules)].join("\n");
}

/** Composes a card worker's system text (M6, B15: v2 has no "Files touched" rule; legacy is byte-identical). */
export function composeCardWorker(input: CardWorkerInput): Composed {
  if (input.layout === "v2") return renderV2Sections(cardWorkerV2Sections(input));
  const text = cardWorkerRules(input.scriptsDir, legacyCardProjectDir(input.scriptsDir), CARD_SHOWS_MAX, CARD_CHART_RULE, INLINE_EXAMPLES);
  return { text, manifest: [{ id: "legacy.card.rules", section: "work", start: 0, end: text.length }] };
}

/** Composes the v2 component-editor agent body (without YAML frontmatter), for budget inspection and wrapping. */
export function composeComponentEditorBody(input: ComponentEditorInput = {}): Composed {
  return renderV2Sections(componentEditorV2Sections(input));
}

/** Composes the v2 component-editor agent file (YAML frontmatter + v2 body), with manifest offsets into the full file. */
export function composeComponentEditorV2(input: ComponentEditorInput = {}): Composed {
  const head = editorFrontmatter(input.model ?? "sonnet");
  const body = composeComponentEditorBody(input);
  const shift = head.length + 1;
  return {
    text: `${head}\n${body.text}\n`,
    manifest: body.manifest.map((entry) => ({ ...entry, start: entry.start + shift, end: entry.end + shift })),
  };
}

/** Composes the catch-up summary instruction text (M6, B16: v2 uses <role>, <invariants>, <reply>; legacy is exact Swift golden). */
export function composeSummarizer(input: SummarizerInput): Composed {
  if (input.layout === "v2") return renderV2Sections(summarizerV2Sections(input));
  const text = legacySummarizerInstructions(input.language);
  return { text, manifest: [{ id: "legacy.summarizer", section: "role", start: 0, end: text.length }] };
}
