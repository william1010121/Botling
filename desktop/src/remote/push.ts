// The agent's side of pushed changes (docs/remote-v1.md): a device that reads a list or a chat with `follow` is sent what
// changes in it, so it does not ask again. Nothing here reads botlingd or decides what a device may see: every push is
// the gateway's own `bots.list` or `chat.read` for that device (its record read fresh, its scope), less what it holds.
// Kept per device and part: hashes only. One push is computed at a time, at most `WINDOW` wait unanswered, and none while
// a frame still waits for the device, so a slow one gets the newest state when it drains, never a queue of old ones.
import { diff } from "./delta";
import type { RemoteGateway } from "./gateway";
import { contentHash } from "./live";
import type { DeviceMessage, HostMessage, PushPart } from "./wire";

/** Pushes a device has not answered (`got`) before the next one waits. */
const WINDOW = 2;
export interface PushTimings {
  /** The events of one commit are gathered this long. */
  gatherMs: number;
  /** Least time between two pushes of a part to one device. */
  chatGapMs: number;
  listGapMs: number;
  /** A part is looked at again this often with no news (ages, steps); nothing goes when nothing differs. */
  listEveryMs: number;
  chatEveryMs: number;
}
const TIMINGS: PushTimings = { gatherMs: 20, chatGapMs: 150, listGapMs: 500, listEveryMs: 10_000, chatEveryMs: 30_000 };

export interface PushIO {
  /** The device behind this connection, read fresh (null: gone or revoked, and the caller has dealt with it). */
  device(peer: string): string | null;
  /** False: too large to send. */
  send(peer: string, message: HostMessage): boolean;
  /** A frame still waits to go to this device. */
  waiting(peer: string): boolean;
  log?(message: string): void;
}

interface Sub {
  part: PushPart;
  botId: string;
  limit: number | undefined;
  f: number;
  n: number;
  got: number;
  /** The hashes the device holds, by the result's field, and the rest of what it was told (`rev` aside). */
  held: Record<string, string[]>;
  head: string;
  timer: ReturnType<typeof setTimeout> | null;
  busy: boolean;
  dirty: boolean;
  /** The device asked whether it is current: answered even when nothing differs. */
  asked: boolean;
}

const LISTS: Record<PushPart, readonly string[]> = { list: ["bots", "waiting"], chat: ["lines"] };

/** A read's result as its items (each with its hash) and the rest. */
function split(part: PushPart, result: object): { lists: Record<string, Array<{ h: string; same?: true }>>; head: Record<string, unknown> } {
  const head: Record<string, unknown> = { ...result };
  const lists: Record<string, Array<{ h: string; same?: true }>> = {};
  for (const name of LISTS[part]) {
    const items = (head[name] ?? []) as Array<object & { h?: string }>;
    delete head[name];
    lists[name] = items.map((item) => (item.h ? item : { ...item, h: contentHash(item) }) as { h: string });
  }
  return { lists, head };
}

const headKey = ({ rev: _rev, ...head }: Record<string, unknown>): string => JSON.stringify(head);

export class PushFeed {
  private readonly subs = new Map<string, Map<PushPart, Sub>>();
  /** When a part was last computed for a connection (kept over a new follow: a device cannot hurry it). */
  private readonly last = new Map<string, number>();
  private readonly timing: PushTimings;
  private sweep: ReturnType<typeof setInterval> | null = null;
  private swept = 0;
  /** Counts the news; where each was last seen says whether a read was overtaken by any. */
  private news = 0;
  private listNews = 0;
  private anyNews = 0;
  private readonly botNews = new Map<string, number>();

  constructor(private readonly gateway: Pick<RemoteGateway, "call">, private readonly io: PushIO, timings: Partial<PushTimings> = {}) {
    this.timing = { ...TIMINGS, ...timings };
  }

  /** Taken before a read that is to be followed, and given to `adopt`. */
  seen(): number { return this.news; }

