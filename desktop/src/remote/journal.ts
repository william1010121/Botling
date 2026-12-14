// Remote v1 (docs/remote-v1.md): the host agent's record of device actions, so each action happens at most once.
// A device names every action with its own random key (one per tap, kept while it waits); a key seen before gets the
// first outcome back, never a second dispatch, and a refusal is recorded too (a key has one outcome forever). Decisions
// (a choice, a question group) are also locked per line: once one key answered a line, every other key gets
// `already_answered`. The record is kept in journal.json (0600) so a restarted agent still knows what it did.
//
// An action is written here (`begin`, with its print, see action.ts) before it goes to botlingd's durable outbox, and its
// outbox slot is written the moment the outbox holds it, before botlingd can answer. A restarted agent ties every
// pending entry to its slot again before it reconnects (`RemoteGateway.reconcile`): by slot, else by print; an entry whose
// action never reached the outbox is failed (it was never sent), and an outcome the outbox kept is applied. The agent never
// sends an action again (botlingd's outbox delivers each slot once) and never unlocks a line by a timeout.
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ActionReceipt, RemoteError } from "./wire";

export const JOURNAL_MAX = 500;
export const JOURNAL_KEEP_MS = 7 * 24 * 60 * 60_000;

export interface JournalEntry {
  /** `<device id>:<key>`. */
  k: string;
  op: string;
  botId: string;
  /** For decisions: the line answered. */
  messageId?: string;
  state: "pending" | "done" | "failed";
  /** What went out (`actionPrint`), for actions that went to botlingd. */
  print?: string;
  /** The botlingd slot it went out on (`slotKey`), once the outbox held it. */
  slot?: string;
  /**
   * Its slot is no longer in the outbox and no outcome was kept (the outbox storage was lost): what happened is not known.
   * The receipt stays `pending` (never "not sent"), but the entry no longer locks its line: the line's own state decides.
   */
  orphan?: true;
  replyId?: string;
  error?: RemoteError;
  at: number;
}

export class Journal {
  private readonly entries = new Map<string, JournalEntry>();
  private readonly file: string | null;

  constructor(stateDir: string | null, private readonly now: () => number = Date.now) {
    this.file = stateDir ? join(stateDir, "journal.json") : null;
    if (this.file && existsSync(this.file)) {
      const saved = JSON.parse(readFileSync(this.file, "utf8")) as { entries?: JournalEntry[] };
      for (const entry of saved.entries ?? []) this.entries.set(entry.k, entry);
    }
  }

  get(k: string): JournalEntry | null { return this.entries.get(k) ?? null; }

  /** The key (other than `except`) that already answered or is answering this line. */
  decisionOf(botId: string, messageId: string, exceptK: string): JournalEntry | null {
    for (const entry of this.entries.values()) {
      if (entry.k !== exceptK && entry.botId === botId && entry.messageId === messageId && entry.state !== "failed" && !entry.orphan) return entry;
    }
    return null;
  }

  begin(entry: Omit<JournalEntry, "state" | "at">): JournalEntry {
    const record: JournalEntry = { ...entry, state: "pending", at: this.now() };
    this.entries.set(record.k, record);
    this.save();
    return record;
  }

  /** A refused action (nothing went to botlingd): the key keeps this outcome. */
  refuse(entry: Omit<JournalEntry, "state" | "at" | "error">, error: RemoteError): JournalEntry {
    const record: JournalEntry = { ...entry, state: "failed", error, at: this.now() };
    this.entries.set(record.k, record);
    this.save();
    return record;
  }

  update(k: string, change: Partial<Pick<JournalEntry, "state" | "slot" | "replyId" | "error" | "orphan">>): void {
    const entry = this.entries.get(k);
    if (!entry) return;
    Object.assign(entry, change);
    this.save();
  }

  /** Settles a pending entry once (a later outcome for the same entry changes nothing). */
  settle(k: string, outcome: { state: "done"; replyId?: string } | { state: "failed"; error: RemoteError }): boolean {
    const entry = this.entries.get(k);
    if (!entry || entry.state !== "pending") return false;
    const { orphan: _orphan, ...rest } = entry;
    const next: JournalEntry = outcome.state === "done"
      ? { ...rest, state: "done", ...(outcome.replyId ? { replyId: outcome.replyId } : {}) }
      : { ...rest, state: "failed", error: outcome.error };
    this.entries.set(k, next);
    this.save();
    return true;
  }

  /** Entries still waiting on a botlingd slot. */
  pendingBySlot(slot: string): JournalEntry[] {
    return [...this.entries.values()].filter((entry) => entry.state === "pending" && entry.slot === slot);
  }

  /** Every outbox slot an entry names, settled or not. */
  slots(): string[] {
    return [...this.entries.values()].flatMap((entry) => entry.slot ? [entry.slot] : []);
  }

  /** The slots settled entries name (their outbox items may go: the journal holds their receipts). */
  settledSlots(): string[] {
    return [...this.entries.values()].flatMap((entry) => entry.state !== "pending" && entry.slot ? [entry.slot] : []);
  }

  /** Every entry still pending, oldest first. */
  pending(): JournalEntry[] {
    return [...this.entries.values()].filter((entry) => entry.state === "pending").sort((a, b) => a.at - b.at);
  }

  receipt(k: string, key: string): ActionReceipt {
    const entry = this.entries.get(k);
    if (!entry) return { key, state: "unknown" };
    return { key, state: entry.state, ...(entry.replyId ? { messageId: entry.replyId } : {}), ...(entry.error ? { error: entry.error } : {}) };
  }

  private save(): void {
    const cutoff = this.now() - JOURNAL_KEEP_MS;
    for (const [k, entry] of this.entries) if (entry.at < cutoff && entry.state !== "pending") this.entries.delete(k);
    // Over the cap the oldest settled entries go; a pending one is never dropped (it still has an outcome to come).
    for (const [k, entry] of this.entries) {
      if (this.entries.size <= JOURNAL_MAX) break;
      if (entry.state !== "pending") this.entries.delete(k);
    }
    if (!this.file) return;
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ v: 1, entries: [...this.entries.values()] }), { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, this.file);
  }
}
