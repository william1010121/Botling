import type { MessageView } from "./types";

/** The most earlier messages Up can bring back in one chat. */
export const HISTORY_LIMIT = 100;

/** The most "sent as → typed" pairs kept per chat (this page's life only). */
const TYPED_LIMIT = 200;

/**
 * What the user typed and sent in a chat, newest first, for Up/Down in the input box: the chat's own user lines (so it
 * survives a restart; as far back as the page holds them: the newest page, plus older pages once scrolled up to), never a
 * plugin's line (`via`) or, in a subagent's view, a line its bot sent (`speaker`); attachments-only lines have no text.
 * A line sent from this page shows as it was typed (`typedAs`: before the "@codex " answer prefix came off, before a
 * standing chip's prefix or a chip's text went on). Consecutive repeats count once; at most `HISTORY_LIMIT`.
 */
export function typedHistory(messages: readonly MessageView[], subagent: boolean, typedAs?: ReadonlyMap<string, string>): string[] {
  const entries: string[] = [];
  for (let at = messages.length - 1; at >= 0 && entries.length < HISTORY_LIMIT; at--) {
    const message = messages[at]!;
    if (message.role !== "user" || message.via || (subagent && message.speaker)) continue;
    const said = typeof message.text === "string" ? message.text.trim() : "";
    if (!said) continue;
    const text = typedAs?.get(said) ?? said;
    if (entries[entries.length - 1] !== text) entries.push(text);
  }
  return entries;
}

/** One browse in one chat: slot -1 is the draft from before it, 0 the newest message, and so on back. */
interface Browse {
  entries: string[];
  index: number;
  /** What the box held at each slot visited (the draft, or a recall typed over). */
  slots: Map<number, string>;
  draftCursor: number;
  /** Left on an edited recall (the text kept as the chat's draft): coming back to the chat goes on with the browse. */
  parked?: boolean;
}

/**
 * Up/Down through a chat's earlier messages (`Composer`'s input box), the way a terminal does. Slot -1 is the draft the
 * user had before browsing; 0 the newest message, and so on back. What is typed over a recalled message is kept for this
 * browse only (going on and coming back shows it), never written into the history. Back at the draft, the browse ends.
 * Each chat has its own browse, so the draft from before Up is never dropped while the box shows something else: leaving
 * the chat on an edited recall parks the browse (Down still reaches the draft once back), and a send ends it only once
 * the message was accepted (`end`).
 */
export class ComposerHistory {
  private messages: readonly MessageView[] = [];
  private subagent = false;
  /** By chat: the text a line was sent as (trimmed) → what was typed. */
  private readonly typed = new Map<string, Map<string, string>>();
  private readonly browses = new Map<string, Browse>();

  /** The chat on screen, as the latest state has it. */
  sync(messages: readonly MessageView[], subagent: boolean): void {
    this.messages = messages;
    this.subagent = subagent;
  }

  /**
   * A message is going out from the box of chat `key`: `typed` is what the user typed, `sentAs` the text that goes (after
   * prefixes and chips). Returns the draft the user had before Up ("" when none), to put in the box once the message is
   * accepted; the browse goes on until then (`end`), so a failed send still reaches the draft with Down.
   */
  sent(key: string, typed: string, sentAs: string): string {
    const browse = this.browses.get(key);
    const draft = browse ? browse.slots.get(-1) ?? "" : "";
    const said = sentAs.trim();
    const words = typed.trim();
    if (!said || !words) return draft;
    const pairs = this.typed.get(key) ?? new Map<string, string>();
    pairs.delete(said);
    if (said !== words) pairs.set(said, words);
    if (pairs.size > TYPED_LIMIT) pairs.delete(pairs.keys().next().value!);
    if (pairs.size) this.typed.set(key, pairs);
    else this.typed.delete(key);
    return draft;
  }

  /**
   * One step: `older` (Up) or not (Down), from `current` (the box's text and caret now). Returns what the box shows next
   * and where the caret goes, or null when there is nowhere to go (Up at the oldest, Down when not browsing).
   */
  step(key: string, older: boolean, current: { text: string; cursor: number }): { text: string; cursor: number } | null {
    let browse = this.browses.get(key);
    if (!browse) {
      if (!older) return null;
      const entries = typedHistory(this.messages, this.subagent, this.typed.get(key));
      if (!entries.length) return null;
      browse = { entries, index: -1, slots: new Map([[-1, current.text]]), draftCursor: current.cursor };
      this.browses.set(key, browse);
    }
    delete browse.parked;
    const next = browse.index + (older ? 1 : -1);
    if (next >= browse.entries.length) return null;
    // What is in the box now stays with its slot (the draft, or an edited recall).
    browse.slots.set(browse.index, current.text);
    if (browse.index === -1) browse.draftCursor = current.cursor;
    browse.index = next;
    if (next === -1) {
      const draft = browse.slots.get(-1) ?? "";
      const cursor = Math.min(browse.draftCursor, draft.length);
      this.browses.delete(key);
      return { text: draft, cursor };
    }
    const text = browse.slots.get(next) ?? browse.entries[next]!;
    return { text, cursor: text.length };
  }

  /**
   * Leaving chat `key` with `current` in its box. Untouched recall: the browse ends, and the draft from before Up is
   * returned to keep instead of `current`. Edited recall: `current` is kept as the draft and the browse is parked, so the
   * earlier draft is still one Down away when the user comes back (`resume`).
   */
  leave(key: string, current: string): { text: string; cursor: number } | null {
    const browse = this.browses.get(key);
    if (!browse) return null;
    if (current !== browse.entries[browse.index]) {
      browse.slots.set(browse.index, current);
      browse.parked = true;
      return null;
    }
    this.browses.delete(key);
    const draft = browse.slots.get(-1) ?? "";
    return { text: draft, cursor: Math.min(browse.draftCursor, draft.length) };
  }

  /** While chat `key`'s box shows an earlier message as it was (`current`): the draft from before Up, else null. */
  behind(key: string, current: string): { text: string; cursor: number } | null {
    const browse = this.browses.get(key);
    if (!browse || current !== browse.entries[browse.index]) return null;
    const draft = browse.slots.get(-1) ?? "";
    return { text: draft, cursor: Math.min(browse.draftCursor, draft.length) };
  }

  /**
   * Chat `key`'s kept draft `text` was put in the box. A parked browse goes on with `text` in the slot it left (changed
   * meanwhile, e.g. a quote into that chat, it is still what the box shows), so the draft from before Up stays one Down
   * away; a browse that was not parked ends, since the box was replaced under it.
   */
  resume(key: string, text: string): void {
    const browse = this.browses.get(key);
    if (!browse) return;
    if (!browse.parked) { this.browses.delete(key); return; }
    delete browse.parked;
    browse.slots.set(browse.index, text);
  }

  /** Chat `key`'s browse is over (its message was accepted, or its box was replaced). */
  end(key: string): void {
    this.browses.delete(key);
  }
}
