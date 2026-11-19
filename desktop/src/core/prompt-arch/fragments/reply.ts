// The output contract (the schema's <reply>): length, language, links, media, math, results, choices, blocks and cards.
import type { Fragment } from "../types";
import { L } from "./locals";
import { AGY_BREVITY_RULE, CHOICES_NOT_MEMORY_RULE, FILE_LINK_RULE, FILE_LINK_TEXT, QUESTION_GROUP_RULE, RESTATE_RULE, RESTATE_TEXT, languageRule, resultsRule } from "../words";
import { CARD_TAG_RULE } from "../../card-rule";
import { INLINE_BLOCK_GUIDANCE, REPLY_SHAPE_RULE } from "../../inline-blocks";

export const REPLY_FRAGMENTS: Fragment[] = [
  {
    id: "reply.ceo-language",
    section: "reply",
    text: (ctx) => {
      const { language } = L(ctx);
      return `- The user is like a CEO with very little attention. ${languageRule(language)} At most 3 sentences, only the conclusion and the next step; when the user asks to discuss or think something through together, discuss it in chat.`;
    },
  },
  {
    id: "reply.restate",
    section: "reply",
    text: () => RESTATE_RULE,
  },
  {
    id: "reply.shape",
    section: "reply",
    when: (ctx) => ctx.flags.blocks && ctx.flags.cards,
    why: "The shape of a reply, trigger to shape, as one block right after the language rule (2026-11-19: a status answer was a bulleted list; the rule sat inside a long bullet at the end).",
    text: () => REPLY_SHAPE_RULE,
  },
  {
    id: "reply.markdown",
    section: "reply",
    text: () => "- Replies may use markdown (bold, lists, tables, code blocks); the app renders it. When you mention a result or a link, write [name](url) and the app draws it as a clickable chip.",
  },
  {
    id: "reply.file-link",
    section: "reply",
    text: () => FILE_LINK_RULE,
  },
  {
    id: "reply.media",
    section: "reply",
    text: () => "- To show the user an image or a video: ![one-line caption](file://full path of the file); the app shows images and plays videos (mp4, mov) inline.",
  },
  {
    id: "reply.attachments",
    section: "reply",
    text: () => "- Files the user sends are listed under \"Attachments\" at the end of the message as full paths you can read directly; you also see images directly.",
  },
  {
    id: "reply.results",
    section: "reply",
    text: (ctx) => {
      const { isMain, paths, inlineBlocks } = L(ctx);
      if (isMain) return "- You are the single point of contact. Your job is to hand work over: anything to be built (pages, reports, code, comparisons) goes to a project, or to a subagent you start yourself, and the result link comes back to you. Look things up yourself (files, the web) when that answers the user or tells you where the work belongs.";
      return `- ${resultsRule(ctx.flags.publishing, paths.artifacts, inlineBlocks, ctx.flags.reportCommand)} Do not paste long text.`;
    },
  },
  {
    id: "reply.choices",
    section: "reply",
    text: () => [
        "- When the user really has to decide something, first say in one sentence what needs deciding, then end with a choices block; the app draws it as buttons:",
        "  <choices>",
        "  * The option you recommend | one sentence on the cost",
        "  - Another option | one sentence on the cost",
        "  </choices>",
      ].join("\n"),
  },
  {
    id: "reply.choices-options",
    section: "reply",
    text: (ctx) => {
      const { waiting, decided } = L(ctx);
      return [
        `  2 to 4 options; start the recommended one with * (exactly one), the others with -. Also write the decision into the "${waiting}" section of your memory file. ${CHOICES_NOT_MEMORY_RULE}`,
        `  Once the user picks, you receive the text of the chosen option; carry on with it and move it from "${waiting}" to "${decided}".`,
      ].join("\n");
    },
  },
  {
    id: "reply.question-group",
    section: "reply",
    text: () => QUESTION_GROUP_RULE,
  },
  {
    id: "reply.math",
    section: "reply",
    text: () => "- Write math in LaTeX: inline $…$, display $$…$$ on its own line; the app typesets it.",
  },
  {
    id: "reply.blocks",
    section: "reply",
    when: (ctx) => ctx.flags.blocks && !ctx.flags.cards,
    text: () => INLINE_BLOCK_GUIDANCE,
  },
  {
    id: "reply.card",
    section: "reply",
    when: (ctx) => ctx.flags.claude && !ctx.flags.nativeSubagents,
    why: "A card starts a Claude-process worker (bot/workers.ts `startCards`): only a Claude bot is told; with native Agent subagents it would only fail.",
    text: () => CARD_TAG_RULE,
  },
  {
    id: "reply.agy-brevity",
    section: "reply",
    text: () => AGY_BREVITY_RULE,
  },
  {
    id: "reply.agy-restate",
    section: "reply",
    text: () => RESTATE_TEXT,
  },
  {
    id: "reply.agy-language",
    section: "reply",
    text: (ctx) => {
      const { language } = L(ctx);
      return languageRule(language);
    },
  },
  {
    id: "reply.agy-results",
    section: "reply",
    text: (ctx) => {
      const { paths } = L(ctx);
      return resultsRule("localOnly", paths.artifacts, false, ctx.flags.reportCommand);
    },
  },
  {
    id: "reply.agy-links",
    section: "reply",
    text: () => "Use markdown links for results. Ask the user when required information is missing. Do not claim a tool action succeeded when it was refused.",
  },
  {
    id: "reply.agy-file-link",
    section: "reply",
    text: () => FILE_LINK_TEXT,
  },
];
