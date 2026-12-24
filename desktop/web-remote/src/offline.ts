// Remote v1 page (docs/remote-v1.md): the bot list of each paired host and the last lines of the chats viewed lately,
// kept in this browser (IndexedDB) so the page can show them before, or without, a connection. Never chart documents, and
// never the user's unsent words (store.ts keeps those).
//
// Bounds (`LIMITS`): 20 chats, 40 lines a chat, 256 KiB a chat, 2 MiB in all; the chat viewed longest ago goes first.
// Writes are gathered for 2 s (and written when the page is hidden), one transaction a batch.
//
// Deleting must hold against a write on its way, also from another tab: every record carries the device id of the pairing
// it came from, a removed or revoked pairing leaves a tombstone, and a write looks for the tombstone in the same
// transaction that writes. A chat is written only while the stored list (when whole) has its bot, and an older read never
// replaces a newer one. Opening also drops whatever belongs to no current pairing (a removal the page closed on).
//
// The storage is an extra: missing, full, evicted or broken, every call ends quietly and the page works without it.

export const LIMITS = { chats: 20, lines: 40, chatBytes: 256 * 1024, bytes: 2 * 1024 * 1024, delayMs: 2_000, tombstones: 50 };
export type Limits = typeof LIMITS;

export interface Meta {
  kind: "list" | "chat" | "dead";
  hostId: string;
  device: string;
  /** When the read it holds was asked (a tombstone: when it was made). */
  at: number;
  size: number;
  botId?: string;
  /** A chat: when it was last looked at (what is evicted first). */
  viewed?: number;
  /** A list: its bot ids; null when the host cut the list (nothing is inferred from it). */
  bots?: string[] | null;
  why?: "removed" | "revoked";
}
export interface Plan { put?: Array<{ key: string; meta: Meta; data?: string }>; remove?: string[] }

/** Where the records are: `transact` reads every meta and applies the plan made from them, all in one transaction. */
export interface Backend {
  transact(plan: (metas: Map<string, unknown>) => Plan): Promise<void>;
  data(keys: string[]): Promise<Map<string, unknown>>;
}

export interface Owner { hostId: string; deviceId: string }
export interface StoredLine { id: string; role: string; text: string; h?: string; state: string | null }
export interface StoredChat { botId: string; lines: StoredLine[]; more: boolean; running: unknown; answer?: { engines: string[]; to: string } }
export interface Stored {
  device: string;
  list: { at: number; bots: Array<Record<string, unknown>>; waiting: Array<Record<string, unknown>>; cut: boolean } | null;
  /** Viewed longest ago first. */
  chats: Array<{ botId: string; at: number; chat: StoredChat }>;
}

type Pending =
  | { kind: "list"; owner: Owner; at: number; bots: Array<{ id: string }>; waiting: unknown[]; cut: boolean }
  | { kind: "chat"; owner: Owner; at: number; viewed: number; botId: string; chat: StoredChat }
  | { kind: "view"; owner: Owner; viewed: number; botId: string };

const listKey = (hostId: string) => `L:${hostId}`;
const chatKey = (hostId: string, botId: string) => `C:${hostId}/${botId}`;
const deadKey = (device: string) => `X:${device}`;

const size = (text: string) => new TextEncoder().encode(text).length;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const all = (value: unknown, test: (item: Record<string, unknown>) => boolean): boolean => Array.isArray(value) && value.every((item) => isObject(item) && test(item));
const strings = (item: Record<string, unknown>, ...names: string[]) => names.every((name) => typeof item[name] === "string");

function isMeta(value: unknown): value is Meta {
  return isObject(value) && (value.kind === "list" || value.kind === "chat" || value.kind === "dead")
    && strings(value, "hostId", "device") && Number.isFinite(value.at) && Number.isFinite(value.size)
    && (value.kind !== "chat" || (typeof value.botId === "string" && Number.isFinite(value.viewed)))
    && (value.kind !== "list" || value.bots === null || (Array.isArray(value.bots) && value.bots.every((id) => typeof id === "string")));
}

// What the page draws from must have the shape it expects, or the record is dropped.
const choices = (value: unknown) => all(value, (choice) => strings(choice, "label"));
const questions = (value: unknown) => all(value, (question) => strings(question, "question") && choices(question.options));
const asks = (item: Record<string, unknown>) => (item.choices === undefined || choices(item.choices)) && (item.questions === undefined || questions(item.questions));
const lineOk = (line: Record<string, unknown>) => strings(line, "id", "role", "text") && asks(line)
  && (line.renders === undefined || all(line.renders, (ref) => strings(ref, "id", "title")));
