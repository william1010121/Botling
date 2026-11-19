// Where the slots of the schema go in the legacy layout (design.md §3.2): `reply.output` after the results rule, `actions.tags` after the <show> line, `state.extra`
// after the memory and Note rules. Where a prompt has no such place (Antigravity's short prompt has no <show> line, a main bot's results rule is not the one the
// lines follow) the lines go at the end of the prompt. The lines themselves come from slot-lines.ts; this file only says where each slot's lines sit.
import type { Fragment, PromptContext } from "../types";
import { slotLines } from "../slot-lines";
import { CARD_SCRIPTS_LINE } from "../words";

/** The lines after the <show> line: the bot's own card-scripts line (not the main bot's) and the lines of `actions.tags`. */
function showLines(ctx: PromptContext): string[] {
  const d = ctx.desktop;
  if (!d) return [];
  return [...(d.profile.role === "main" ? [] : [CARD_SCRIPTS_LINE]), ...slotLines(ctx, "actions.tags")];
}
/** The prompt has the <show> line (Antigravity's short prompt has none). */
const hasShowLine = (ctx: PromptContext): boolean => !ctx.flags.agy;
/**
 * The prompt has the results rule line the lines follow: for the desktop's main bot that is the main bot's own first line, for every other
 * bot the results rule (Antigravity's too); a text of the other kind has neither.
 */
const hasResultsLine = (ctx: PromptContext): boolean => (ctx.desktop?.profile.role === "main" ? ctx.flags.main && !ctx.flags.agy : ctx.flags.agy || !ctx.flags.main);

export const SLOT_FRAGMENTS: Fragment[] = [
  { id: "slot.show", section: "actions", when: (ctx) => hasShowLine(ctx) && showLines(ctx).length > 0, text: (ctx) => showLines(ctx).join("\n") },
  { id: "slot.results", section: "reply", when: (ctx) => hasResultsLine(ctx) && slotLines(ctx, "reply.output").length > 0, text: (ctx) => slotLines(ctx, "reply.output").join("\n") },
  { id: "slot.worker-results", section: "reply", when: (ctx) => slotLines(ctx, "reply.output", true).length > 0, text: (ctx) => slotLines(ctx, "reply.output", true).join("\n") },
  { id: "slot.state", section: "state", when: (ctx) => slotLines(ctx, "state.extra").length > 0, text: (ctx) => slotLines(ctx, "state.extra").join("\n") },
  // The places a prompt lacks: the lines go at the end.
  { id: "tail.show", section: "actions", when: (ctx) => !hasShowLine(ctx) && showLines(ctx).length > 0, text: (ctx) => showLines(ctx).join("\n") },
  { id: "tail.results", section: "reply", when: (ctx) => !hasResultsLine(ctx) && slotLines(ctx, "reply.output").length > 0, text: (ctx) => slotLines(ctx, "reply.output").join("\n") },
];
