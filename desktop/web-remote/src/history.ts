// Remote v1 page (docs/remote-v1.md): the lines of the open chat further back than a read gives (`chat.older`), and which
// of them are drawn. A read gives the chat's newest lines, from `from` to its end without a gap; what is loaded here ends
// just before it, so the two together are one run. Lines the newest reads move past are kept here while the chat is read
// further back. Held in memory only, for the one chat shown; only `DRAWN` of them are in the page at once.
import type { RemoteChat, RemoteLine } from "./app";

/** Lines in the page at once, at most (the rest are held, not drawn). */
export const DRAWN = 300;
/** Lines brought back into the page in one step, and asked of the host in one. */
export const STEP = 60;
export const PAGE = 40;
/** Asked in one while reading back to a line found (the most a read takes). */
export const SEEK_PAGE = 80;
/** Older lines kept once the chat is at its end again (further ones are read again when scrolled to). */
export const KEPT_AT_END = 200;
/** Older lines held for one chat, at most: past this the start is on the computer. */
export const MOST = 20_000;
/** Pages read to close a gap the newest reads left, at most. */
const BRIDGE_PAGES = 10;

export type ReadOlder = (before: string) => Promise<{ lines: RemoteLine[]; more: boolean } | null>;

/** The newest read's run without a gap (its `from` to its end); empty when it says no `from`. */
function run(chat: RemoteChat | undefined): RemoteLine[] {
  const at = chat?.from === undefined ? -1 : chat.lines.findIndex((line) => line.id === chat.from);
  return at < 0 ? [] : chat!.lines.slice(at);
}

/**
 * The `before` of one card's reads: the last one that named a line. A busy chart is asked again, and by then the chat may
 * have been left, when the lines read further back are no longer there to name it.
 */
export function lastBefore(now: () => { before?: string }): () => { before?: string } {
  let kept: { before?: string } = {};
  return () => {
    const next = now();
    if (next.before) kept = next;
    return kept;
  };
}

export class Past {
  lines: RemoteLine[] = [];
  /** Nothing is older than what is held (or, holding nothing, than the newest read). */
  private atStart = false;
  loading = false;
  failed = false;
  /** The last line in the page while its newer end is not; null: drawn up to the newest. */
  end: string | null = null;

  /** `key`: the chat (host/bot). */
  constructor(readonly key: string) {}

  /** Older lines wait on the host. */
  more(chat: RemoteChat): boolean { return !this.atStart && (this.lines.length > 0 || chat.more); }

  get full(): boolean { return this.lines.length >= MOST; }

  /** The line the next page goes back from; undefined: this read cannot say. */
  cursor(chat: RemoteChat): string | undefined { return this.lines[0]?.id ?? chat.from; }

  /** All the chat's lines in order: the older ones, then the newest read's (and the open approvals it pulled along). */
  all(chat: RemoteChat): RemoteLine[] {
    if (!this.lines.length) return chat.lines;
    const fresh = new Map(chat.lines.map((line) => [line.id, line]));
    const older = this.lines.map((line) => fresh.get(line.id) ?? line);
    for (const line of older) fresh.delete(line.id);
    // What is left of the read: the run goes after the older lines; an approval from further back than them, before.
    const newest = new Set(run(chat).map((line) => line.id));
    const rest = [...fresh.values()];
    return [...rest.filter((line) => !newest.has(line.id)), ...older, ...rest.filter((line) => newest.has(line.id))];
  }

  /** The lines of `all` in the page, and where they start and end in it. */
  window(all: RemoteLine[]): { start: number; end: number } {
    const at = this.end === null ? -1 : all.findIndex((line) => line.id === this.end);
    const end = at < 0 ? all.length : Math.max(at + 1, Math.min(DRAWN, all.length));
    if (end === all.length) this.end = null;
    return { start: Math.max(0, end - DRAWN), end };
  }

  /** The window goes toward the start (-1) or the newest (+1) by one step; false: it is already there. */
  shift(all: RemoteLine[], way: -1 | 1): boolean {
    const { start, end } = this.window(all);
    if (way < 0 ? start === 0 : end === all.length) return false;
    const next = way < 0 ? Math.max(DRAWN, end - STEP) : Math.min(all.length, end + STEP);
    this.end = next >= all.length ? null : all[next - 1]!.id;
    return true;
  }

  /** A page read before `cursor` goes in front; false: the chat moved on meanwhile and it no longer fits. */
  add(chat: RemoteChat, cursor: string, page: { lines: RemoteLine[]; more: boolean }): boolean {
    if (this.cursor(chat) !== cursor) return false;
    // Nothing held yet: the run itself is held with it, so that the next reads can be told apart from the page.
    const held = this.lines.length ? this.lines : [];
    const ids = new Set([...held, ...run(chat)].map((line) => line.id));
    this.lines = [...page.lines.filter((line) => !ids.has(line.id)), ...held];
    this.atStart = !page.more;
    return true;
  }

  /**
   * A new newest read replaces `prev`: the lines it moved past are kept (`keep`: the chat is read further back, or some
   * are held already). False: it starts further on than everything held, with lines between that were never read.
   */
  slide(prev: RemoteChat | undefined, next: RemoteChat, keep: boolean): boolean {
    if (!this.lines.length && !keep) return true;
    const all = [...this.lines, ...run(prev)];
    if (!all.length) return true;
    const newest = new Set(run(next).map((line) => line.id));
    if (!newest.size) { this.reset(); return true; }
    const at = all.findIndex((line) => newest.has(line.id));
    if (at < 0) return false;
    this.hold(all.slice(0, at), prev);
    return true;
  }

  /** Reads back from the new read until it meets what is held; false: not met (what is held goes). */
  async bridge(prev: RemoteChat | undefined, next: RemoteChat, read: ReadOlder): Promise<boolean> {
    const held = this.lines.length;
    const all = [...this.lines, ...run(prev)];
    const place = new Map(all.map((line, at) => [line.id, at]));
    let between: RemoteLine[] = [];
    let cursor = next.from;
    for (let page = 0; cursor !== undefined && page < BRIDGE_PAGES; page++) {
      const older = await read(cursor);
      if (!older?.lines.length) break;
      let at = older.lines.length - 1;
      while (at >= 0 && !place.has(older.lines[at]!.id)) at--;
      if (at >= 0) {
        // A page that came in front while this read back stays in front.
        const added = this.lines.slice(0, Math.max(0, this.lines.length - held));
        this.hold([...added, ...all.slice(0, place.get(older.lines[at]!.id)! + 1), ...older.lines.slice(at + 1), ...between], prev);
        return true;
      }
      between = [...older.lines, ...between];
      cursor = older.more ? older.lines[0]!.id : undefined;
    }
    this.reset();
    return false;
  }

  private hold(lines: RemoteLine[], prev: RemoteChat | undefined): void {
    if (!lines.length) {
      // The newest read covers it all again.
      if (this.lines.length) this.atStart = false;
    } else if (!this.lines.length) this.atStart = prev?.more === false;
    // What the reads moved past is for reading: a question still waiting is made answerable again from the host's list.
    this.lines = lines.map((line) => line.answerable ? { ...line, answerable: false, elsewhere: true as const } : line);
  }

  /** Back at the chat's end with much held: the oldest go. */
  trim(): void {
    if (this.lines.length <= KEPT_AT_END) return;
    this.lines = this.lines.slice(-KEPT_AT_END);
    this.atStart = false;
  }

  reset(): void {
    this.lines = [];
    this.atStart = false;
    this.end = null;
  }
}
