// The title bar's logic (compact chrome, part A). Over the chat sits a thin strip (the bot, its status, what needs you) that is always
// there; the full title bar (engines, sub bots, tabs, workers, the Terminal / Browser / Routines icons) fades in over the chat while the
// pointer is at the top edge, and stays while one of its popovers is open. The setting `titleBar: "always"` keeps the full bar in the flow.
import type { BotView } from "../contract";
import { sectionedWorkers, workerRowsOf } from "./worker-panel";
import type { IconName } from "./icons";

export type TitleBarMode = "auto" | "always";
/** The setting's value as the page reads it: anything but "always" is the default, auto-hide. */
export const titleBarMode = (value: unknown): TitleBarMode => (value === "always" ? "always" : "auto");

/** How long the bar waits after the pointer left before it folds, so a short slip off its edge does not close it. */
export const HIDE_DELAY_MS = 280;

/** Whether the full bar is shown: always in "always"; else while the pointer or focus is in it, or one of its popovers is open (`held`). */
export function fullBarShown(input: { mode: TitleBarMode; hover: boolean; held: boolean; focusWithin?: boolean }): boolean {
  return input.mode === "always" || input.hover || input.held || input.focusWithin === true;
}

/**
 * True when something inside `root` is an open popover's trigger (`aria-expanded="true"`): the bar stays open for it. A bottom panel's toggle
 * (the Terminal) also says aria-expanded, but its panel is docked under the chat, not a popover of the bar: it does not hold the bar.
 */
export function popoverHeld(root: Pick<ParentNode, "querySelector"> | null): boolean {
  return !!root?.querySelector('[aria-expanded="true"]:not(.bottom-toggle)');
}

export interface HoverGate { enter(): void; leave(): void; cancel(): void }
interface Timers { set: (run: () => void, ms: number) => unknown; clear: (handle: unknown) => void }
/** The pointer's enter and leave as one open/closed flag: entering opens at once, leaving closes after `delay` unless it came back. */
export function createHoverGate(onChange: (open: boolean) => void, delay = HIDE_DELAY_MS, timers: Timers = { set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) }): HoverGate {
  let open = false;
  let pending: unknown = null;
  const stop = () => { if (pending !== null) { timers.clear(pending); pending = null; } };
  const set = (next: boolean) => { if (open !== next) { open = next; onChange(next); } };
  return {
    enter() { stop(); set(true); },
    leave() { stop(); pending = timers.set(() => { pending = null; set(false); }, delay); },
    cancel() { stop(); },
  };
}

export type ChipKind = "waiting" | "running" | "failed";
export interface AttentionChip { kind: ChipKind; count: number }

/**
 * The chips that stay visible on the thin strip whatever else is hidden: it waits on you (an approval, or the bot's open questions), workers
 * are running, and workers failed that you have not opened yet. `waitingItems`: the open questions of this bot (`WaitingView.items`).
 */
export function attentionChips(bot: BotView, waitingItems: number, now: number, seenFailed: ReadonlySet<string>): AttentionChip[] {
  const chips: AttentionChip[] = [];
  const asks = bot.approvals + waitingItems;
  if (asks > 0) chips.push({ kind: "waiting", count: asks });
  const { running, today } = sectionedWorkers(workerRowsOf(bot), now);
  if (running.length > 0) chips.push({ kind: "running", count: running.length });
  const failed = today.filter((row) => row.status === "failed" && !seenFailed.has(row.id)).length;
  if (failed > 0) chips.push({ kind: "failed", count: failed });
  return chips;
}

export const ENGINE_NAMES = { claude: "Claude", codex: "Codex", agy: "Antigravity" } as const;
/** The engines a bot's heads use, in the order of `heads` (Claude first): the dots of the title bar. */
export function engineDots(heads: readonly BotView["heads"][number][]): { engine: keyof typeof ENGINE_NAMES; name: string }[] {
  return [...new Set(heads)].map((engine) => ({ engine, name: ENGINE_NAMES[engine] }));
}

/** The icon for a plugin's title bar button (the Terminal, Routines); null: no icon is known, so it keeps its title as text. */
export function headerIcon(plugin: string, id: string): IconName | null {
  if (plugin === "botling.terminal") return "terminal";
  if (plugin === "botling.routines") return "clock";
  return id === "terminal" ? "terminal" : id === "routines" ? "clock" : null;
}
