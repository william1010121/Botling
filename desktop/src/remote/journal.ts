// Remote v1 (docs/remote-v1.md): the host agent's record of device actions, so each action happens at most once.
// A device names every action with its own random key (one per tap, kept while it waits); a key seen before gets the
// first outcome back, never a second dispatch. Decisions (a choice, a question group) are also locked per line: once one
// key answered a line, every other key gets `already_answered`. The record is kept in journal.json (0600) so a restarted
// agent still knows what it did; an action it began but never heard back about stays `pending`, with the botlingd slot
// it went out on, and is never sent again by the agent (botlingd's outbox delivers that slot once).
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
  /** The botlingd slot it went out on (`slotKey`), once it did. */
  slot?: string;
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
      if (entry.k !== exceptK && entry.botId === botId && entry.messageId === messageId && entry.state !== "failed") return entry;
    }
    return null;
  }

  begin(entry: Omit<JournalEntry, "state" | "at">): JournalEntry {
    const record: JournalEntry = { ...entry, state: "pending", at: this.now() };
    this.entries.set(record.k, record);
    this.save();
    return record;
  }

  update(k: string, change: Partial<Pick<JournalEntry, "state" | "slot" | "replyId" | "error">>): void {
    const entry = this.entries.get(k);
    if (!entry) return;
    Object.assign(entry, change);
    this.save();
  }

  /** Entries still waiting on a botlingd slot. */
  pendingBySlot(slot: string): JournalEntry[] {
    return [...this.entries.values()].filter((entry) => entry.state === "pending" && entry.slot === slot);
  }

  receipt(k: string, key: string): ActionReceipt {
    const entry = this.entries.get(k);
    if (!entry) return { key, state: "unknown" };
    return { key, state: entry.state, ...(entry.replyId ? { messageId: entry.replyId } : {}), ...(entry.error ? { error: entry.error } : {}) };
  }

  private save(): void {
    const cutoff = this.now() - JOURNAL_KEEP_MS;
    for (const [k, entry] of this.entries) if (entry.at < cutoff && entry.state !== "pending") this.entries.delete(k);
    while (this.entries.size > JOURNAL_MAX) this.entries.delete(this.entries.keys().next().value!);
    if (!this.file) return;
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ v: 1, entries: [...this.entries.values()] }), { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, this.file);
  }
}
