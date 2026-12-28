// Remote v1 page: what this browser keeps (localStorage, this origin only): its pairings (one per host), drafts per
// host and bot (the words, and beside them the long paste waiting with them), and the actions sent but not yet confirmed (checked by receipt, never sent again by the page on its own).
// Every record has a key of its own, so two tabs never overwrite each other's records with a stale list (there is no
// read-modify-write of a shared list). Reading an unconfirmed action and taking it off are two steps, which two tabs could
// interleave (localStorage has no transactions): they run under a lock per action shared by every tab of the origin (the
// Web Locks API in the page, `main.ts`), so its outcome is applied once, and a late "unknown" never brings it back.
// A message waiting to be sent, or sent and not confirmed, is one of these records, so it survives the page closing.
// Without Web Locks (an old browser) the lock covers one tab only: two tabs may then both apply one outcome (the notice
// shows in both; a failed message's words are put back once, `RemoteApp.restore` skips words already there) or a late
// "unknown" may mark an item another tab just settled (it stays listed until its receipt is checked again). Nothing is
// done twice because of it: a message sent again (app.ts `pump`, or the user's tap) always goes under the same key.
import type { RemoteEngine } from "../../src/remote/wire";
import type { Pairing } from "./client";

const PREFIX = "botling-remote.v1.";
const PAIRING = `${PREFIX}pairing.`;
const DRAFT = `${PREFIX}draft.`;
/** A chat's long paste, kept apart from its words: an older page reads the draft as it always did. */
const PASTE = `${PREFIX}paste.`;
const UNCONFIRMED = `${PREFIX}unconfirmed.`;
/** Per host, apart from its pairing (so writing it never brings a removed one back): it takes long messages. */
const LONG = `${PREFIX}long.`;
const PREFS = `${PREFIX}prefs`;
const LAST = `${PREFIX}last`;
/** This window's own (sessionStorage): the chat it shows, or `null` for the list. */
const TAB = `${PREFIX}tab`;

/** How this browser shows the page (the settings page): no host is told. */
export const THEMES = ["system", "light", "dark"] as const;
export const TEXT_SIZES = ["small", "standard", "large"] as const;
export type ThemeChoice = (typeof THEMES)[number];
export type TextSize = (typeof TEXT_SIZES)[number];
export interface Prefs { theme: ThemeChoice; textSize: TextSize }

/** The chat last on screen and when it was (ms). */
export interface LastChat { hostId: string; botId: string; at: number }

export interface Unconfirmed {
  key: string; hostId: string; botId: string; op: string; text: string; at: number; messageId?: string;
  /** A message's pictures (their records are `pictures.ts`'s, kept until the message is taken). */
  pictures?: Array<{ id: string; name: string }>;
  /** The engine a message was written for (`chat.send`'s `to`); absent: the bot's own pick at delivery. */
  to?: RemoteEngine;
  /** The turn a stop is for. */
  turnId?: string;
  /** The host had no record of it when last asked (it may still be on its way): not confirmed, not failed. */
  unknown?: true;
  /** A message not sent yet (written while offline, or waiting for the one before it). */
  queued?: true;
}

export interface KeyValue {
  getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void;
  key(index: number): string | null; readonly length: number;
}

/** A Map-backed `KeyValue` (tests, or a browser without localStorage). */
export class MemoryKeyValue implements KeyValue {
  readonly map = new Map<string, string>();
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  setItem(key: string, value: string): void { this.map.set(key, value); }
  removeItem(key: string): void { this.map.delete(key); }
  key(index: number): string | null { return [...this.map.keys()][index] ?? null; }
  get length(): number { return this.map.size; }
}

/** Runs `fn` holding the named lock (every tab of the origin shares the names). */
export type LockFn = <T>(name: string, fn: () => Promise<T> | T) => Promise<T>;

function asLast(value: unknown): LastChat | null {
  const kept = value as { hostId?: unknown; botId?: unknown; at?: unknown } | null;
  return typeof kept?.hostId === "string" && typeof kept.botId === "string" && typeof kept.at === "number" ? { hostId: kept.hostId, botId: kept.botId, at: kept.at } : null;
}

/** A lock within this page only (tests, or a browser without Web Locks). */
export function localLock(): LockFn {
  const tails = new Map<string, Promise<unknown>>();
  return <T>(name: string, fn: () => Promise<T> | T): Promise<T> => {
    const run = (tails.get(name) ?? Promise.resolve()).then(() => fn());
    const tail = run.catch(() => undefined);
    tails.set(name, tail);
    void tail.then(() => { if (tails.get(name) === tail) tails.delete(name); });
    return run;
  };
}

