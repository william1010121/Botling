// The primary's satellites as `welcome.servers` entries and `server:<id>` rows of its own `srv:` table (design P, card
// R15). Display data only: nothing reads authority from an entry or a row (what a satellite may do comes from the
// registry, the link's offers and the satellite itself).
//
// Rules this file holds:
// - While the experimental switch is off there is no satellite entry at all: `entries()` is empty and every
//   `server:` row is deleted (a tombstone, not an omission: CS-19, an omitted row means "unchanged").
// - State of an entry (ServerState, docs/remote-server-ssh.md "welcome.servers with several entries"):
//   `live`  — its link is welcomed now (`since` = when that session was welcomed);
//   `stale` — not linked now: never linked yet, connecting, waiting to retry, or no link made (`since` = the last time
//             it was welcomed, null if never);
//   `gone`  — removed from the registry (`since` = removedAt), a corrupt registry row, or a link that stopped for good
//             (not a satellite, token refused, incompatible, diverged, store): failing setup (`since` null; the row
//             says which in `stopped`, so a window can offer the remedy: `diverged` is a retry).
// - `welcome` lists this machine and the satellites not removed (at most 63, so at most 64 entries); a removed one is
//   only a `gone` row, so a window that saw it live learns it went away.
// - A state change after attach is a `server:<id>` row (a whole entry every time, never a partial one), written when a
//   link's status changes, after a registry command, and on a poll (the switch is a setting with no change event).
//   The plan is made on the reader first (nothing to write: no write transaction) and made again inside the write
//   transaction (CS-02).
// - A name is one clean line: registry text, control characters escaped (L-004).
import type { WelcomeServer } from "../../protocol/messages";
import { ServerId } from "../../protocol/ids";
import { ServerRow } from "../../protocol/table-rows";
import { peerCleanLine } from "../peer/dispatch";
import { deleteRow, putRow, readRowBody } from "../replica/tables";
import type { Db } from "../store";
import type { PeerLinkStatus, SatelliteLinks } from "./link";
import type { Satellite, SatelliteRegistry } from "./registry";
import { MAX_SATELLITES } from "./registry";

export const SERVER_ROW_PREFIX = "server:";
/** How often the rows are checked against the registry and the switch (a setting has no change event). */
export const SERVERS_POLL_MS = 5_000;
/** Code points kept of a satellite name (100 code points stay within the 200 UTF-16 units of `WelcomeServer.name`). */
const NAME_MAX = 100;

export interface SatelliteServersHost {
  readonly registry: Pick<SatelliteRegistry, "list" | "all" | "switchOn">;
  readonly links: Pick<SatelliteLinks, "statuses" | "onChange">;
  /** Runs `command` in one server.db write transaction (the store's writer). */
  submit<T>(command: (tx: Db) => T): Promise<T>;
  /** A read connection on server.db (called each time). */
  reader(): Db;
  /** This server's own table stream, `srv:<self>`. */
  readonly ownStream: string;
  /** Rows were written: tell the own-table feed (`TableFeeds.notify`). */
  rowsWritten(): void;
  log(line: string): void;
  pollMs?: number;
}

/** The `server:<id>` row a satellite shows as, or null when its id cannot name a server (a corrupt row). */
export function satelliteRow(satellite: Satellite, status: PeerLinkStatus | undefined): ServerRow | null {
  if (!ServerId.safeParse(satellite.id).success) return null;
  const name = nameOf(satellite);
  const row = (state: ServerRow["state"], since: number | null): ServerRow => ({ id: satellite.id, name, state, since: sinceOf(since) });
  if (satellite.state === "gone") return row("gone", satellite.removedAt);
  if (satellite.corrupt) return row("gone", null);
  const link = status?.state;
  if (link?.kind === "stopped") return { ...row("gone", null), stopped: link.reason };
  if (link?.kind === "live") return row("live", link.since);
  return row("stale", status?.linkedAt ?? null);
}

/** The `welcome.servers` entry of a satellite (its row without `stopped`: welcome entries are strict). */
export function satelliteEntry(satellite: Satellite, status: PeerLinkStatus | undefined): WelcomeServer | null {
  const found = satelliteRow(satellite, status);
  if (!found) return null;
  return { id: found.id, name: found.name, state: found.state, since: found.since };
}

function nameOf(satellite: Satellite): string {
  for (const raw of [satellite.name, satellite.alias, satellite.id]) {
    const line = typeof raw === "string" ? peerCleanLine(raw.trim(), NAME_MAX) : "";
    if (line !== "") return line;
  }
  return "satellite";
}

