// An answer botlingd gave, used again until botlingd says it changed (daemon-port.ts, docs/remote-v1.md "Kept reads").
import type { BotView } from "../contract";

/** How long a kept answer is used at most: what botlingd changes without telling is read again after this. */
export const KEPT_MS = 60_000;

export class Kept<T> {
  private value: T | undefined;
  private until = 0;
  private changes = 0;

  constructor(private readonly ms: number) {}

  get(): T | undefined { return Date.now() < this.until ? this.value : undefined; }

  /** Taken before a read and given to `put`: an answer that a change overtook is not kept. */
  mark(): number { return this.changes; }

  put(value: T, since: number): void {
    if (since !== this.changes) return;
    this.value = value;
    this.until = Date.now() + this.ms;
  }

  /** Brings the kept value up to a change botlingd sent (its age stays that of the read); undefined drops it. */
  patch(next: (value: T) => T | undefined): void {
    this.changes++;
    if (this.value !== undefined) this.value = next(this.value);
  }

  drop(): void {
    this.changes++;
    this.value = undefined;
  }
}

/**
 * The list with one bot's new view in its place; undefined (read the whole list again) for a bot it does not have, whose
 * place is botlingd's to say. The other bots stay the same objects, so a reader can tell what changed by identity.
 */
export function withBot(bots: BotView[], bot: BotView): BotView[] | undefined {
  const at = bots.findIndex((item) => item.id === bot.id);
  if (at < 0) return undefined;
  const next = bots.slice();
  next[at] = bot;
  return next;
}

/** A `bot.updated` body's view when it has what the agent reads of one (another build wrote it, unchecked); else null. */
export function botOfBody(body: unknown): BotView | null {
  const bot = (body as { bot?: unknown } | null)?.bot as Record<string, unknown> | null | undefined;
  if (!bot || typeof bot !== "object") return null;
  const words = ["id", "name", "role", "avatar", "folder", "phase"].every((key) => typeof bot[key] === "string");
  const rows = Array.isArray(bot.subagentRows) && bot.subagentRows.every((row) => !!row && typeof row === "object"
    && typeof (row as Record<string, unknown>).id === "string" && typeof (row as Record<string, unknown>).title === "string");
  const rest = typeof bot.working === "boolean" && typeof bot.unread === "number" && typeof bot.approvals === "number"
    && (bot.problem === null || typeof bot.problem === "string") && (bot.job === null || typeof bot.job === "string");
  return words && rows && rest ? bot as unknown as BotView : null;
}
