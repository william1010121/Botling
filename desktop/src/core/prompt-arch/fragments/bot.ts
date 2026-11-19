// The facts that differ per bot (the schema's <bot>): files it owns, job, the user's instructions, what a plugin told it.
import type { Fragment } from "../types";
import { L } from "./locals";
import { SUB_BOT_RELAY_PREFIX, instructionsFileLine, pluginSubBotLine, subBotRule, workerSubBotRule, worktreeWorkerLine } from "../words";
import { progressFile } from "../../sub-bots";

export const BOT_FRAGMENTS: Fragment[] = [
  {
    id: "bot.files",
    section: "bot",
    when: (ctx) => !ctx.flags.main && !ctx.flags.sub,
    text: (ctx) => {
    const { memory, paths } = L(ctx);
    const f = ctx.flags;
    const owned = `${memory}, ${paths.routines}`;
    // On the desktop a bot's own sub bots write handoff.md and progress.md, and are told how to move a running worker out into one.
    if (f.subBotRule) return `- In .bot/ only ${owned}, inbox.md, artifacts/, card-scripts/, and the handoff.md and progress.md files under .bot/subagents/<id>/ are yours, and archive/ to read; leave every other file alone.\n${f.subBotRule === "native" ? subBotRule : workerSubBotRule}`;
    if (f.desktopMaintainer) return `- In .bot/ only ${owned}, inbox.md, artifacts/ and card-scripts/ are yours, and archive/ to read; leave every other file alone.`;
    return `- In .bot/ only ${owned}, inbox.md and artifacts/ are yours, and archive/ to read; leave every other file alone.`;
  },
  },
  {
    id: "bot.instructions",
    section: "bot",
    when: (ctx) => !ctx.flags.main,
    text: (ctx) => bodyInstructions(ctx),
  },
  {
    id: "bot.agy-job",
    section: "bot",
    when: (ctx) => (ctx.input.profile.job ?? "") !== "",
    text: (ctx) => {
    const { profile } = L(ctx);
    return profile.job ?? "";
  },
  },
  {
    id: "bot.agy-instructions",
    section: "bot",
    when: (ctx) => (ctx.input.profile.instructions ?? "") !== "",
    text: (ctx) => bodyInstructions(ctx),
  },
  {
    id: "bot.plugin-sub-line",
    section: "bot",
    when: (ctx) => !!(ctx.desktop && ctx.desktop.profile.parent && ctx.desktop.profile.plugin && ctx.desktop.profile.folder && ctx.desktop.profile.id),
    text: (ctx) => {
    const p = ctx.desktop!.profile;
    return pluginSubBotLine(progressFile(p.folder!, p.id!));
  },
  },
  {
    id: "bot.instructions-file",
    section: "bot",
    when: (ctx) => !!ctx.desktop?.profile.instructionsFile,
    text: (ctx) => instructionsFileLine(ctx.desktop!.profile.instructionsFile!),
  },
  {
    id: "bot.agy-sub",
    section: "bot",
    when: (ctx) => ctx.desktop?.engine === "agy" && !!ctx.desktop.profile.parent && ctx.desktop.profile.role !== "main",
    text: (ctx) => {
    const { memory, waiting } = L(ctx);
    return () => `You are a sub bot of your project bot: your first message, starting with "${SUB_BOT_RELAY_PREFIX}", names a handoff.md file; read it and take over exactly where it stops. Keep the progress.md file named there current (what is done, what you are doing, what is next, anything waiting on the user) and set its first line to "Status: done" when your job is finished; your project bot reads it. In .bot/ only the handoff.md and progress.md files named in your first message are yours to write besides memory, artifacts and card-scripts/.`;
  },
  },
  {
    id: "worker.working-folder",
    section: "bot",
    text: (ctx) => {
    const { profile, workingFolder } = L(ctx);
    return workingFolder ? `Working folder: ${workingFolder}\n${worktreeWorkerLine(profile.folder)}` : `Working folder: ${profile.folder}`;
  },
  },
  {
    id: "worker.job",
    section: "bot",
    text: (ctx) => {
    const { profile } = L(ctx);
    return profile.job != null ? `Bot's job: ${profile.job}` : "";
  },
  },
  {
    id: "worker.instructions",
    section: "bot",
    text: (ctx) => {
    const { profile } = L(ctx);
    return profile.instructions ?? "(none)";
  },
  },
  {
    id: "worker.blank",
    section: "bot",
    text: () => "",
  },
];
