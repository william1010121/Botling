// R16: satellite workers' host badges for one bot member. A worker on a satellite shows where it runs (`<machine>/
// <folder>`) on its row, its receipt (the `subagent` step) and its own view, with `offline` / `gone` read now from the
// satellites' source (worker-core/satellite.ts `satelliteHostOf`). When a satellite's link changes state, the rows and
// the runs under way of that satellite whose badge reads differently are drawn again: only the badge changes, the text
// already shown stays (CS-14).
import type { SatelliteHostView } from "../../contract";
import { Satellites, type WorkerLedgerRecord } from "../worker-core";
import type { SatelliteWorkersSource } from "../worker-core/satellite";
import type { SubagentRecord } from "../subagents";

/** What the badges read of their bot member (S4: exactly these). */
export interface SatelliteBadgesHost {
  /** Its workers' ledger records now (BotWorkers.workerViews). */
  workerViews(): ReadonlyMap<string, WorkerLedgerRecord>;
  /** The satellites' source botlingd gives (absent: this process follows no satellite). */
  source(): Pick<SatelliteWorkersSource, "state"> | undefined;
  subagent(id: string): SubagentRecord | undefined;
  /** Draws a run under way again: its row, its view and its receipt (BotWorkers.subagentChanged). */
  redraw(subagent: SubagentRecord): void;
  /** The rows changed (one push, compared with the last). */
  rowsChanged(): void;
}

export class SatelliteBadges {
  /** The badge state each satellite worker was last drawn again with. */
  private readonly shown = new Map<string, SatelliteHostView["state"]>();

  constructor(private readonly host: SatelliteBadgesHost) {}

  /** A worker's host badge, or undefined for a worker on this machine. No source: not linked, so `offline`. */
  of(id: string): SatelliteHostView | undefined {
    const source = this.host.source();
    return Satellites.hostOf(this.host.workerViews().get(id), (satelliteId) => source?.state(satelliteId) ?? "offline");
  }

  /**
   * A satellite's link changed state, or it was removed: its workers whose badge reads differently now are drawn again
   * (the rows; a run under way's view and receipt too). An ended run's receipt further up the chat shows `gone` at its
   * next redraw (CS-19: it is not redrawn now).
   */
  changed(satelliteId: string): void {
    let any = false;
    for (const record of this.host.workerViews().values()) {
      if (Satellites.refOf(record)?.id !== satelliteId) continue;
      const badge = this.of(record.id);
      if (!badge || this.shown.get(record.id) === badge.state) continue;
      this.shown.set(record.id, badge.state);
      any = true;
      const subagent = record.status === "running" ? this.host.subagent(record.id) : undefined;
      if (subagent) this.host.redraw(subagent);
    }
    if (any) this.host.rowsChanged();
  }
}
