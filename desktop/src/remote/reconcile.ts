// Remote v1 (docs/remote-v1.md): the gateway's start-up step that ties the journal's pending actions to botlingd's
// outbox again (gateway.ts runs it once).
import type { DaemonPort, OutboxRecord } from "./gateway";
import type { Journal, JournalEntry } from "./journal";

export interface ReconcileHost {
  journal: Journal;
  daemon: DaemonPort;
  log?: (text: string) => void;
}

/**
 * Ties every pending journal entry to the outbox again (run once, before botlingd is reached, so no outcome can come in
 * meanwhile). Every slot any journal entry names is taken already, settled or not (an item the outbox still holds for
 * a settled entry is never given to another). Then, per pending entry:
 * - its slot, or an item moved from its slot, is in the outbox: that item (an outcome kept there is applied);
 * - it has a slot the outbox lost track of: an item moved more than once (`movedFrom` set) with its print, oldest first;
 * - it never got a slot (the agent stopped between its two writes): the oldest unclaimed item with its print that has
 *   no outcome and never moved (nothing could have answered it while the agent was down);
 * - none: without a slot it never reached the outbox (failed, nothing went out), unless an older unclaimed waiting item
 *   has its print (the clock went back?): then, as with a slot, an orphan (pending, unknown).
 * A print match only takes an item written after the entry began (`begin` comes before the outbox write; `createdAt`
 * stays across moves), so an item left from an action the journal has since dropped is never taken for a new one.
 * Nothing is marked done here unless the outbox itself kept that slot's outcome. Last, every item the outbox kept an
 * outcome for whose entry is settled already is released (the journal has its receipt), so it cannot outlive that entry.
 */
export function reconcile({ journal, daemon, log }: ReconcileHost): void {
  const records = [...daemon.restored()].sort((a, b) => a.createdAt - b.createdAt || a.n - b.n);
  const bySlot = new Map(records.map((record) => [record.slot, record]));
  const byMoved = new Map(records.filter((record) => record.movedFrom).map((record) => [record.movedFrom!, record]));
  // Taken: every slot an entry names, and an item moved from one of them.
  const claimed = new Set<string>(journal.slots());
  for (const record of records) if (record.movedFrom !== null && claimed.has(record.movedFrom)) claimed.add(record.slot);
  const released = new Set<string>();
  const apply = (entry: JournalEntry, record: OutboxRecord): void => {
    claimed.add(record.slot);
    if (entry.slot !== record.slot) journal.update(entry.k, { slot: record.slot });
    if (record.outcome && journal.settle(entry.k, record.outcome)) { released.add(record.slot); daemon.release(record.slot); }
    // An approval still waiting from before the restart is not sent now.
    else if (!record.outcome && entry.op === "approval.answer") daemon.abandon(record.slot);
  };
  const rest: JournalEntry[] = [];
  for (const entry of journal.pending()) {
    const record = entry.slot ? bySlot.get(entry.slot) ?? byMoved.get(entry.slot) : undefined;
    if (record) apply(entry, record);
    else rest.push(entry);
  }
  for (const entry of rest) {
    const fits = (candidate: OutboxRecord): boolean => !claimed.has(candidate.slot) && candidate.print === entry.print && candidate.createdAt >= entry.at;
    const record = !entry.print ? undefined
      : entry.slot ? records.find((candidate) => fits(candidate) && candidate.movedFrom !== null)
        : records.find((candidate) => fits(candidate) && candidate.movedFrom === null && candidate.outcome === null);
    if (record) apply(entry, record);
    else if (!entry.slot && entry.print
      && records.some((candidate) => !claimed.has(candidate.slot) && candidate.print === entry.print && candidate.movedFrom === null && candidate.outcome === null)) {
      // An unclaimed waiting item with its print, only written "before" the entry began: the clock went back, or it is
      // left from an action the journal dropped. Which one is not known, so never "not sent" (its words would go back
      // to the draft and be sent twice): unknown (pending), and the line is not held.
      if (!entry.orphan) {
        journal.update(entry.k, { orphan: true });
        log?.(`remote: ${entry.k.split(":")[0]} action ${entry.op} has no slot and only an older outbox item matches it; its outcome is unknown`);
      }
    } else if (!entry.slot) journal.settle(entry.k, { state: "failed", error: { code: "unavailable", message: "Not sent: the host agent stopped before it was stored." } });
    else if (!entry.orphan) {
      journal.update(entry.k, { orphan: true });
      log?.(`remote: ${entry.k.split(":")[0]} action ${entry.op} on slot ${entry.slot} is no longer in the outbox; its outcome is unknown`);
    }
  }
  const settled = new Set(journal.settledSlots());
  for (const record of records) {
    if (released.has(record.slot) || !record.outcome) continue;
    if (settled.has(record.slot) || (record.movedFrom !== null && settled.has(record.movedFrom))) daemon.release(record.slot);
  }
}