  /**
   * The device read this part with `follow`: what it was answered is what it holds. That answer is the following's first:
   * nothing is computed again unless news came since `since` (another list right behind the first would only read more).
   */
  adopt(peer: string, part: PushPart, f: number, args: { botId?: string; limit?: number }, result: object, since: number): void {
    // A following asked for after this read was (another chat tapped while it was out) stands. The answer has gone all the
    // same and may be older than what was already pushed, so the following says where it is once more.
    const newer = this.subs.get(peer)?.get(part);
    if (newer && newer.f > f) { newer.head = ""; this.mark(peer, newer); return; }
    const { lists, head } = split(part, result);
    const held = Object.fromEntries(Object.entries(lists).map(([name, items]) => [name, items.map((item) => item.h)]));
    const sub = this.put(peer, part, f, args, held, headKey(head));
    // News that came while it was read has had nobody to tell.
    if ((part === "list" ? this.listNews : Math.max(this.anyNews, this.botNews.get(sub.botId) ?? 0)) > since) this.mark(peer, sub);
  }

  /** The device says what it holds (back after a drop, or a chat shown again): it is sent what differs, or that nothing does. */
  follow(peer: string, message: Extract<DeviceMessage, { t: "follow" }>): void {
    const { part, f } = message;
    if (part === "chat" && !message.botId) return;
    const held = Object.fromEntries(LISTS[part].map((name) => [name, message[name as "bots" | "waiting" | "lines"] ?? []]));
    // No head is held, so the first push always goes.
    const sub = this.put(peer, part, f, message, held, "");
    this.mark(peer, sub);
  }

  unfollow(peer: string, part: PushPart): void {
    const parts = this.subs.get(peer);
    const sub = parts?.get(part);
    if (!sub) return;
    if (sub.timer) clearTimeout(sub.timer);
    parts!.delete(part);
    if (!parts!.size) this.subs.delete(peer);
    this.rest();
  }

  got(peer: string, part: PushPart, f: number, n: number): void {
    const sub = this.subs.get(peer)?.get(part);
    if (!sub || sub.f !== f || n > sub.n) return;
    sub.got = Math.max(sub.got, n);
    if (sub.dirty) this.schedule(peer, sub);
  }

  /** The device's slow safety check: the same follow, at the same push, or it reads again. */
  check(peer: string, part: PushPart, f: number, n: number): void {
    const sub = this.subs.get(peer)?.get(part);
    if (!sub || sub.f !== f || n > sub.n) { this.io.send(peer, { t: "push", part, f, resync: true }); return; }
    sub.asked = true;
    this.mark(peer, sub);
  }

  /** Something changed in these bots (null: anything may have). */
  dirty(bots: string[] | null): void {
    this.listNews = ++this.news;
    if (bots === null) this.anyNews = this.news;
    else for (const bot of bots) this.botNews.set(bot, this.news);
    for (const [peer, parts] of this.subs) {
      for (const sub of parts.values()) if (sub.part === "list" || bots === null || bots.includes(sub.botId)) this.mark(peer, sub);
    }
  }

  drop(peer: string): void {
    for (const sub of this.subs.get(peer)?.values() ?? []) if (sub.timer) clearTimeout(sub.timer);
    this.subs.delete(peer);
    for (const part of Object.keys(LISTS)) this.last.delete(`${peer}/${part}`);
    this.rest();
  }

  stop(): void { for (const peer of [...this.subs.keys()]) this.drop(peer); }

