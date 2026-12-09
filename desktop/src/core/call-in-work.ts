// A bot's @ waits for all delegated workers and returns one terminal outcome. User @ routes keep
// their original lifetime and keep copying replies, without waking the asking chat's bot.

import { z } from "zod";

const savedRoute = z.object({
  requestId: z.string().min(1).optional(),
  reportTurn: z.string().min(1).optional(),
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
        return parsed.success && (parsed.data.by === "user" || parsed.data.requestId) && (parsed.data.until > now || parsed.data.reportTurn) ? [[workerId, parsed.data]] : [];
      }));
    }
    return this.cache;
  }

  /** Worker `workerId` was started in a call-in turn into `caller`'s chat, asked `asked` (`by`: "user" for the user's @): its news goes back there. */
  link(workerId: string, requestId: string, caller: string, asked: string, by?: "user") {
    const now = this.now();
    const work = Object.fromEntries(Object.entries(this.all()).filter(([, entry]) => entry.until > now || entry.reportTurn));
    this.save({ ...work, [workerId]: { requestId, caller, asked, until: now + CALL_IN_WORK_MS, ...(by ? { by } : {}) } });
  }

  /** The route of a turn on `workerId`'s news now (undefined: none, or expired). */
  relay(workerId: string | null | undefined, news: CallInRelay["news"]): CallInRelay | undefined {
    const routes = this.all();
    if (!workerId || !Object.hasOwn(routes, workerId)) return undefined;
    const work = routes[workerId];
    return work && (work.until > this.now() || work.reportTurn) ? { ...work, workerId, news } : undefined;
  }

  /** A report handed to the coordinator can outlive its in-memory turn. */
  attach(workerId: string | null | undefined, news: CallInRelay["news"], turnId: string): CallInRelay | undefined {
    const route = this.relay(workerId, news);
    if (!route || route.by) return route;
    if (news !== "report" || route.reportTurn) return undefined;
    const { workerId: id, news: _, ...work } = route;
    this.save({ ...this.all(), [id]: { ...work, reportTurn: turnId } });
    return { ...route, reportTurn: turnId };
  }

  pendingReports(): CallInRelay[] {
    return Object.entries(this.all()).flatMap(([workerId, work]) =>
      work.reportTurn && !work.by ? [{ ...work, workerId, news: "report" as const }] : []);
  }

  /** Close a failed call-in, or a request whose final answer was posted. */
  close(requestId: string) {
    const routes = Object.entries(this.all());
    const remaining = routes.filter(([, route]) => route.requestId !== requestId);
    if (remaining.length !== routes.length) this.save(Object.fromEntries(remaining));
  }

  /** Preserve a running worker's original request when a separate call-in sends it a follow-up. */
  continues(workerId: string, inherited: CallInRelay): boolean {
    if (inherited.by || !inherited.requestId) return false;
    const parent = this.relay(inherited.workerId, "report");
    if (!parent || parent.requestId !== inherited.requestId || parent.reportTurn !== inherited.reportTurn) return false;
    const worker = this.relay(workerId, "report");
    if (worker && worker.requestId !== inherited.requestId) return false;
    this.link(workerId, inherited.requestId, inherited.caller, inherited.asked);
    return true;
  }

  /** A stale callback cannot close a newer run. Wait for any other workers of this request before posting. */
  followUp(relay: CallInRelay, end: TurnEnd, deliver: (reply: NonNullable<CallInFollowUp>) => boolean) {
    const current = this.relay(relay.workerId, relay.news);
    if (!current || current.requestId !== relay.requestId || current.reportTurn !== relay.reportTurn) return;
    if (!current.by && current.news !== "report") return;
    const reply = followUpOf(current, end, this.now());
    if (!reply) return;
    if (current.by) { deliver(reply); return; }
    const routes = Object.entries(this.all());
    if (routes.some(([id, sibling]) => id !== current.workerId && sibling.requestId === current.requestId)) {
      this.save(Object.fromEntries(routes.filter(([id]) => id !== current.workerId)));
      return;
    }
    if (deliver(reply) && current.requestId) this.close(current.requestId);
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
export function followUpOf(relay: Pick<CallInRelay, "news" | "until" | "reportTurn"> | undefined, end: TurnEnd, now: number): CallInFollowUp {
  if (!relay || (!relay.reportTurn && relay.until <= now)) return null;
  if (end.status === "done" && end.visible) return { kind: "reply" };
  if (relay.news !== "report") return null;
  const why = end.status === "stopped" ? "its turn was stopped" : end.status === "failed" ? `its turn failed${end.error ? `: ${end.error.split("\n")[0]!.slice(0, 200)}` : ""}` : "it said nothing";
  return { kind: "noReply", why };
}
