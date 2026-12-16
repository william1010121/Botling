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

/**
 * Up/Down through a chat's earlier messages (`Composer`'s input box), the way a terminal does. Slot -1 is the draft the
 * user had before browsing; 0 the newest message, and so on back. What is typed over a recalled message is kept for this
 * browse only (going on and coming back shows it), never written into the history. Back at the draft, the browse ends.
 */
export class ComposerHistory {
  private messages: readonly MessageView[] = [];
  private subagent = false;
  /** By chat: the text a line was sent as (trimmed) → what was typed. */
  private readonly typed = new Map<string, Map<string, string>>();
  private browse: { key: string; entries: string[]; index: number; slots: Map<number, string>; draftCursor: number } | null = null;

  /** The chat on screen, as the latest state has it. */
  sync(messages: readonly MessageView[], subagent: boolean): void {
    this.messages = messages;
    this.subagent = subagent;
  }

  /**
   * A message went out from the box: `typed` is what the user typed, `sentAs` the text that went (after prefixes and
   * chips). The browse ends; returns the draft the user had before it ("" when none), to put back once the box empties.
   */
  sent(key: string, typed: string, sentAs: string): string {
    const browse = this.browse?.key === key ? this.browse : null;
    this.browse = null;
    const draft = browse && browse.index >= 0 ? browse.slots.get(-1) ?? "" : "";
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

  /** Whether a browse is under way in chat `key`. */
  browsing(key: string): boolean {
    return this.browse?.key === key;
  }

  /**
   * One step: `older` (Up) or not (Down), from `current` (the box's text and caret now). Returns what the box shows next
   * and where the caret goes, or null when there is nowhere to go (Up at the oldest, Down when not browsing).
   */
  step(key: string, older: boolean, current: { text: string; cursor: number }): { text: string; cursor: number } | null {
    if (this.browse && this.browse.key !== key) this.browse = null;
    if (!this.browse) {
      if (!older) return null;
      const entries = typedHistory(this.messages, this.subagent, this.typed.get(key));
      if (!entries.length) return null;
      this.browse = { key, entries, index: -1, slots: new Map([[-1, current.text]]), draftCursor: current.cursor };
    }
    const browse = this.browse;
    const next = browse.index + (older ? 1 : -1);
    if (next >= browse.entries.length) return null;
    // What is in the box now stays with its slot (the draft, or an edited recall).
    browse.slots.set(browse.index, current.text);
    if (browse.index === -1) browse.draftCursor = current.cursor;
    browse.index = next;
    if (next === -1) {
      const draft = browse.slots.get(-1) ?? "";
      const cursor = Math.min(browse.draftCursor, draft.length);
      this.browse = null;
      return { text: draft, cursor };
    }
    const text = browse.slots.get(next) ?? browse.entries[next]!;
    return { text, cursor: text.length };
  }

  /**
   * Leaving the chat (another chat, a sent message): the browse ends. Returns the draft to keep instead of `current` when
   * the box still shows a recalled message as it was (nothing typed over it), so leaving never loses the draft.
   */
  leave(current: string): { text: string; cursor: number } | null {
    const browse = this.browse;
    this.browse = null;
    if (!browse || browse.index < 0 || current !== browse.entries[browse.index]) return null;
    const draft = browse.slots.get(-1) ?? "";
    return { text: draft, cursor: Math.min(browse.draftCursor, draft.length) };
  }

  /** The box changed under the browse (a quote, a sent message, a restored draft): it ends. */
  reset(): void {
    this.browse = null;
  }
}
