// Follow-up routes are kept in the bot's settings across restarts. A bot's @ follows the worker run it started.
// A user's @ follows the worker as before: replies are shown in that chat without waking its bot.
import { z } from "zod";

const callInWork = z.object({
  caller: z.string(),
  asked: z.string(),
  /** A bot's @: the @ line's id in the asking chat (routes saved before it have none). */
  mention: z.string().optional(),
  until: z.number(),
  by: z.literal("user").optional(),
  run: z.number().int().positive().optional(),
}).refine((work) => work.by === "user" || work.run !== undefined);

/** The chat, its request, and the deadline. Bot-originated routes also record the run. */
export type CallInWork = z.infer<typeof callInWork>;
export const CALL_IN_WORK_MS = 3 * 24 * 60 * 60_000;

/** A turn's route back on a worker's report or note. */
export interface CallInRelay extends CallInWork { workerId: string; news: "report" | "note" }

/** Where the routes are kept (the owner bot's settings). */
export interface CallInWorkStore { load(): unknown; save(work: Record<string, CallInWork>): void }

export class CallInWorkBook {
  private cache: Record<string, CallInWork> | null = null;

  constructor(private readonly store: CallInWorkStore, private readonly now: () => number = Date.now) {}

  /** The routes not expired, as saved. */
  private all(): Record<string, CallInWork> {
    if (!this.cache) {
      const saved = z.record(z.string(), z.unknown()).safeParse(this.store.load());
      const now = this.now();
      this.cache = Object.fromEntries(Object.entries(saved.data ?? {}).flatMap(([id, value]) => {
        const entry = callInWork.safeParse(value);
        return entry.success && entry.data.until > now ? [[id, entry.data]] : [];
      }));
    }
    return this.cache;
  }

  /** Worker `workerId` was started in a call-in turn into `caller`'s chat, asked `asked` (`by`: "user" for the user's @): its news goes back there. */
  link(workerId: string, caller: string, asked: string, by?: "user", run?: number, mention?: string) {
    if (!by && run === undefined) return;
    const now = this.now();
    const active = Object.fromEntries(Object.entries(this.all()).filter(([, entry]) => entry.until > now));
    this.cache = { ...active, [workerId]: { caller, asked, ...(mention ? { mention } : {}), until: now + CALL_IN_WORK_MS, ...(by ? { by } : { run }) } };
    this.store.save(this.cache);
  }

  /** Carry an outstanding bot route to the new run of an interrupted worker. */
  continueInterrupted(workerId: string, interruptedRun: number, run: number) {
    const relay = this.relay(workerId, "report", interruptedRun);
    if (!relay || relay.by) return;
    const { caller, asked, mention, until } = relay;
    const routes = { ...this.all(), [workerId]: { caller, asked, ...(mention ? { mention } : {}), until, run } };
    this.store.save(routes);
    this.cache = routes;
  }

  /** The route of a turn on `workerId`'s news now (undefined: none, or expired). */
  relay(workerId: string | null | undefined, news: CallInRelay["news"], run?: number): CallInRelay | undefined {
    const routes = this.all();
    if (!workerId || !Object.hasOwn(routes, workerId)) return;
    const work = routes[workerId]!;
    if (work.until <= this.now() || (!work.by && work.run !== run)) return;
    return { ...work, workerId, news };
  }

  private stillBound(relay: CallInRelay): boolean {
    const current = this.relay(relay.workerId, relay.news, relay.run);
    return !!current && current.by === relay.by;
  }

  /** After sending a report follow-up, unlink only the run that sent it. */
  finishReport(relay: CallInRelay) {
    if (relay.by || relay.news !== "report" || !this.stillBound(relay)) return;
    const routes = this.all();
    delete routes[relay.workerId];
    this.store.save(routes);
  }

  /** What the asking bot is told as a turn with route `relay` ends (null: nothing). */
  followUp(relay: CallInRelay | undefined, end: TurnEnd): CallInFollowUp {
    if (relay && !relay.by && !this.stillBound(relay)) return null;
    return followUpOf(relay, end, this.now());
  }
}

/** How a turn ended: its status, whether it showed anything, and its error. */
export interface TurnEnd { status: "done" | "failed" | "stopped"; visible: boolean; error?: string | null }

/** The asking bot gets the turn's reply, or word that it ended without one (`why`). */
export type CallInFollowUp = { kind: "reply" } | { kind: "noReply"; why: string } | null;

/**
 * What the asking bot is told as the turn with route `relay` ends at `now`: its reply when it ended with words; for a
 * turn on a run's report, word that it ended without an answer otherwise (the asking bot must hear the run ended); a
 * turn on a note that says nothing, or a route that expired, tells nothing.
 */
export function followUpOf(relay: Pick<CallInRelay, "until" | "news"> | undefined, end: TurnEnd, now: number): CallInFollowUp {
  if (!relay || relay.until <= now) return null;
  if (end.status === "done" && end.visible) return { kind: "reply" };
  if (relay.news !== "report") return null;
  const why = end.status === "stopped" ? "its turn was stopped" : end.status === "failed" ? `its turn failed${end.error ? `: ${end.error.split("\n")[0]!.slice(0, 200)}` : ""}` : "it said nothing";
  return { kind: "noReply", why };
}
