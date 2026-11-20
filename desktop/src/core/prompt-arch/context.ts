// The typed context a text is composed from (design.md §4.1): the bot's input, the desktop layer when there is one, and the switches derived from both.
import type { Engine } from "../heads";
import { agyWorkerRuntimeEnabled } from "../agent/agy-capabilities";
import { DEFAULT_ORCHESTRATION_RULES, renderFragments } from "../orchestration/default-rules";
import { headWritesCards } from "../inline-blocks";
import { DELEGATION_CAPS, delegationPolicy, REPORT_SECTION_ID, MAINTAINER_PROMPT_ID } from "./words";
import { slotEntries } from "./slot-lines";
import type { ContextKind, DesktopLayer, PromptContext, PromptFlags, PromptInput } from "./types";

/** The input with every default filled in. */
export type NormalInput = PromptContext["input"];

export function normalize(input: PromptInput): NormalInput {
  return {
    ...input,
    results: input.results ?? "artifactUnlessSensitive",
    language: input.language ?? "en",
    heads: input.heads ?? null,
    engine: input.engine ?? "claude",
    workingFolder: input.workingFolder ?? null,
    parentName: input.parentName ?? null,
    rules: input.rules ?? DEFAULT_ORCHESTRATION_RULES,
    inlineBlocks: input.inlineBlocks ?? false,
  };
}

export function makeContext(input: NormalInput, desktop: DesktopLayer | null = null): PromptContext {
  const engine: Engine = input.engine ?? "claude";
  const profile = input.profile;
  const main = profile.role === "main";
  const attached = input.workingFolder;
  // Only a project or bot session can stand in an app worktree; the main bot never does.
  const tree = main || !attached || attached === profile.folder ? null : attached;
  const codex = engine === "codex";
  const agy = engine === "agy";
  const claude = engine === "claude";
  const sub = !main && Boolean(profile.parent);
  const d = desktop;
  // Claude defaults to app-managed workers when no desktop layer overrides it; native subagents only when explicitly set (`claudeWorkers: false`).
  const workers = claude && (d === null ? true : d.claudeWorkers);
  const native = claude && d !== null && !d.claudeWorkers;
  const dMaintainer = d !== null && (d.profile.id === MAINTAINER_PROMPT_ID || d.maintainer != null);
  const maintainer = profile.id === MAINTAINER_PROMPT_ID || dMaintainer;
  // Antigravity draws no components (L-023); when desktop layer is present, both layers must agree inlineBlocks is enabled.
  const blocks = !agy && (d !== null ? input.inlineBlocks && d.inlineBlocks : input.inlineBlocks);
  const onRequest = d !== null && d.profile.delegation === "onRequest" && d.profile.role !== "main" && claude;
  const kind: ContextKind = main ? "mainBot" : maintainer ? "maintainer" : sub ? "subBot" : profile.job != null ? "ownBot" : "projectHead";
  const customRules = claude
    ? (kind === "mainBot"
      ? renderFragments(input.rules.claudeMainLine()) !== renderFragments(DEFAULT_ORCHESTRATION_RULES.claudeMainLine())
      : onRequest
        ? renderFragments(input.rules.onRequestLine(DELEGATION_CAPS.claude)) !== renderFragments(DEFAULT_ORCHESTRATION_RULES.onRequestLine(DELEGATION_CAPS.claude))
        : renderFragments(input.rules.claudeLine(DELEGATION_CAPS.claude)) !== renderFragments(DEFAULT_ORCHESTRATION_RULES.claudeLine(DELEGATION_CAPS.claude)))
    : (codex || (agy && agyWorkerRuntimeEnabled()))
      && delegationPolicy(DELEGATION_CAPS[engine], { engine, worktree: null }, input.rules) !== delegationPolicy(DELEGATION_CAPS[engine], { engine, worktree: null }, DEFAULT_ORCHESTRATION_RULES);
  const flags: PromptFlags = {
    codex,
    agy,
    claude,
    main,
    sub,
    tree,
    // Codex and Antigravity have no Artifact tool: their results stay local (L-023).
    publishing: codex || agy ? "localOnly" : input.results,
    blocks,
    maintainer,
    desktop: d !== null,
    appWorkers: workers,
    nativeSubagents: native,
    onRequest,
    // A Claude head with app-managed workers and inline/card guidance (not Maintainer) writes `<card>` for figures and charts.
    cards: headWritesCards(engine, workers, blocks, maintainer),
    reportCommand: false,
    customRules,
    desktopMaintainer: dMaintainer,
  };
  const ctx: PromptContext = { kind, engine, input, flags, desktop: d };
  // botling.report's one line (slot reply.output, with its command resolved) is TOLD to this bot.
  const told = d !== null && slotEntries(ctx, "reply.output").some((entry) => entry.id === REPORT_SECTION_ID && Boolean(entry.tool));
  return told ? { ...ctx, flags: { ...ctx.flags, reportCommand: true } } : ctx;
}