// The engines a kept chat may name (wire.ts REMOTE_ENGINES). A record without them, or with others, is kept without.
const ENGINE_NAMES: unknown[] = ["claude", "codex", "agy"];
function answerOf(value: unknown): StoredChat["answer"] {
  if (!isObject(value) || !Array.isArray(value.engines) || !value.engines.every((engine) => ENGINE_NAMES.includes(engine)) || !value.engines.includes(value.to)) return undefined;
  return { engines: value.engines as string[], to: value.to as string };
}
const botOk = (bot: Record<string, unknown>) => strings(bot, "id", "name", "avatar") && all(bot.workers, () => true);
const waitingOk = (item: Record<string, unknown>) => strings(item, "botId", "text") && asks(item);

function parse(text: unknown): Record<string, unknown> | null {
  if (typeof text !== "string") return null;
  try { const value: unknown = JSON.parse(text); return isObject(value) ? value : null; } catch { return null; }
}

/** The last lines of a chat as they are kept: no reply under way, nothing still "streaming". */
function keptChat(chat: StoredChat, limits: Limits): { text: string; size: number } | null {
  let lines = chat.lines.slice(-limits.lines).map((line) => {
    if (line.state !== "streaming") return line;
    const { h: _hash, ...rest } = line; // no longer the line the host hashed
    return { ...rest, state: null };
  });
  for (;;) {
    const text = JSON.stringify({ botId: chat.botId, lines, more: chat.more || lines.length < chat.lines.length, running: null, answer: chat.answer });
    const bytes = size(text);
    if (bytes <= limits.chatBytes) return { text, size: bytes };
    if (lines.length <= 1) return null;
    lines = lines.slice(Math.ceil(lines.length / 4));
  }
}

