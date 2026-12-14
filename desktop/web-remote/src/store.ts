// Remote v1 page: what this browser keeps (localStorage, this origin only): its pairings (one per host), drafts per
// host and bot, and the actions sent but not yet confirmed (checked by receipt, never sent again by the page).
import type { Pairing } from "./client";

const PAIRINGS = "botling-remote.v1.pairings";
const DRAFTS = "botling-remote.v1.drafts";
const UNCONFIRMED = "botling-remote.v1.unconfirmed";

export interface Unconfirmed { key: string; hostId: string; botId: string; op: string; text: string; at: number; messageId?: string }

export interface KeyValue { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }

export class PageStore {
  constructor(private readonly storage: KeyValue) {}

  private read<T>(key: string, fallback: T): T {
    try { const raw = this.storage.getItem(key); return raw ? JSON.parse(raw) as T : fallback; } catch { return fallback; }
  }

  private write(key: string, value: unknown): void { this.storage.setItem(key, JSON.stringify(value)); }

  pairings(): Pairing[] { return this.read<Pairing[]>(PAIRINGS, []); }

  /** Adds or replaces the pairing of that host. */
  savePairing(pairing: Pairing): void { this.write(PAIRINGS, [...this.pairings().filter((item) => item.hostId !== pairing.hostId), pairing]); }

  removePairing(hostId: string): void {
    this.write(PAIRINGS, this.pairings().filter((item) => item.hostId !== hostId));
    this.write(UNCONFIRMED, this.unconfirmed().filter((item) => item.hostId !== hostId));
  }

  draft(hostId: string, botId: string): string { return this.read<Record<string, string>>(DRAFTS, {})[`${hostId}/${botId}`] ?? ""; }

  setDraft(hostId: string, botId: string, text: string): void {
    const drafts = this.read<Record<string, string>>(DRAFTS, {});
    if (text) drafts[`${hostId}/${botId}`] = text.slice(0, 8_000); else delete drafts[`${hostId}/${botId}`];
    this.write(DRAFTS, drafts);
  }

  unconfirmed(): Unconfirmed[] { return this.read<Unconfirmed[]>(UNCONFIRMED, []); }

  addUnconfirmed(item: Unconfirmed): void { this.write(UNCONFIRMED, [...this.unconfirmed().filter((x) => x.key !== item.key), item].slice(-50)); }

  dropUnconfirmed(key: string): void { this.write(UNCONFIRMED, this.unconfirmed().filter((item) => item.key !== key)); }
}
