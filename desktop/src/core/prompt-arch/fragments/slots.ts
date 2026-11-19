// The places the desktop layer (plugins' prompt sections) may put words (design.md §3.2): after the <show> line, after the results rule, at the end.
// A slot is where the section goes when the layout has the place; where a prompt has no such place (Antigravity's short prompt has no <show> line, a
// main bot's results rule is not the one the sections follow) the words go at the end, as the patch chain did.
import { join } from "node:path";
import { REPORT_RULE_BY_CARD, REPORT_RULE_BY_SIZE, inlineReportRule } from "../../inline-blocks";
import type { Fragment, PromptContext } from "../types";
import { CARD_SCRIPTS_LINE, REPORT_SECTION_ID, fillSection } from "../words";
import { toldSections } from "./locals";

/** The lines after the <show> line: the bot's own card-scripts line (not the main bot's) and the sections that say "after show". */
function showLines(ctx: PromptContext): string[] {
  const d = ctx.desktop;
  if (!d) return [];
  return [...(d.profile.role === "main" ? [] : [CARD_SCRIPTS_LINE]), ...toldSections(ctx).filter((section) => section.after === "show").map((section) => section.text)];
}
const endLines = (ctx: PromptContext): string[] => toldSections(ctx).filter((section) => section.after === "end").map((section) => section.text);
/** The prompt has the <show> line (Antigravity's short prompt has none). */
const hasShowLine = (ctx: PromptContext): boolean => !ctx.flags.agy;
/**
 * The prompt has the results rule line the sections follow: for the desktop's main bot that is the main bot's own first line, for every other
 * bot the results rule (Antigravity's too); a text of the other kind has neither.
 */
const hasResultsLine = (ctx: PromptContext): boolean => (ctx.desktop?.profile.role === "main" ? ctx.flags.main && !ctx.flags.agy : ctx.flags.agy || !ctx.flags.main);

function artifactsFolder(ctx: PromptContext): string {
  const p = ctx.desktop!.profile;
  return p.folder ? join(p.folder, p.role === "main" ? "artifacts" : ".bot/artifacts") : "<your artifacts folder>";
}
/** The sections that follow the results rule, in order; a bot with the inline guidance is told the page rule worded for inline blocks (a worker only builds pages, so it keeps the whole rule). */
function resultsLines(ctx: PromptContext, worker: boolean): string[] {
  const d = ctx.desktop;
  if (!d) return [];
  const artifacts = artifactsFolder(ctx);
  return toldSections(ctx).filter((section) => section.after === "results").map((section) => {
    const line = fillSection(section.text, section.tool, artifacts);
    if (worker || !(d.inlineBlocks && d.engine !== "agy" && section.id === REPORT_SECTION_ID)) return line;
    const chat = fillSection(inlineReportRule(section.text), section.tool, artifacts);
    // A head that writes only `<card>` is told the page rule's by-size sentence in terms of the card.
    return ctx.flags.cards ? chat.replace(REPORT_RULE_BY_SIZE, () => REPORT_RULE_BY_CARD) : chat;
  });
}

export const SLOT_FRAGMENTS: Fragment[] = [
  { id: "slot.show", section: "actions", when: (ctx) => hasShowLine(ctx) && showLines(ctx).length > 0, text: (ctx) => showLines(ctx).join("\n") },
  { id: "slot.results", section: "reply", when: (ctx) => hasResultsLine(ctx) && resultsLines(ctx, false).length > 0, text: (ctx) => resultsLines(ctx, false).join("\n") },
  { id: "slot.worker-results", section: "reply", when: (ctx) => resultsLines(ctx, true).length > 0, text: (ctx) => resultsLines(ctx, true).join("\n") },
  // The places a prompt lacks: the words go at the end (the sections that follow the results rule one by one, each ahead of the last).
  { id: "tail.show", section: "actions", when: (ctx) => !hasShowLine(ctx) && showLines(ctx).length > 0, text: (ctx) => showLines(ctx).join("\n") },
  { id: "tail.end", section: "bot", when: (ctx) => endLines(ctx).length > 0, text: (ctx) => endLines(ctx).join("\n") },
  { id: "tail.results", section: "reply", when: (ctx) => !hasResultsLine(ctx) && resultsLines(ctx, false).length > 0, text: (ctx) => resultsLines(ctx, false).reverse().join("\n") },
];