export class OfflineCache {
  private readonly limits: Limits;
  private readonly pending = new Map<string, Pending>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Pairings this tab has deleted: nothing of theirs is queued again (the tombstone does the same across tabs). */
  private readonly dead = new Set<string>();
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly backend: Backend | null, limits: Partial<Limits> = {}) {
    this.limits = { ...LIMITS, ...limits };
  }

  /** A host's bot list as read at `at`. */
  list(owner: Owner, bots: Array<{ id: string }>, waiting: unknown[], cut: boolean, at: number): void {
    this.queue(listKey(owner.hostId), { kind: "list", owner, at, bots, waiting, cut });
  }

  /** A chat as read at `at` (it was on screen then). */
  chat(owner: Owner, chat: StoredChat, at: number): void {
    this.queue(chatKey(owner.hostId, chat.botId), { kind: "chat", owner, at, viewed: at, botId: chat.botId, chat });
  }

  /** A kept chat looked at again. */
  viewed(owner: Owner, botId: string, at: number): void {
    const key = chatKey(owner.hostId, botId);
    const waiting = this.pending.get(key);
    if (waiting?.kind === "chat") waiting.viewed = at;
    else this.queue(key, { kind: "view", owner, viewed: at, botId });
  }

  /** Writes what is waiting (also called when the page is hidden). */
  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const batch = [...this.pending.values()];
    this.pending.clear();
    if (!batch.length) return this.run(async () => undefined);
    return this.run(() => this.backend!.transact((metas) => this.plan(metas, batch)));
  }

  /** Deletes what is kept of a pairing, and refuses it from now on (a revoked one until the host takes it again). */
  purge(owner: Owner, why: "removed" | "revoked"): Promise<void> {
    this.dead.add(owner.deviceId);
    for (const [key, item] of this.pending) if (item.owner.deviceId === owner.deviceId) this.pending.delete(key);
    return this.run(async () => {
      const keys = (metas: Map<string, unknown>) => [...metas].filter(([, meta]) => isMeta(meta) && meta.kind !== "dead" && meta.hostId === owner.hostId && meta.device === owner.deviceId).map(([key]) => key);
      try {
        await this.backend!.transact((metas) => ({
          remove: [...keys(metas), ...this.oldTombstones(metas)],
          put: [{ key: deadKey(owner.deviceId), meta: { kind: "dead", hostId: owner.hostId, device: owner.deviceId, at: Date.now(), size: 0, why } }],
        }));
      } catch {
        // A full disk may refuse the tombstone: the records go all the same.
        await this.backend!.transact((metas) => ({ remove: keys(metas) }));
      }
    });
  }

  /** The host took a revoked pairing after all (`ready`): it may be kept again. A removed one never. */
  revive(owner: Owner): Promise<void> {
    this.dead.delete(owner.deviceId);
    return this.run(() => this.backend!.transact((metas) => {
      const meta = metas.get(deadKey(owner.deviceId));
      return isMeta(meta) && meta.why === "revoked" ? { remove: [deadKey(owner.deviceId)] } : {};
    }));
  }

  /** How many bytes of bot lists and chats are kept (what waits to be written included); null: storage did not say. */
  async size(): Promise<number | null> {
    if (!this.backend) return 0;
    void this.flush();
    let total: number | null = null;
    await this.run(() => this.backend!.transact((metas) => {
      total = [...metas.values()].reduce<number>((sum, meta) => sum + (isMeta(meta) && meta.kind !== "dead" ? meta.size : 0), 0);
      return {};
    }));
    return total;
  }

  /**
   * Deletes every kept bot list and chat, those waiting to be written too. Pairings, drafts and messages not sent are
   * store.ts's and picture-store.ts's, untouched; the tombstones stay. A later read is kept again. False: the storage
   * would not (a `size` afterwards cannot tell, a later read may already be in it).
   */
  async clear(): Promise<boolean> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending.clear();
    let done = !this.backend;
    await this.run(async () => {
      await this.backend!.transact((metas) => ({
        remove: [...metas].filter(([, meta]) => !(isMeta(meta) && meta.kind === "dead")).map(([key]) => key),
      }));
      done = true;
    });
    return done;
  }

  /** What is kept for these pairings. Everything else (unpaired, or not readable) is deleted on the way. */
  async load(owners: Owner[]): Promise<Map<string, Stored>> {
    const out = new Map<string, Stored>();
    await this.run(async () => {
      const paired = new Map(owners.map((owner) => [owner.hostId, owner.deviceId]));
      let keep: Array<[string, Meta]> = [];
      await this.backend!.transact((metas) => {
        const remove: string[] = [];
        keep = [];
        for (const [key, meta] of metas) {
          if (isMeta(meta) && meta.kind === "dead") continue;
          if (isMeta(meta) && paired.get(meta.hostId) === meta.device && !metas.has(deadKey(meta.device))) keep.push([key, meta]);
          else remove.push(key);
        }
        return { remove };
      });
      const data = await this.backend!.data(keep.map(([key]) => key));
      const broken: string[] = [];
      for (const [key, meta] of keep.sort((a, b) => (a[1].viewed ?? 0) - (b[1].viewed ?? 0))) {
        const value = parse(data.get(key));
        const stored = out.get(meta.hostId) ?? { device: meta.device, list: null, chats: [] };
        if (meta.kind === "list" && value && all(value.bots, botOk) && all(value.waiting, waitingOk)) {
          stored.list = { at: meta.at, bots: value.bots as Array<Record<string, unknown>>, waiting: value.waiting as Array<Record<string, unknown>>, cut: meta.bots === null };
        } else if (meta.kind === "chat" && value && value.botId === meta.botId && all(value.lines, lineOk)) {
          const answer = answerOf(value.answer);
          stored.chats.push({ botId: meta.botId!, at: meta.at, chat: { botId: meta.botId!, lines: value.lines as unknown as StoredLine[], more: value.more === true, running: null, ...(answer ? { answer } : {}) } });
        } else { broken.push(key); continue; }
        out.set(meta.hostId, stored);
      }
      if (broken.length) await this.backend!.transact(() => ({ remove: broken }));
    });
    return out;
  }

  private queue(key: string, item: Pending): void {
    if (!this.backend || this.dead.has(item.owner.deviceId)) return;
    this.pending.set(key, item);
    // One timer from the first change: a chat that keeps changing is written every `delayMs`, never per change.
    this.timer ??= setTimeout(() => { void this.flush(); }, this.limits.delayMs);
  }

  /** One operation after the other; a storage failure ends there. */
  private run(op: () => Promise<void>): Promise<void> {
    if (!this.backend) return Promise.resolve();
    const done = this.tail.then(op).catch(() => undefined);
    this.tail = done;
    return done;
  }

  private oldTombstones(metas: Map<string, unknown>): string[] {
    return [...metas].filter(([, meta]) => isMeta(meta) && meta.kind === "dead")
      .sort((a, b) => (b[1] as Meta).at - (a[1] as Meta).at).slice(this.limits.tombstones - 1).map(([key]) => key);
  }

  private plan(stored: Map<string, unknown>, batch: Pending[]): Plan {
    const metas = new Map<string, Meta>();
    const remove = new Set<string>();
    const put = new Map<string, { key: string; meta: Meta; data?: string }>();
    for (const [key, meta] of stored) { if (isMeta(meta)) metas.set(key, meta); else remove.add(key); }
    const drop = (key: string) => { metas.delete(key); put.delete(key); remove.add(key); };
    const write = (key: string, meta: Meta, data?: string) => {
      metas.set(key, meta);
      remove.delete(key);
      put.set(key, { key, meta, ...(data !== undefined ? { data } : {}) });
    };
    // Lists first, so a chat of the same batch is judged by the newest one.
    for (const item of [...batch].sort((a, b) => Number(b.kind === "list") - Number(a.kind === "list"))) {
      const { hostId, deviceId: device } = item.owner;
      if (metas.has(deadKey(device))) continue;
      if (item.kind === "list") {
        const key = listKey(hostId);
        const old = metas.get(key);
        if (old && old.device === device && old.at > item.at) continue;
        const data = JSON.stringify({ bots: item.bots, waiting: item.waiting });
        const ids = item.cut ? null : item.bots.map((bot) => bot.id);
        write(key, { kind: "list", hostId, device, at: item.at, size: size(data), bots: ids }, data);
        // A bot out of this device's scope loses its chat.
        if (ids) for (const [other, meta] of metas) if (meta.kind === "chat" && meta.hostId === hostId && !ids.includes(meta.botId!)) drop(other);
        continue;
      }
      const key = chatKey(hostId, item.botId);
      const old = metas.get(key);
      const mine = old?.device === device ? old : undefined;
      const list = metas.get(listKey(hostId));
      if (list?.device === device && list.bots && !list.bots.includes(item.botId)) continue;
      if (item.kind === "view" || (mine && mine.at > item.at)) {
        if (mine) write(key, { ...mine, viewed: Math.max(mine.viewed!, item.viewed) }, put.get(key)?.data);
        continue;
      }
      const kept = keptChat(item.chat, this.limits);
      if (!kept) { drop(key); continue; }
      write(key, { kind: "chat", hostId, device, botId: item.botId, at: item.at, viewed: Math.max(item.viewed, mine?.viewed ?? 0), size: kept.size }, kept.text);
    }
    const chats = [...metas].filter(([, meta]) => meta.kind === "chat").sort((a, b) => a[1].viewed! - b[1].viewed!);
    let total = [...metas.values()].reduce((sum, meta) => sum + meta.size, 0);
    let count = chats.length;
    for (const [key, meta] of chats) {
      if (count <= this.limits.chats && total <= this.limits.bytes) break;
      drop(key);
      count--;
      total -= meta.size;
    }
    return { put: [...put.values()], remove: [...remove] };
  }
}

