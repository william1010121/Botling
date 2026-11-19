// The values every fragment reads from a context, named once (what the legacy `botPrompts` computed at its top).
import { join } from "node:path";
import { maintainerEditorRoute } from "../../maintainer-text";
import type { PromptContext } from "../types";
import { MAINTAINER_PROMPT_ID, MEMORY_SECTIONS, profilePaths, routinesRule } from "../words";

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
    /** What a Codex worker is told as its working folder: the same worktree. */
    workingFolder: ctx.flags.tree,
    parentName: input.parentName,
    rules: input.rules,
    inlineBlocks: input.inlineBlocks,
    paths,
    memory: paths.memory,
    isMain: ctx.flags.main,
    codex: ctx.flags.codex,
    waiting: MEMORY_SECTIONS[2].heading,
    decided: MEMORY_SECTIONS[3].heading,
    completionFollowUp: ctx.flags.codex ? "." : "; then check its work yourself and say what you found.",
  };
}

/** The user's own instructions for the bot; Maintainer's name its component editor's route (an app worker on Codex and on app-managed Claude, not the Agent tool). */
export function bodyInstructions(ctx: PromptContext): string {
  const text = ctx.input.profile.instructions ?? "";
  const d = ctx.desktop;
  if (d && d.profile.id === MAINTAINER_PROMPT_ID && (d.engine === "codex" || ctx.flags.appWorkers)) return maintainerEditorRoute(text, d.engine === "codex" ? "codex" : "claude");
  return text;
}

/** The routines rule every engine's bot is told on the desktop; the file is the one `profilePaths` names (in full when the folder is known). */
export function desktopRoutinesRule(ctx: PromptContext): string {
  const p = ctx.desktop!.profile;
  const relative = profilePaths({ role: p.role, folder: p.folder ?? "", memoryPath: "", id: p.id, parent: p.parent }).routines;
  return routinesRule(p.folder ? join(p.folder, relative) : relative);
}

/** The sections the desktop layer tells this bot (the roles a section names include the bot's role). */
export function toldSections(ctx: PromptContext) {
  const d = ctx.desktop;
  return d ? d.sections.filter((section) => section.roles.includes(d.profile.role)) : [];
}
