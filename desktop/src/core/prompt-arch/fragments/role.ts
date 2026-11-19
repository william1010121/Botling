// Who the model is: one fragment per kind of text (the schema's <role>; the legacy layout keeps today's words).
import type { Fragment } from "../types";
import { L } from "./locals";
import { NATIVE_SUB_BOT_AGENTS, ON_REQUEST_SUB_BOT_AGENTS, WORKERS_SUB_BOT_AGENTS, languageRule, worktreeSessionLine, worktreeWorkerLine } from "../words";

export const ROLE_FRAGMENTS: Fragment[] = [
  {
    id: "role.who",
    section: "role",
    text: (ctx) => {
      const { profile, parentName, tree, isMain } = L(ctx);
      const f = ctx.flags;
      if (isMain) return `You are "${profile.name}", the user's single point of contact.`;
      // A sub bot's line names who may start subagents: the Agent tool, the app's workers, or nobody unless asked (typed, not a text swap).
      if (f.sub) {
        const agents = f.onRequest ? ON_REQUEST_SUB_BOT_AGENTS : f.appWorkers ? WORKERS_SUB_BOT_AGENTS : NATIVE_SUB_BOT_AGENTS;
        return `You are "${profile.name}", a sub bot: a bot of its own that belongs to the project bot "${parentName ?? "your project bot"}" and works in the same folder (${profile.folder}). The user talks to you directly; ${agents}${tree ? ` ${worktreeSessionLine(tree, profile.folder)}` : ""}\nYour job: ${profile.job}`;
      }
      return profile.job != null
        ? `You are "${profile.name}", one of the user's bots, with a folder of your own (your working folder) rather than a project.${tree ? ` ${worktreeSessionLine(tree, profile.folder)}` : ""}\nYour job: ${profile.job}`
        : tree
          ? `You are the manager of the "${profile.name}" project; the project folder is ${profile.folder}. ${worktreeSessionLine(tree, profile.folder)}`
          : `You are the manager of the "${profile.name}" project; your working folder is this project.`;
    },
  },
  {
    id: "role.agy",
    section: "role",
    text: (ctx) => {
      const { profile, tree } = L(ctx);
      return `You are ${profile.name}, running through Antigravity in Botling. Working folder: ${tree ?? profile.folder}.${tree ? ` ${worktreeWorkerLine(profile.folder)}` : ""}`;
    },
  },
  {
    id: "role.worker",
    section: "role",
    text: (ctx) => {
      const { profile } = L(ctx);
      // Antigravity's workers are execution sessions of its own, not Codex's.
      return `You are an execution worker for "${profile.name}", running in an independent ${ctx.engine === "agy" ? "execution" : "Codex"} session managed by the app.`;
    },
  },
  {
    id: "worker.language",
    section: "role",
    text: (ctx) => {
      const { language } = L(ctx);
      return `${languageRule(language)} Return a concise evidence report to the coordinator, with enough detail to assess the work; the coordinator's three-sentence user-reply limit does not apply to this report.`;
    },
  },
];
