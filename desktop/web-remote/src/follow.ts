// What this page follows on one computer (docs/remote-v1.md, "Pushed changes"): its bot list and the chat on screen. It
// holds the items exactly as the computer sent them (the page's own copies change under running text), so that a push's
// runs find them. A following lasts one connection: after `ready` it is asked for again with what the page holds.
import { patch, type Delta } from "../../src/remote/delta";
import type { PushPart } from "../../src/remote/wire";
import type { HostConnection, PushFrame } from "./client";

type Item = { h?: string };
export type Lists = Record<string, Item[]>;
interface Following { session: number; f: number; botId: string; limit: number | undefined; n: number; held: Lists }

export type Pushed =
  | { kind: "changed"; part: PushPart; botId: string; value: Record<string, unknown> }
  | { kind: "same"; part: PushPart; botId: string }
  | { kind: "resync"; part: PushPart; botId: string };

/** After this many `resync` in a row a part is only read, as with an older computer, until the next connection. */
const RESYNCS = 2;
const copies = (lists: Lists): Lists => Object.fromEntries(Object.entries(lists).map(([name, items]) => [name, items.map((item) => ({ ...item }))]));

export class Follows {
  private readonly following = new Map<PushPart, Following>();
  private readonly misses = new Map<PushPart, number>();
  /** The `f` of a push that came before its read was adopted: both can be handled in one go. */
  private readonly early = new Map<PushPart, number>();
  private counter = 0;
  private session = -1;

  constructor(private readonly conn: () => HostConnection) {}

  /** A number for a read that is to be followed (undefined: this computer pushes nothing, or gave up on this part). */
  next(part: PushPart): number | undefined {
    this.check();
    return this.conn().push && (this.misses.get(part) ?? 0) < RESYNCS ? ++this.counter : undefined;
  }

  /** Whether changes of this part (of this bot's chat) come by themselves. */
  on(part: PushPart, botId = ""): boolean {
    this.check();
    return this.conn().push && this.following.get(part)?.botId === botId;
  }

  /** The chat followed, if any. */
  chat(): string | null { this.check(); return this.following.get("chat")?.botId ?? null; }

  /** A read asked with `follow: f` was answered: what it gave is what the computer counts as held. */
  adopt(part: PushPart, f: number, botId: string, limit: number | undefined, lists: Lists): void {
    this.check();
    // One started after that read was asked stands, as on the computer.
    if ((this.following.get(part)?.f ?? 0) > f) return;
    this.following.set(part, { session: this.session, f, botId, limit, n: 0, held: copies(lists) });
    // That push is gone: following what is held has the computer send what differs.
    if (this.early.get(part) === f) this.follow(part, botId, limit, lists);
  }

  /** Follows without a read: says what is held and is sent what differs. False: it has to be read. */
  follow(part: PushPart, botId: string, limit: number | undefined, lists: Lists): boolean {
    const f = this.next(part);
    if (f === undefined) return false;
    const held = Object.fromEntries(Object.entries(lists).map(([name, items]) => [name, items.filter((item) => item.h)]));
    this.adopt(part, f, botId, limit, held);
    this.conn().tell({ t: "follow", part, f, ...(part === "chat" ? { botId, limit } : {}), ...Object.fromEntries(Object.entries(held).map(([name, items]) => [name, items.map((item) => item.h!)])) });
    return true;
  }

  stop(part: PushPart): void {
    this.check();
    if (this.following.delete(part)) this.conn().tell({ t: "unfollow", part });
  }

  /** The slow safety check (a few bytes when nothing differs). */
  ask(part: PushPart): void {
    this.check();
    const at = this.following.get(part);
    if (at) this.conn().tell({ t: "check", part, f: at.f, n: at.n });
  }

  /** A push, applied to what is held. Null: not for what is followed now. */
  take(frame: PushFrame): Pushed | null {
    this.check();
    const part = frame.part;
    if (part !== "list" && part !== "chat") return null;
    const at = this.following.get(part);
    if (!at || frame.f !== at.f) {
      if (typeof frame.f === "number" && frame.f > (at?.f ?? 0)) this.early.set(part, frame.f);
      return null;
    }
    const resync = (): Pushed => {
      this.stop(part);
      this.misses.set(part, (this.misses.get(part) ?? 0) + 1);
      return { kind: "resync", part, botId: at.botId };
    };
    if (frame.resync) return resync();
    if (frame.same) return { kind: "same", part, botId: at.botId };
    // One is missing, or a run does not fit: what is held cannot be trusted to be what the computer thinks.
    if (frame.n !== at.n + 1 || typeof frame.head !== "object" || !frame.head) return resync();
    const held: Lists = {};
    for (const name of part === "list" ? ["bots", "waiting"] : ["lines"]) {
      const delta = (frame as Record<string, unknown>)[name];
      const next = Array.isArray(delta) ? patch(at.held[name] ?? [], delta as Delta<Item>) : null;
      if (!next) return resync();
      held[name] = next;
    }
    at.n++;
    at.held = held;
    this.misses.delete(part);
    this.conn().tell({ t: "got", part, f: at.f, n: at.n });
    return { kind: "changed", part, botId: at.botId, value: { ...frame.head, ...copies(held) } };
  }

  /** A new connection follows nothing yet. */
  private check(): void {
    const session = this.conn().session ?? 0;
    if (session === this.session) return;
    this.session = session;
    this.following.clear();
    this.misses.clear();
    this.early.clear();
  }
}