export class PageStore {
  /** Drafts and pastes this browser would not take (full): held for this page only. */
  private readonly unkept = new Map<string, string>();

  /** `tab`: what one window keeps for itself across reloads (sessionStorage). */
  constructor(private readonly storage: KeyValue, private readonly lock: LockFn = localLock(), private readonly tab: KeyValue = new MemoryKeyValue()) {}

  private read<T>(key: string): T | null {
    try { const raw = this.storage.getItem(key); return raw ? JSON.parse(raw) as T : null; } catch { return null; }
  }

  private keysWith(prefix: string): string[] {
    const keys: string[] = [];
    for (let i = 0; i < this.storage.length; i++) { const key = this.storage.key(i); if (key?.startsWith(prefix)) keys.push(key); }
    return keys;
  }

  private all<T>(prefix: string): T[] {
    const values: T[] = [];
    for (const key of this.keysWith(prefix)) { const value = this.read<T>(key); if (value !== null) values.push(value); }
    return values;
  }

  pairings(): Pairing[] { return this.all<Pairing>(PAIRING).sort((a, b) => a.hostName.localeCompare(b.hostName)); }

  lastChat(): LastChat | null { return asLast(this.read<unknown>(LAST)); }

  /** What this window last showed: a chat, `null` for the list; undefined: nothing yet (a new window). */
  tabChat(): LastChat | null | undefined {
    try { const raw = this.tab.getItem(TAB); return raw ? asLast(JSON.parse(raw)) : undefined; } catch { return undefined; }
  }

  private setTab(last: LastChat | null): void {
    try { this.tab.setItem(TAB, JSON.stringify(last)); } catch { /* not kept: the shared one is read */ }
  }

  /**
   * What this window shows now. A chat is also the one a new window opens; the list takes that away only when it was
   * this window's chat (another window's stays).
   */
  setLastChat(last: LastChat | null): void {
    const mine = this.tabChat(), shared = this.lastChat();
    this.setTab(last);
    try {
      if (last) this.storage.setItem(LAST, JSON.stringify(last));
      else if (mine && mine.hostId === shared?.hostId && mine.botId === shared.botId) this.storage.removeItem(LAST);
    } catch { /* not kept: the list opens */ }
  }

  /** A host revoked or removed: none of its chats is gone back to. */
  forgetLast(hostId: string): void {
    if (this.lastChat()?.hostId === hostId) this.storage.removeItem(LAST);
    if (this.tabChat()?.hostId === hostId) this.setTab(null);
  }

  /** Adds or replaces the pairing of that host. */
  savePairing(pairing: Pairing): void { this.storage.setItem(PAIRING + pairing.hostId, JSON.stringify(pairing)); }

  /** Whether this computer last said it takes long messages: the limit while writing away from it. */
  longSend(hostId: string): boolean { return this.storage.getItem(LONG + hostId) !== null; }

  setLongSend(hostId: string, takes: boolean): void {
    try {
      if (takes) this.storage.setItem(LONG + hostId, "1");
      else this.storage.removeItem(LONG + hostId);
    } catch { /* not kept: the short limit until it is heard again */ }
  }

  /** The stored choices; a missing or unknown value is its default. */
  prefs(): Prefs {
    const kept = this.read<{ theme?: unknown; textSize?: unknown }>(PREFS);
    return { theme: THEMES.find((value) => value === kept?.theme) ?? "system", textSize: TEXT_SIZES.find((value) => value === kept?.textSize) ?? "standard" };
  }

  /** False when this browser would not keep it (full, or storage refused): the choice then lasts for this page only. */
  setPrefs(prefs: Prefs): boolean {
    try { this.storage.setItem(PREFS, JSON.stringify(prefs)); return true; } catch { return false; }
  }

  /** Forgets a host: its pairing, its unconfirmed actions and its drafts (`drafts(hostId)` says how many will go). */
  removePairing(hostId: string): void {
    this.storage.removeItem(PAIRING + hostId);
    this.storage.removeItem(LONG + hostId);
    this.forgetLast(hostId);
    for (const item of this.unconfirmed().filter((x) => x.hostId === hostId)) this.storage.removeItem(UNCONFIRMED + item.key);
    for (const prefix of [DRAFT, PASTE]) {
      for (const key of this.keysWith(`${prefix}${hostId}/`)) this.storage.removeItem(key);
      for (const key of this.unkept.keys()) if (key.startsWith(`${prefix}${hostId}/`)) this.unkept.delete(key);
    }
  }

