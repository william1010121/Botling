// Workers started during an @ call-in share one reply back to the asking chat. The route survives a restart;
// it ends with the first report outcome, a visible reply to a worker's question, or expiry.

import { z } from "zod";

const savedRoute = z.object({
  requestId: z.string().min(1),
  caller: z.string().min(1),
  asked: z.string(),
  until: z.number(),
  by: z.literal("user").optional(),
});

/** A worker's request, asking chat, question and deadline. */
export type CallInWork = z.infer<typeof savedRoute>;
/** How long a delegated @ can wait for its answer. */
export const CALL_IN_WORK_MS = 3 * 24 * 60 * 60_000;

/** A turn's route back: the worker's and which news the turn is on (a run's report, or a note from a run at work). */
export interface CallInRelay extends CallInWork { workerId: string; news: "report" | "note" }

/** Where the routes are kept (the owner bot's settings). */
export interface CallInWorkStore { load(): unknown; save(work: Record<string, CallInWork>): void }

export class CallInWorkBook {
  private cache: Record<string, CallInWork> | null = null;

  constructor(private readonly store: CallInWorkStore, private readonly now: () => number = Date.now) {}

  /** The routes not expired, as saved. */
  private all(): Record<string, CallInWork> {
    if (!this.cache) {
      const saved = this.store.load();
      const now = this.now();
      // Routes saved before request IDs cannot tell whether their answer was already delivered.
      const entries = Object.entries(saved && typeof saved === "object" ? saved : {});
      this.cache = Object.fromEntries(entries.flatMap(([workerId, value]) => {
        const parsed = savedRoute.safeParse(value);
        return parsed.success && parsed.data.until > now ? [[workerId, parsed.data]] : [];
      }));
    }
    return this.cache;
  }

  /** Worker `workerId` was started in a call-in turn into `caller`'s chat, asked `asked` (`by`: "user" for the user's @): its news goes back there. */
  link(workerId: string, requestId: string, caller: string, asked: string, by?: "user") {
    const now = this.now();
    const work = Object.fromEntries(Object.entries(this.all()).filter(([, entry]) => entry.until > now));
    this.save({ ...work, [workerId]: { requestId, caller, asked, until: now + CALL_IN_WORK_MS, ...(by ? { by } : {}) } });
  }

  /** The route of a turn on `workerId`'s news now (undefined: none, or expired). */
  relay(workerId: string | null | undefined, news: CallInRelay["news"]): CallInRelay | undefined {
    const routes = this.all();
    if (!workerId || !Object.hasOwn(routes, workerId)) return undefined;
    const work = routes[workerId];
    return work && work.until > this.now() ? { ...work, workerId, news } : undefined;
  }

  /** Close the request for all its workers before making the reply visible in the asking chat. */
  close(requestId: string) {
    const routes = Object.entries(this.all());
    const remaining = routes.filter(([, route]) => route.requestId !== requestId);
    if (remaining.length !== routes.length) this.save(Object.fromEntries(remaining));
  }

  /** A queued turn may hold a route that an earlier reply already closed, or that a new @ replaced. */
  followUp(relay: CallInRelay, end: TurnEnd): CallInFollowUp {
    const current = this.relay(relay.workerId, relay.news);
    if (!current || current.requestId !== relay.requestId) return null;
    const reply = followUpOf(current, end, this.now());
    if (reply) this.close(current.requestId);
    return reply;
  }

  private save(work: Record<string, CallInWork>) {
    this.store.save(work);
    this.cache = work;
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
export function followUpOf(relay: Pick<CallInRelay, "news" | "until"> | undefined, end: TurnEnd, now: number): CallInFollowUp {
  if (!relay || relay.until <= now) return null;
  if (end.status === "done" && end.visible) return { kind: "reply" };
  if (relay.news !== "report") return null;
  const why = end.status === "stopped" ? "its turn was stopped" : end.status === "failed" ? `its turn failed${end.error ? `: ${end.error.split("\n")[0]!.slice(0, 200)}` : ""}` : "it said nothing";
  return { kind: "noReply", why };
}