/** The records in IndexedDB: the metas and the (JSON text) contents apart, so a write reads only the small ones. */
export function idbBackend(factory: IDBFactory, name = "botling-remote"): Backend {
  let open: Promise<IDBDatabase> | null = null;
  const database = () => open ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(name, 1);
    // A browser that never answers must not hold the page's first paint of kept content, or the queue.
    const timer = setTimeout(() => reject(new Error("storage timed out")), 3_000);
    request.onupgradeneeded = () => { request.result.createObjectStore("meta"); request.result.createObjectStore("data"); };
    request.onsuccess = () => {
      clearTimeout(timer);
      const db = request.result;
      db.onversionchange = () => { db.close(); open = null; };
      db.onclose = () => { open = null; };
      // Not ours, or half made: dropped, and made anew the next time.
      if (!db.objectStoreNames.contains("meta") || !db.objectStoreNames.contains("data")) { db.close(); factory.deleteDatabase(name); open = null; reject(new Error("storage is broken")); return; }
      resolve(db);
    };
    request.onerror = () => { clearTimeout(timer); reject(request.error); };
  }).catch((error: unknown) => { open = null; throw error; });

  const transaction = async (mode: IDBTransactionMode, use: (tx: IDBTransaction) => void): Promise<void> => {
    let db = await database();
    let tx: IDBTransaction;
    // iOS may drop the connection of a page long in the background: opened again once.
    try { tx = db.transaction(["meta", "data"], mode); } catch { open = null; db = await database(); tx = db.transaction(["meta", "data"], mode); }
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
      use(tx);
    });
  };

  return {
    transact: (plan) => transaction("readwrite", (tx) => {
      const meta = tx.objectStore("meta");
      const data = tx.objectStore("data");
      const keys = meta.getAllKeys();
      const values = meta.getAll();
      values.onsuccess = () => {
        try {
          const { put = [], remove = [] } = plan(new Map(keys.result.map((key, i) => [String(key), values.result[i] as unknown])));
          for (const key of remove) { meta.delete(key); data.delete(key); }
          for (const item of put) { meta.put(item.meta, item.key); if (item.data !== undefined) data.put(item.data, item.key); }
        } catch { tx.abort(); }
      };
    }),
    data: async (wanted) => {
      const out = new Map<string, unknown>();
      await transaction("readonly", (tx) => {
        for (const key of wanted) {
          const request = tx.objectStore("data").get(key);
          request.onsuccess = () => { out.set(key, request.result as unknown); };
        }
      });
      return out;
    },
  };
}