  private words(key: string): string { return this.unkept.get(key) ?? this.read<string>(key) ?? ""; }

  /** Kept whole, however long: what is over the message limit is said at Send, never cut here. */
  private keep(key: string, text: string): void {
    this.unkept.delete(key);
    if (!text) { this.storage.removeItem(key); return; }
    try { this.storage.setItem(key, JSON.stringify(text)); } catch { this.unkept.set(key, text); }
  }

  draft(hostId: string, botId: string): string { return this.words(`${DRAFT}${hostId}/${botId}`); }

  setDraft(hostId: string, botId: string, text: string): void { this.keep(`${DRAFT}${hostId}/${botId}`, text); }

  paste(hostId: string, botId: string): string | null { return this.words(`${PASTE}${hostId}/${botId}`) || null; }

  setPaste(hostId: string, botId: string, pasted: string | null): void { this.keep(`${PASTE}${hostId}/${botId}`, pasted ?? ""); }

  /** A reload now would lose a draft this browser would not keep. */
  get unsaved(): boolean { return this.unkept.size > 0; }

  /** How many chats of a host this browser keeps a draft for. */
  drafts(hostId: string): number {
    const held = [...this.unkept.keys()];
    return new Set([DRAFT, PASTE].flatMap((prefix) => [...this.keysWith(`${prefix}${hostId}/`), ...held.filter((key) => key.startsWith(`${prefix}${hostId}/`))]
      .map((key) => key.slice(prefix.length)))).size;
  }

  unconfirmed(): Unconfirmed[] { return this.all<Unconfirmed>(UNCONFIRMED).sort((a, b) => a.at - b.at); }

  addUnconfirmed(item: Unconfirmed): void { this.storage.setItem(UNCONFIRMED + item.key, JSON.stringify(item)); }

  /** A message about to go out: no longer only waiting. False when it is gone (another tab settled or took it back). */
  markSent(key: string): Promise<boolean> {
    return this.lock(UNCONFIRMED + key, () => {
      const item = this.read<Unconfirmed>(UNCONFIRMED + key);
      if (!item) return false;
      const { queued: _queued, unknown: _unknown, ...rest } = item;
      this.storage.setItem(UNCONFIRMED + key, JSON.stringify(rest));
      return true;
    });
  }

  /** A message that did not leave after all (the connection was gone): waiting again. */
  markQueued(key: string): Promise<void> {
    return this.lock(UNCONFIRMED + key, () => {
      const item = this.read<Unconfirmed>(UNCONFIRMED + key);
      if (item) this.storage.setItem(UNCONFIRMED + key, JSON.stringify({ ...item, queued: true }));
    });
  }

  /** A message to go out again from the start, on the user's tap: waiting, and no longer "unknown". */
  requeue(key: string): Promise<void> {
    return this.lock(UNCONFIRMED + key, () => {
      const item = this.read<Unconfirmed>(UNCONFIRMED + key);
      if (!item) return;
      const { unknown: _unknown, ...rest } = item;
      this.storage.setItem(UNCONFIRMED + key, JSON.stringify({ ...rest, queued: true }));
    });
  }

  /** Marks an action whose receipt the host did not know: it stays unconfirmed (it may still be on its way), never failed. */
  markUnknown(key: string): Promise<void> {
    return this.lock(UNCONFIRMED + key, () => {
      const item = this.read<Unconfirmed>(UNCONFIRMED + key);
      if (item && !item.unknown) this.storage.setItem(UNCONFIRMED + key, JSON.stringify({ ...item, unknown: true }));
    });
  }

  /**
   * Takes an unconfirmed action off and runs `then` with it, once across tabs; false when it was already gone (another
   * tab or call settled it), or when `only` says no to it as stored now.
   */
  settle(key: string, then: (item: Unconfirmed) => void = () => undefined, only: (item: Unconfirmed) => boolean = () => true): Promise<boolean> {
    return this.lock(UNCONFIRMED + key, () => {
      const item = this.read<Unconfirmed>(UNCONFIRMED + key);
      if (!item || !only(item)) return false;
      this.storage.removeItem(UNCONFIRMED + key);
      then(item);
      return true;
    });
  }
}
