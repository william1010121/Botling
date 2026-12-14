// R12: the primary's `PeerEntrySink` (R09) for satellite workers. Each bot's WorkerCore has its own
// `SatelliteWorkerAdapter` (core/worker-core/satellite.ts); this hands every satellite's `peer:` entries, its relinks and
// its removal to all of them. Each adapter follows only the runs (keys) it sent, to the satellite it sent them to.
//
// Seam (not wired yet, R19): the links are made by `SatelliteLinks.ensure` with this as their `sink`, and the
// registry's remove calls `gone(id)`.
import type { Entry } from "../../protocol";
import type { Db } from "../store";
import type { PeerEntrySink } from "./link";

/** What this sink needs of one bot's satellite adapter. */
export interface SatelliteRunFollower {
  /** `seq` / `hlc`: the entry's place in the stream, kept across a rotate (R16: an entry re-sent is not shown twice). */
  apply(satelliteId: string, entries: readonly (Pick<Entry, "kind" | "body"> & Partial<Pick<Entry, "seq" | "hlc">>)[]): void;
  /** R16: a satellite's state may have changed (its link, its removal): the rows showing it are drawn again. */
  stateChanged?(satelliteId: string): void;
  reconcile(satelliteId: string): Promise<void>;
  gone(satelliteId: string): void;
}

export class SatelliteRouting implements PeerEntrySink {
  private readonly followers = new Set<SatelliteRunFollower>();

  /** A bot's adapter follows its runs from now on; the answer removes it (the bot closed). */
  add(follower: SatelliteRunFollower): () => void {
    this.followers.add(follower);
    return () => { this.followers.delete(follower); };
  }

  /**
   * Inside the cursor's transaction (synchronous). A follower's throw (a run being taken up again) rolls the batch back,
   * so it is read again: no entry is acked before a follower took it (CS-13).
   */
  apply(_tx: Db, satelliteId: string, entries: readonly Entry[]): void {
    for (const follower of this.followers) follower.apply(satelliteId, entries);
  }

  reconcile(satelliteId: string, _why: "linked" | "reset"): void {
    for (const follower of this.followers) void follower.reconcile(satelliteId).catch(() => undefined);
  }

  /** The satellite was removed from the registry: its runs end `gone`, each with a report. */
  gone(satelliteId: string): void {
    for (const follower of this.followers) follower.gone(satelliteId);
    this.stateChanged(satelliteId);
  }

  /**
   * R16: a satellite's link changed state or it was removed: each follower draws the rows showing it again. A throw
   * goes to the caller (SatelliteLinks' listener and botlingd's `removed` both log it).
   */
  stateChanged(satelliteId: string): void {
    for (const follower of this.followers) follower.stateChanged?.(satelliteId);
  }
}