const sinceOf = (value: number | null | undefined): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);

interface Plan {
  readonly put: readonly [key: string, body: ServerRow][];
  readonly drop: readonly string[];
}

export class SatelliteServers {
  private chain: Promise<unknown> = Promise.resolve();
  private poll: ReturnType<typeof setInterval> | null = null;
  private unwatch: (() => void) | null = null;
  private closed = false;

  constructor(private readonly host: SatelliteServersHost) {}

  /** The satellites for a `welcome` (this machine not included): none while the switch is off; never throws. */
  entries(): WelcomeServer[] {
    try {
      if (!this.host.registry.switchOn()) return [];
      const statuses = this.statusById();
      const out: WelcomeServer[] = [];
      for (const satellite of this.host.registry.list()) {
        const entry = satelliteEntry(satellite, statuses.get(satellite.id));
        if (entry) out.push(entry);
        if (out.length >= MAX_SATELLITES) break;
      }
      return out;
    } catch (error) {
      this.host.log(`satellite servers: ${peerCleanLine(error instanceof Error ? error.message : String(error))}`);
      return [];
    }
  }

  /** Starts the poll and follows link status changes. */
  start(): void {
    if (this.closed || this.poll) return;
    this.unwatch = this.host.links.onChange(() => { void this.sync(); });
    this.poll = setInterval(() => { void this.sync(); }, this.host.pollMs ?? SERVERS_POLL_MS);
    this.poll.unref?.();
    void this.sync();
  }

  close(): void {
    this.closed = true;
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    this.unwatch?.();
    this.unwatch = null;
  }

  /** Brings the `server:` rows in line with the registry, the links and the switch; resolves to the rows written. */
  sync(): Promise<number> {
    const run = this.chain.then(() => this.syncNow(), () => this.syncNow());
    this.chain = run.catch(() => undefined);
    return run.catch((error: unknown) => {
      this.host.log(`satellite servers: ${peerCleanLine(error instanceof Error ? error.message : String(error))}`);
      return 0;
    });
  }

  private async syncNow(): Promise<number> {
    if (this.closed) return 0;
    const first = this.plan(this.host.reader());
    if (first.put.length === 0 && first.drop.length === 0) return 0;
    // CS-02: the write transaction makes the plan again (the switch, the registry and the links as they are now).
    const written = await this.host.submit((tx) => {
      const plan = this.plan(tx);
      let count = 0;
      for (const [key, body] of plan.put) if (putRow(tx, this.host.ownStream, key, body) !== null) count += 1;
      for (const key of plan.drop) if (deleteRow(tx, this.host.ownStream, key, Date.now()) !== null) count += 1;
      return count;
    });
    if (written > 0) this.host.rowsWritten();
    return written;
  }

  /** What to write on `db`: rows whose entry differs from the stored one, and live rows with no entry now. */
  private plan(db: Db): Plan {
    const stored = new Map<string, unknown>();
    const rows = db.prepare("SELECT key FROM rows WHERE stream = ? AND deleted = 0 AND substr(key, 1, ?) = ?")
      .all(this.host.ownStream, SERVER_ROW_PREFIX.length, SERVER_ROW_PREFIX);
    for (const row of rows) {
      const key = String(row.key);
      stored.set(key, readRowBody(db, this.host.ownStream, key));
    }
    const want = new Map<string, ServerRow>();
    if (this.host.registry.switchOn()) {
      const statuses = this.statusById();
      for (const satellite of this.host.registry.all(db)) {
        const row = satelliteRow(satellite, statuses.get(satellite.id));
        if (row) want.set(`${SERVER_ROW_PREFIX}${row.id}`, row);
      }
    }
    const put: [string, ServerRow][] = [];
    for (const [key, entry] of want) {
      const body = stored.has(key) ? ServerRow.safeParse(stored.get(key)) : null;
      if (!body?.success || !sameEntry(body.data, entry)) put.push([key, entry]);
    }
    const drop = [...stored.keys()].filter((key) => !want.has(key));
    return { put, drop };
  }

  private statusById(): Map<string, PeerLinkStatus> {
    const byId = new Map<string, PeerLinkStatus>();
    for (const status of this.host.links.statuses()) byId.set(status.satelliteId, status);
    return byId;
  }
}

function sameEntry(a: ServerRow, b: ServerRow): boolean {
  return a.id === b.id && a.name === b.name && a.state === b.state && a.since === b.since && a.stopped === b.stopped;
}
