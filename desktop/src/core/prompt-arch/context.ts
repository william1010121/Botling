// The typed context a text is composed from (design.md §4.1): the bot's input, the desktop layer when there is one, and the switches derived from both.
import type { Engine } from "../heads";
import { DEFAULT_ORCHESTRATION_RULES, renderFragments } from "../orchestration/default-rules";
import { headWritesCards } from "../inline-blocks";
import { DELEGATION_CAPS, REPORT_SECTION_ID, MAINTAINER_PROMPT_ID } from "./words";
import { slotEntries } from "./slot-lines";
import type { ContextKind, DesktopLayer, PromptContext, PromptFlags, PromptInput } from "./types";

/** The input with every default filled in (what `botPrompts` destructured). */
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
  const sub = !main && Boolean(profile.parent);
  const d = desktop;
  const workers = d !== null && d.engine === "claude" && d.claudeWorkers;
  const native = d !== null && d.engine === "claude" && !d.claudeWorkers;
  const dMaintainer = d !== null && (d.profile.id === MAINTAINER_PROMPT_ID || d.maintainer != null);
  // The base text has the "In .bot/ only …" line a bot's own files are told (not the main bot, not a sub bot, not Antigravity's short prompt).
  const hasFilesLine = !main && !sub && !agy;
  const flags: PromptFlags = {
    codex,
    agy,
    claude: engine === "claude",
    main,
    sub,
    tree,
    // Codex has no Artifact tool: its results stay local.
    publishing: codex ? "localOnly" : input.results,
    blocks: input.inlineBlocks,
    maintainer: profile.id === MAINTAINER_PROMPT_ID || dMaintainer,
    desktop: d !== null,
    appWorkers: workers,
    nativeSubagents: native,
    onRequest: d !== null && d.profile.delegation === "onRequest" && d.profile.role !== "main" && d.engine === "claude",
    // A Claude head whose workers are the app's (not Maintainer) writes only `<card>` for numbers, comparisons and charts (2026-11-18, the user).
    cards: d !== null && input.inlineBlocks && engine === "claude" && headWritesCards(d.engine, d.claudeWorkers, d.inlineBlocks, dMaintainer),
    reportCommand: false,
    v2: false,
    customRules: false,
    desktopMaintainer: dMaintainer,
    subBotRule: d !== null && hasFilesLine && d.profile.role !== "main" && !d.profile.parent && !dMaintainer ? (d.engine === "claude" && !workers ? "native" : "worker") : null,
  };
  const kind: ContextKind = main ? "mainBot" : flags.maintainer ? "maintainer" : sub ? "subBot" : profile.job != null ? "ownBot" : "projectHead";
  // v2 is written for Claude heads with app workers and inline/card guidance (project head, own bot, sub bot, main bot, and Maintainer; M4–M5).
  // Maintainer keeps `<show>` (no `<card>`), while every other v2 head uses `<card>`. Codex, Antigravity, native subagents, no guidance, and `onRequest` keep legacy until M6–M7.
  const v2 = d !== null && d.layout === "v2" && flags.claude && flags.appWorkers && !flags.onRequest
    && (kind === "maintainer" ? flags.desktopMaintainer && flags.blocks && d.inlineBlocks : flags.cards && !flags.desktopMaintainer);
  const customRules = v2 && (kind === "mainBot"
    ? renderFragments(input.rules.claudeMainLine()) !== renderFragments(DEFAULT_ORCHESTRATION_RULES.claudeMainLine())
    : renderFragments(input.rules.claudeLine(DELEGATION_CAPS.claude)) !== renderFragments(DEFAULT_ORCHESTRATION_RULES.claudeLine(DELEGATION_CAPS.claude)));
  const ctx: PromptContext = { kind, engine, input, flags: { ...flags, v2, customRules }, desktop: d };
  // botling.report's one line (slot reply.output, with its command resolved) is TOLD to this bot (its role, engine, abilities and the slot's caps, as the builder
  // renders it): the results rule then names the hand-written page as "any other page".
  const told = d !== null && slotEntries(ctx, "reply.output").some((entry) => entry.id === REPORT_SECTION_ID && Boolean(entry.tool));
  return told ? { ...ctx, flags: { ...ctx.flags, reportCommand: true } } : ctx;
}
