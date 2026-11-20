// Which bots get the v2 prompt layout (prompt architecture M4–M5, design.md §6): a trial first, like the inline block guidance (inline-blocks.ts).
// settings.json `promptLayout`:
//   absent / anything else   the legacy layout (today's text) for every bot
//   {"v2": ["/path", …]}     the bots whose folder is one of these paths get v2 (when they are a kind v2 writes: a Claude head with app workers and inline/card
//                            guidance — project heads, bots of their own, sub bots, the main bot `<data>/main`, and Maintainer `<data>/plugins`; every other bot keeps legacy)
//   {"v2": "all"}            every such bot (the one value to change when the trial is opened to all)
import { realFolder } from "./inline-blocks";

export type PromptLayout = "legacy" | "v2";

/** The layout the bot in `folder` asks for (a malformed value is the legacy layout). Eligibility for the kind of bot is the builder's (prompt-arch/context.ts `v2`). */
export function promptLayoutFor(raw: Record<string, unknown> | undefined, folder: string | null | undefined): PromptLayout {
  const value = raw?.promptLayout;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "legacy";
  const v2 = (value as Record<string, unknown>).v2;
  if (v2 === "all") return "v2";
  if (!folder || !Array.isArray(v2)) return "legacy";
  const here = realFolder(folder);
  return v2.some((entry) => typeof entry === "string" && entry.trim() !== "" && realFolder(entry.trim()) === here) ? "v2" : "legacy";
}
