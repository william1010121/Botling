// Shared derived values read by v2 fragments from a PromptContext.
import type { PromptContext } from "../types";
import { MEMORY_SECTIONS, profilePaths } from "../words";

export function L(ctx: PromptContext) {
  const input = ctx.input;
  const paths = profilePaths(input.profile);
  return {
    profile: input.profile,
    language: input.language,
    heads: input.heads,
    engine: ctx.engine,
    /** The app worktree the session stands in (null: none, never the main bot's). */
    tree: ctx.flags.tree,
    parentName: input.parentName,
    rules: input.rules,
    inlineBlocks: input.inlineBlocks,
    paths,
    memory: paths.memory,
    isMain: ctx.flags.main,
    codex: ctx.flags.codex,
    waiting: MEMORY_SECTIONS[2].heading,
    decided: MEMORY_SECTIONS[3].heading,
  };
}
