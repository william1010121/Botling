// Remote v1 (docs/remote-v1.md): the two things that keep a phone on a poor line small. Running text: botlingd's `live`
// frames carry only the turn's segment since its last step, so the whole reply line is put together here (one chat read
// per segment, to learn what came before it). Unchanged data: every line, bot and waiting item has a content hash, and
// one the page says it holds goes as that hash alone; nothing is kept per device, so a restarted agent or a page back
// after hours needs no cursor to be remembered.
import { createHash } from "node:crypto";
import type { DaemonPort } from "./gateway";

export const contentHash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 12);

/** Each item with its hash `h`; one whose hash is in `have` as `{ h, same: true }`. */
export function known<T extends object>(items: T[], have: readonly string[]): Array<(T & { h: string }) | { h: string; same: true }> {
  const held = new Set(have);
  return items.map((item) => { const h = contentHash(item); return held.has(h) ? { h, same: true as const } : { ...item, h }; });
}

/** A later segment shorter than this is not looked for in the line yet (it could be found in the wrong place). */
const MIN_ANCHOR = 12;

interface Segment { turnId: string; seg: number; messageId: string; prefix: string }

export class LiveLines {
  private readonly segments = new Map<string, Segment>();
  private readonly reading = new Map<string, Promise<void>>();

  constructor(private readonly daemon: Pick<DaemonPort, "liveText" | "chat">) {}

  /** The running reply line's id and whole text so far (null: no running text, or what came before it is not known). */
  async line(botId: string): Promise<{ messageId: string; text: string } | null> {
    let live = this.daemon.liveText?.(botId) ?? null;
    if (!live) return null;
    if (!this.matches(botId, live)) {
      let read = this.reading.get(botId);
      if (!read) {
        read = this.learn(botId, live).finally(() => this.reading.delete(botId));
        this.reading.set(botId, read);
      }
      await read;
      live = this.daemon.liveText?.(botId) ?? null;
      if (!live || !this.matches(botId, live)) return null;
    }
    const segment = this.segments.get(botId)!;
    return { messageId: segment.messageId, text: segment.prefix + live.text };
  }

  private matches(botId: string, live: { turnId: string; seg: number }): boolean {
    const segment = this.segments.get(botId);
    return !!segment && segment.turnId === live.turnId && segment.seg === live.seg;
  }

  /** What the reply line holds before this segment: the line as read now, up to where the segment's text starts. */
  private async learn(botId: string, live: { turnId: string; seg: number; text: string }): Promise<void> {
    if (live.seg > 0 && live.text.length < MIN_ANCHOR) return;
    const chat = await this.daemon.chat(botId);
    if (chat.running?.turnId !== live.turnId) return;
    const messageId = chat.running.messageId;
    // `live` was taken before the read, so the line holds at least that much of the segment.
    const at = live.seg === 0 ? 0 : chat.messages.find((message) => message.id === messageId)?.text.lastIndexOf(live.text) ?? -1;
    if (at < 0) return;
    const prefix = live.seg === 0 ? "" : chat.messages.find((message) => message.id === messageId)!.text.slice(0, at);
    this.segments.set(botId, { turnId: live.turnId, seg: live.seg, messageId, prefix });
  }
}