  private put(peer: string, part: PushPart, f: number, args: { botId?: string; limit?: number }, held: Record<string, string[]>, head: string): Sub {
    this.unfollow(peer, part);
    let parts = this.subs.get(peer);
    if (!parts) this.subs.set(peer, parts = new Map());
    const sub: Sub = { part, botId: args.botId ?? "", limit: args.limit, f, n: 0, got: 0, held, head, timer: null, busy: false, dirty: false, asked: false };
    parts.set(part, sub);
    if (!this.sweep) {
      this.swept = Date.now();
      this.sweep = setInterval(() => {
        const now = Date.now();
        const chats = now - this.swept >= this.timing.chatEveryMs;
        if (chats) this.swept = now;
        for (const [id, all] of this.subs) for (const item of all.values()) if (item.part === "list" || chats) this.mark(id, item);
      }, this.timing.listEveryMs);
      this.sweep.unref?.();
    }
    return sub;
  }

  private rest(): void {
    if (this.subs.size || !this.sweep) return;
    clearInterval(this.sweep);
    this.sweep = null;
  }

  private current(peer: string, sub: Sub): boolean { return this.subs.get(peer)?.get(sub.part) === sub; }

  private mark(peer: string, sub: Sub): void {
    sub.dirty = true;
    this.schedule(peer, sub);
  }

  private schedule(peer: string, sub: Sub): void {
    if (sub.busy || sub.timer || !this.current(peer, sub) || sub.n - sub.got >= WINDOW) return;
    const gap = sub.part === "chat" ? this.timing.chatGapMs : this.timing.listGapMs;
    const wait = Math.max(this.timing.gatherMs, (this.last.get(`${peer}/${sub.part}`) ?? 0) + gap - Date.now());
    sub.timer = setTimeout(() => { sub.timer = null; void this.run(peer, sub); }, wait);
    sub.timer.unref?.();
  }

  private async run(peer: string, sub: Sub): Promise<void> {
    if (!this.current(peer, sub)) return;
    this.last.set(`${peer}/${sub.part}`, Date.now());
    // Frames still going: computing now would only queue behind them what will be old by then.
    if (this.io.waiting(peer)) { this.schedule(peer, sub); return; }
    const device = this.io.device(peer);
    if (!device) return;
    sub.busy = true;
    sub.dirty = false;
    try {
      const answer = sub.part === "list"
        ? await this.gateway.call(device, "bots.list", {})
        : await this.gateway.call(device, "chat.read", { botId: sub.botId, ...(sub.limit ? { limit: sub.limit } : {}) });
      // Unfollowed, followed anew or gone while it was read; and the pairing, again, right before anything goes.
      if (this.io.device(peer) !== device || !this.current(peer, sub)) return;
      if (!answer.ok) { this.resync(peer, sub); return; }
      const { lists, head } = split(sub.part, answer.result as object);
      const held = Object.fromEntries(Object.entries(lists).map(([name, items]) => [name, items.map((item) => item.h)]));
      const key = headKey(head);
      const same = key === sub.head && JSON.stringify(held) === JSON.stringify(sub.held);
      if (same && !sub.asked) return;
      sub.asked = false;
      // Only an answer to `check`: nothing to hold, so nothing to count.
      if (same) { this.io.send(peer, { t: "push", part: sub.part, f: sub.f, n: sub.n, same: true }); return; }
      const deltas = Object.fromEntries(Object.entries(lists).map(([name, items]) => [name, diff(items, sub.held[name] ?? [])]));
      sub.n++;
      sub.held = held;
      sub.head = key;
      if (!this.io.send(peer, { t: "push", part: sub.part, f: sub.f, n: sub.n, head, ...deltas })) this.resync(peer, sub);
    } catch (error) {
      this.io.log?.(`remote: push failed: ${error instanceof Error ? error.message : String(error)}`);
      if (this.current(peer, sub)) this.resync(peer, sub);
    } finally {
      sub.busy = false;
      if (sub.dirty) this.schedule(peer, sub);
    }
  }

  /** It cannot be told what differs: it reads again (and is told why there, if it may not). */
  private resync(peer: string, sub: Sub): void {
    this.unfollow(peer, sub.part);
    this.io.send(peer, { t: "push", part: sub.part, f: sub.f, resync: true });
  }
}
