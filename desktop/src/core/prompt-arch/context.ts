// The typed context a text is composed from (design.md §4.1): the bot's input, the desktop layer when there is one, and the switches derived from both.
import type { Engine } from "../heads";
import { agyWorkerRuntimeEnabled } from "../agent/agy-capabilities";
import { DEFAULT_ORCHESTRATION_RULES, renderFragments } from "../orchestration/default-rules";
import { DELEGATION_CAPS, delegationPolicy, MAINTAINER_PROMPT_ID } from "./words";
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
  // Codex and Antigravity have no Artifact tool: their results stay local (L-023).
  const publishing = codex || agy ? "localOnly" : input.results;
  const flags: PromptFlags = {
    codex,
    agy,
    claude,
    main,
    sub,
    tree,
    publishing,
    // The session really has it: Claude, not turned off by the engine layer (the caller says), and results not kept local.
    artifactTool: claude && input.artifactTool === true && publishing !== "localOnly",
    maintainer,
    desktop: d !== null,
    appWorkers: workers,
    nativeSubagents: native,
    onRequest,
    customRules,
    desktopMaintainer: dMaintainer,
  };
  return { kind, engine, input, flags, desktop: d };
}
