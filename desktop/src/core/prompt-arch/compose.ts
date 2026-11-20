// Composes every Botling system text in the v2 layout (prompt architecture M8, design.md §1):
// one text written in one go from typed fragments, with zero post-hoc patching or legacy layouts.
import type { OrchestrationRules } from "../orchestration/default-rules";
import { makeContext, normalize } from "./context";
import { V2_FRAGMENTS } from "./fragments/v2";
import {
  V2_WORKER_FRAGMENTS, cardWorkerV2Sections, claudeWorkerV2Sections, componentEditorV2Sections,
  editorFrontmatter, summarizerV2Sections, type V2SectionParts,
} from "./fragments/v2-workers";
import { V2_AGY_WORKER_SECTIONS, V2_CODEX_WORKER_SECTIONS, V2_SECTIONS, type V2SectionLayout } from "./layouts";
import type { CardWorkerInput, ClaudeWorkerInput, ComponentEditorInput, Composed, Fragment, ManifestEntry, PromptContext, SectionId, SummarizerInput } from "./types";

export const ALL_FRAGMENTS: readonly Fragment[] = [...V2_FRAGMENTS, ...V2_WORKER_FRAGMENTS];
const REGISTRY = new Map<string, Fragment>();
for (const fragment of ALL_FRAGMENTS) {
  if (REGISTRY.has(fragment.id)) throw new Error(`prompt-arch: two fragments have the id ${fragment.id}`);
  REGISTRY.set(fragment.id, fragment);
}
export const fragmentById = (id: string): Fragment | undefined => REGISTRY.get(id);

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

/** The system instructions of the head context (v2 only). */
export const composeSystem = (ctx: PromptContext): Composed => composeV2(ctx);

/** What the bot's app-managed Codex or Antigravity workers are told (v2 only). */
export const composeWorker = (ctx: PromptContext): Composed => {
  const engine: "agy" | "codex" = ctx.engine === "agy" ? "agy" : "codex";
  const workerCtx = ctx.engine === engine
    ? ctx
    : { ...ctx, engine, flags: { ...ctx.flags, claude: false, codex: engine === "codex", agy: engine === "agy" } };
  return composeV2Sections(engine === "agy" ? V2_AGY_WORKER_SECTIONS : V2_CODEX_WORKER_SECTIONS, workerCtx);
};

/** Composes an app-managed Claude execution worker's system text (v2 only). */
export function composeClaudeWorker(input: ClaudeWorkerInput = {}): Composed {
  return renderV2Sections(claudeWorkerV2Sections(input));
}

/** Composes an app-managed Codex worker's developerInstructions (v2 only, including MONITOR_HANDBACK and optional SPEC_DENIED). */
export function composeCodexWorker(ctx: PromptContext, options: { specLocked?: boolean } = {}): Composed {
  const specLocked = options.specLocked === true;
  const workerCtx: PromptContext = { ...ctx, engine: "codex", flags: { ...ctx.flags, claude: false, codex: true, agy: false, workerSpecLocked: specLocked } };
  return composeV2Sections(V2_CODEX_WORKER_SECTIONS, workerCtx);
}

/** Composes Codex worker developerInstructions in v2 when CodexThreadAdapter is instantiated standalone without workerInstructionsFor. */
export function composeCodexWorkerStandalone(options: { cwd?: string; baseInstructions?: string | null; specLocked?: boolean } = {}): string {
  const folder = options.cwd || ".";
  const ctx = makeContext(normalize({
    profile: { name: "Coordinator", role: "manager", folder, memoryPath: ".bot/memory.md", job: null, instructions: options.baseInstructions ?? null },
    engine: "codex",
  }));
  return composeCodexWorker(ctx, { specLocked: options.specLocked === true }).text;
}

/** Composes an app-managed Antigravity worker's systemPrompt (v2 only). */
export function composeAgyWorker(ctx: PromptContext, options: { rules?: OrchestrationRules } = {}): Composed {
  const workerCtx: PromptContext = {
    ...ctx,
    engine: "agy",
    flags: { ...ctx.flags, claude: false, codex: false, agy: true },
    input: options.rules ? { ...ctx.input, rules: options.rules } : ctx.input,
    ...(ctx.desktop ? { desktop: options.rules ? { ...ctx.desktop, rules: options.rules } : ctx.desktop } : {}),
  };
  return composeV2Sections(V2_AGY_WORKER_SECTIONS, workerCtx);
}

/** Composes Antigravity worker systemPrompt in v2 when AgyAcpAdapter is instantiated standalone without workerInstructionsFor. */
export function composeAgyWorkerStandalone(options: { cwd?: string; baseInstructions?: string | null; rules?: OrchestrationRules } = {}): string {
  const folder = options.cwd || ".";
  const ctx = makeContext(normalize({
    profile: { name: "Coordinator", role: "manager", folder, memoryPath: ".bot/memory.md", job: null, instructions: options.baseInstructions ?? null },
    engine: "agy",
    ...(options.rules ? { rules: options.rules } : {}),
  }));
  return composeAgyWorker(ctx, { ...(options.rules ? { rules: options.rules } : {}) }).text;
}

/** Composes a card worker's system text (v2 only, B15: no "Files touched" rule). */
export function composeCardWorker(input: CardWorkerInput): Composed {
  return renderV2Sections(cardWorkerV2Sections(input));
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

/** Composes the catch-up summary instruction text (v2 only, B16: <role>, <invariants>, <reply>). */
export function composeSummarizer(input: SummarizerInput): Composed {
  return renderV2Sections(summarizerV2Sections(input));
}
