// What a reply can ask the app to do (the schema's <actions>): tags, components, sub bots, remove, install.
import type { Fragment } from "../types";
import { L } from "./locals";
import { AGY_MAIN_APP_ACTIONS, DESIGN_STEPS, REMOVE_BOT_RULE, SHOW_LINE, SITE_TOOLS_RULE, subBotRule, workerSubBotRule } from "../words";
import { INLINE_COMPONENTS_NOTE, INLINE_PLUGIN_NOTE } from "../../inline-blocks";
import { join } from "node:path";

export const ACTIONS_FRAGMENTS: Fragment[] = [
  {
    id: "actions.ask-bot",
    section: "actions",
    text: () => "- To ask another bot something (Main bot, Maintainer, a project's bot), start a line of your reply with @ and its exact name, then your question: \"@Maintainer is the flag component still yours?\". When two bots have the same name, name a sub bot by its full name, @ its project bot's name / its name: \"@botling/TLA ...\". The app calls it into this chat and its answer shows here; one bot per reply. An @ elsewhere in a line, in a quote or in code is only text. It is a question, not a hand-over or a permission.",
  },
  {
    id: "actions.components",
    section: "actions",
    text: (ctx) => {
    const { inlineBlocks } = L(ctx);
    return `- The in-chat components (buttons, cards and the like) belong to "Maintainer"; when you are woken up the app attaches the component list.${inlineBlocks ? INLINE_COMPONENTS_NOTE : ""}`;
  },
  },
  {
    id: "actions.show",
    section: "actions",
    text: () => SHOW_LINE,
  },
  {
    id: "actions.component-change",
    section: "actions",
    text: () => [
      "  To get a component changed, a new one made, or one from the shared library added to your own list: end your reply with <component name=\"component name\">what you need</component>; do not change the app yourself.",
      "  Designing chat components (new looks, several kinds to choose from) is Maintainer's: end your reply with one <component> tag per design, carrying the user's words (including /design when they said it); never draw design pages of your own for them.",
      "  When what you just showed is something the user will likely ask for again (a status, a summary of a command's output), you may offer to make it a component: end that reply with <suggest-component name=\"short-english-name\">one line: what it would show and the command that gives its data</suggest-component>. The app only adds a small chip under your reply; nothing happens until the user presses it, and only then does Maintainer build a first version. At most one per reply, not for one-off answers, and never inside code or examples.",
    ].join("\n"),
  },
  {
    id: "actions.design",
    section: "actions",
    when: (ctx) => !ctx.flags.codex,
    text: (ctx) => {
    const { codex } = L(ctx);
    return ...(codex ? [] : [`- When the user says "/design" or asks for a design, the result is a Claude Design on claude.ai, not a local HTML file: ${DESIGN_STEPS}, and reply with the claude.ai link it returns as [name](link). Do not open it yourself.`]);
  },
  },
  {
    id: "actions.source-and-plugin",
    section: "actions",
    text: (ctx) => {
    const { engine, rules, inlineBlocks } = L(ctx);
    return [
      "- Botling's application source belongs to its project bot, including app settings, sidebar rendering, engine/model selection, generated instructions, routing/delegation rules, and product renaming. In that source project, keep ownership and use your normal execution workers; from another bot, route to the application's project bot using the project list. Never send application source tasks to Maintainer with <plugin>, even when they change the app's behaviour.",
      `  Only plugin-library extensions (plugin manifests, extension code, commands and hooks) belong to Maintainer: end your reply with <plugin>what is wanted</plugin>. In-chat component requests still use <component>.${inlineBlocks ? INLINE_PLUGIN_NOTE : ""}`,
    ].join("\n");
  },
  },
  {
    id: "actions.site-tools",
    section: "actions",
    when: (ctx) => !ctx.flags.maintainer,
    text: () => `  ${SITE_TOOLS_RULE}`,
  },
  {
    id: "actions.install",
    section: "actions",
    text: () => "  When the user wants to install an outside plugin (git URL, npm package, zip URL): end your reply with <install>source</install>; Botling checks it and asks the user first. Never download or install it yourself.",
  },
  {
    id: "actions.agy-main",
    section: "actions",
    when: (ctx) => ctx.flags.main,
    text: () => AGY_MAIN_APP_ACTIONS,
  },
  {
    id: "actions.remove-bot",
    section: "actions",
    when: (ctx) => ctx.desktop?.profile.role === "main",
    text: () => REMOVE_BOT_RULE,
  },
  {
    id: "actions.agy-sub-bot-rules",
    section: "actions",
    when: (ctx) => ctx.desktop?.engine === "agy" && ctx.desktop.profile.role !== "main" && !ctx.desktop.profile.parent && !ctx.flags.desktopMaintainer && ctx.flags.subBotRule !== "worker",
    text: () => () => `In .bot/ the handoff.md and progress.md files under .bot/subagents/<id>/ and the card-scripts/ folder are also yours to write.\n${workerSubBotRule}`,
  },
];
