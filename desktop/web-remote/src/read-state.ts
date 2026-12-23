// Remote v1 (docs/remote-v1.md): which unread counts the page has seen the lines of. A bot's count comes with the bot
// list; the page asks for `chat.markRead` once the open chat's newest line is on screen, or was there when the chat was
// opened (app.ts `syncRead` says when),
// and shows the count as gone from then on, until a list asked after the host took it says otherwise. A bot's own
// object is never changed: it is kept by its `h` and reused by later lists.

/** One chat's state, by `<hostId>/<botId>`. */
interface Mark {
  /** The count the lists show and when the first of them to show it was asked. */
  unread?: { count: number; asked: number };
  /** When the newest read of the chat from the host was asked. */
  read?: number;
  /** The count of `unread.asked` a read was already asked for, to be sure its line is shown (asked once). */
  wanted?: number;
  /** A mark out (null) or taken by the host (when). */
  done?: number | null;
  /** The newest line when the host refused: not asked again until that changes, the chat is reopened or the page resumes. */
  refused?: string;
}

export class ReadMarks {
  private readonly marks = new Map<string, Mark>();

  /** The chat last opened: reads numbered after `after` are of this opening; `newest` is the first one's last line. */
  private opening: { key: string; after: number; newest?: string } | null = null;

  private of(key: string): Mark {
    let mark = this.marks.get(key);
    if (!mark) this.marks.set(key, mark = {});
    return mark;
  }

  /** A host's bot list, asked at `asked`, came in. */
  listed(hostId: string, bots: ReadonlyArray<{ id: string; unread: number }>, asked: number): void {
    for (const bot of bots) {
      const mark = this.of(`${hostId}/${bot.id}`);
      if (!bot.unread) delete mark.unread;
      else if (mark.unread?.count !== bot.unread) mark.unread = { count: bot.unread, asked };
    }
  }

  /** The chat was read from the host; `asked` is when it was asked. */
  chatRead(key: string, asked: number): void { this.of(key).read = asked; }

  /** The chat was opened, `after` being the number of the last read asked before. */
  opened(key: string, after: number): void { this.opening = { key, after }; }

  /** Read `seq` of the chat, whose last line is `newest`, is drawn from now on. */
  fresh(key: string, seq: number, newest: string | undefined): void {
    const opening = this.opening;
    if (opening?.key === key && seq > opening.after) opening.newest ??= newest;
  }

  /** `newest` was the chat's last line as the host had it when it was opened: seen wherever the chat is scrolled. */
  atOpening(key: string, newest: string): boolean { return this.opening?.key === key && this.opening.newest === newest; }

  /** The count a row shows, from a list asked at `listAsked`. */
  count(key: string, unread: number, listAsked: number | undefined): number {
    const done = this.marks.get(key)?.done;
    return done === null || (done !== undefined && (listAsked ?? 0) <= done) ? 0 : unread;
  }

  /**
   * The newest line `newest` of this chat is on screen. `send`: mark it read. `read`: the count came with a list newer
   * than the chat as read, so read the chat first. Null: nothing to do.
   */
  seen(key: string, newest: string, listAsked: number | undefined): "send" | "read" | null {
    const mark = this.marks.get(key);
    if (!mark?.unread || mark.done === null || mark.refused === newest || !this.count(key, mark.unread.count, listAsked)) return null;
    if (mark.read === undefined || mark.read < mark.unread.asked) {
      if (mark.wanted === mark.unread.asked) return null;
      mark.wanted = mark.unread.asked;
      return "read";
    }
    return "send";
  }

  sending(key: string): void { this.of(key).done = null; }

  /** The host's answer: taken (at `now`), or refused while `newest` was the last line. */
  answered(key: string, ok: boolean, newest: string, now: number): void {
    const mark = this.of(key);
    if (ok) {
      mark.done = now;
      // The same count in a later list is newly unread.
      delete mark.unread;
    } else {
      delete mark.done;
      mark.refused = newest;
    }
  }

  /** A chat opened again, or the page back in front: a refused mark may be asked again. */
  retry(key?: string): void {
    for (const [id, mark] of this.marks) if (key === undefined || id === key) { delete mark.refused; delete mark.wanted; }
  }
}
