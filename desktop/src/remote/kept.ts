// An answer botlingd gave, used again until botlingd says it changed (daemon-port.ts, docs/remote-v1.md "Kept reads").
import { z } from "zod";
import type { BotView } from "../contract";
import { guard } from "../contract/guard";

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

// What the agent reads of a bot's view. Loose: another build's extra fields stay. Numbers as `typeof` had them (any number).
const anyNumber = z.custom<number>((value) => typeof value === "number");
const ReadBot = z.looseObject({
  id: z.string(), name: z.string(), role: z.string(), avatar: z.string(), folder: z.string(), phase: z.string(),
  subagentRows: z.array(z.looseObject({ id: z.string(), title: z.string() })),
  working: z.boolean(), unread: anyNumber, approvals: anyNumber,
  problem: z.string().nullable(), job: z.string().nullable(),
});
const isReadBot = guard(ReadBot) as (value: unknown) => value is BotView;

/** A `bot.updated` body's view when it has what the agent reads of one (another build wrote it, unchecked); else null. */
export function botOfBody(body: unknown): BotView | null {
  const bot = (body as { bot?: unknown } | null)?.bot;
  return isReadBot(bot) ? bot : null;
}
