// R12-wire: R12's satellite workers in the running botlingd (design P phase 1: workers only, Claude heads only, no
// approval cards, behind `experimentalSatellites`). Three pieces:
//
// - `SatelliteWorkersBridge`: the core's `SatelliteWorkersSource` (S4, core/worker-core/satellite.ts). Made before the
//   core (the bots' worker cores ask it while they are built); the satellites' registry, links and setup runs are
//   attached once `./index` is loaded (lazily, botlingd-start). Before that every satellite reads `offline` (never
//   `gone`: a run is never ended on a registry it could not read), no place is offered, and a request loads them first.
// - `SatelliteRouting` (routing.ts) as the links' `PeerEntrySink`: every bot's adapter follows it. With no adapter at
//   all a batch is refused (thrown: rolled back, read again later), never acked unread.
// - `satellitePeerLink`: R09's `PeerLink` over the satellite's supervisor (R-wire's `peerLink` seam), dialing the socket
//   and reading `peer.token` of R08's fixed layout (`$HOME/.botling/botlingd.sock`, `$HOME/.botling/peer.token`; $HOME
//   read over the master once per link).
//
// Guards (CS-02: each read at the moment it is asked, never cached): `state` reads the registry and the link now;
// `place` only offers a satellite that is set up, not corrupt, linked live and offers the folder by its label in its
// last welcome; `request` refuses (`offline`) unless the satellite is registered and its link is there now.
import type { ZodType } from "zod";
import type { Command } from "../../contract";
import type { Entry } from "../../protocol";
import {
  PLACES_MAX, SATELLITE_ADAPTER, satelliteRefOf,
  type SatelliteCoreHost, type SatellitePlace, type SatellitePlaceView, type SatelliteState, type SatelliteWorkerAdapter, type SatelliteWorkersSource,
} from "../../core/worker-core/satellite";
import type { Db } from "../store";
import { peerCleanLine } from "../peer/clean-line";
import { PeerLink, PeerLinkError, sshPeerConnector, type PeerConnector, type PeerEntrySink, type PeerRemotePaths, type PeerTransport } from "./link";
import type { PeerCursorStore } from "./peer-cursors";
import type { Satellite, SatelliteRegistry } from "./registry";
import { SatelliteRouting } from "./routing";
import { sh, type SshTransport } from "./ssh";
import type { SshSupervisor } from "./supervisor";

/** What the bridge reads of the loaded satellites (index.ts `SatelliteCommands`). */
export interface SatelliteWorkersParts {
  readonly registry: Pick<SatelliteRegistry, "resolve" | "list">;
  readonly links: {
    get(satelliteId: string): Pick<PeerLink, "status" | "request"> | undefined;
    /** R16: told a satellite's id when its link's status changes (SatelliteLinks.onChange); absent: no redraws. */
    onChange?(listener: (satelliteId: string) => void): () => void;
  };
  readonly setupRuns: { handoffRefusal(satelliteId: string): string | null };
}

export interface SatelliteWorkersBridgeOptions {
  serverId: string;
  log: (line: string) => void;
}

const NOT_YET = "Other machines are not reachable yet.";
/** Ledger states of a run that may still be at work on the satellite. */
const LEDGER_OPEN: ReadonlySet<string> = new Set(["new", "running", "interrupted", "stopped"]);

/**
 * A routing that takes no `peer.*` entry before `open()` (botlingd-start, once the core's bots are up and each adapter
 * ran `bind`): an adapter skips a key it does not follow, and a skipped entry is acked, so a batch read before then
 * would lose a report (CS-13). Thrown: the link rolls the batch back and reads it again later.
 */
class GatedRouting extends SatelliteRouting {
  opened = false;
  override apply(tx: Db, satelliteId: string, entries: readonly Entry[]): void {
    if (!this.opened && entries.some((entry) => entry.kind.startsWith("peer."))) {
      throw new Error("the bots' satellite runs are not taken up yet; these entries are read again later");
    }
    super.apply(tx, satelliteId, entries);
  }
  override reconcile(satelliteId: string, why: "linked" | "reset"): void {
    if (this.opened) super.reconcile(satelliteId, why);
  }
}

export class SatelliteWorkersBridge implements SatelliteWorkersSource {
  /** The links' sink (`SatelliteWiring.sink`): each bot's adapter follows it. */
  readonly routing: SatelliteRouting = new GatedRouting();
  private parts: SatelliteWorkersParts | null = null;
  /** Every bound bot core (follow), for `ledgerRows`. */
  private readonly cores = new Set<Pick<SatelliteCoreHost, "all">>();
  /** Loads the satellites (botlingd-start's lazy `loadSatellites`, set once it exists); a request waits for it. */
  private load: (() => Promise<SatelliteWorkersParts>) | null = null;

  constructor(private readonly options: SatelliteWorkersBridgeOptions) {}

  /**
   * The satellites were loaded (botlingd-start): states, places and links are read from them from now on. R16: a link's
   * status change is told to the bots' adapters, which draw their rows of that satellite again (offline / live).
   */
  attach(parts: SatelliteWorkersParts): void {
    this.unwatch?.();
    this.parts = parts;
    this.unwatch = parts.links.onChange?.((satelliteId) => this.routing.stateChanged(satelliteId)) ?? null;
  }
  private unwatch: (() => void) | null = null;

  /**
   * Every bot that had worker runs is up and its adapter bound (botlingd-start, after the core's activation): entries
   * are taken from now on, and the links already up are checked by key.
   */
  open(): void {
    const routing = this.routing as GatedRouting;
    if (routing.opened) return;
    routing.opened = true;
    for (const id of this.linked()) routing.reconcile(id, "linked");
  }

  private linked(): string[] {
    const parts = this.parts;
    if (!parts) return [];
    return parts.registry.list().filter((satellite) => parts.links.get(satellite.id)?.status().state.kind === "live").map((satellite) => satellite.id);
  }

  /** How a request loads the satellites when none were attached yet. */
  loader(load: () => Promise<SatelliteWorkersParts>): void { this.load = load; }

  follow(adapter: SatelliteWorkerAdapter, core: Pick<SatelliteCoreHost, "all">): () => void {
    const stop = this.routing.add(adapter);
    this.cores.add(core);
    return () => { stop(); this.cores.delete(core); };
  }

  /**
   * R-ship's `ledgerRows` (setup-runner `workersRunningSeam`, asked before an upgrade restart): the bots' runs on this
   * satellite that may still be at work there (new, running, interrupted, or stopped with a cancel maybe unanswered).
   * Null (unknown: the restart waits) before `open()` (not every bot's core is bound) and on any throw (fail closed).
   */
  ledgerRows(satelliteId: string): number | null {
    if (!(this.routing as GatedRouting).opened) return null;
    try {
      let rows = 0;
      for (const core of this.cores) {
        for (const r of core.all()) if (r.adapter === SATELLITE_ADAPTER && satelliteRefOf(r)?.id === satelliteId && LEDGER_OPEN.has(r.status)) rows += 1;
      }
      return rows;
    } catch {
      return null;
    }
  }

  /** A satellite was removed from the registry: its runs end `gone`, each with a report (R12 `gone`). */
  removed(satelliteId: string): void { this.routing.gone(satelliteId); }

  serverId(): string { return this.options.serverId; }

  state(satelliteId: string): SatelliteState {
    const parts = this.parts;
    if (!parts) return "offline";
    const satellite = parts.registry.resolve(satelliteId);
    if (!satellite || satellite.state === "gone") return "gone";
    if (satellite.corrupt || satellite.state !== "ready") return "offline";
    return parts.links.get(satelliteId)?.status().state.kind === "live" ? "live" : "offline";
  }

  place(host: string): SatellitePlace | { error: string } {
    const parts = this.parts;
    if (!parts) return { error: NOT_YET };
    const at = host.indexOf("/");
    const name = at > 0 ? host.slice(0, at).trim() : "";
    const label = at > 0 ? host.slice(at + 1).trim() : "";
    const shown = peerCleanLine(host, 200);
    if (!name || !label) return { error: `host must be "<machine>/<folder>"; "${shown}" is not.` };
    const satellites = parts.registry.list().filter((satellite) => satellite.state !== "gone" && !satellite.corrupt && satellite.name === name);
    if (satellites.length !== 1) return { error: `No machine named "${peerCleanLine(name, 200)}" takes workers here.` };
    const satellite = satellites[0]!;
    if (satellite.state !== "ready") return { error: `${peerCleanLine(name, 200)} is not set up yet.` };
    const status = parts.links.get(satellite.id)?.status();
    if (!status || status.state.kind !== "live") return { error: `${peerCleanLine(name, 200)} is not connected now.` };
    const folders = status.offers.folders.filter((folder) => folder.label === label);
    if (folders.length !== 1) return { error: `${shown} is not a folder ${peerCleanLine(name, 200)} offers.` };
    return { satelliteId: satellite.id, folder: folders[0]!.id, engines: [...status.offers.engines] };
  }

  /**
   * R13 (`app_list_models` `places`): each folder the live links offer now, named as `place()` takes it, and listed only
   * when `place()` accepts that very name for that very folder, so the list and the refusal agree (a duplicate machine
   * name or folder label, or a name that is not one clean line, is left out: `place()` could not pick it). At most
   * PLACES_MAX; the path is one clean line of at most 300 characters (shown, never used to route).
   */
  places(): SatellitePlaceView[] {
    const parts = this.parts;
    if (!parts) return [];
    const out: SatellitePlaceView[] = [];
    for (const satellite of parts.registry.list()) {
      if (satellite.state !== "ready" || satellite.corrupt) continue;
      const status = parts.links.get(satellite.id)?.status();
      if (!status || status.state.kind !== "live") continue;
      for (const folder of status.offers.folders) {
        const place = `${satellite.name}/${folder.label}`;
        if (place !== peerCleanLine(place, 200) || place !== place.trim()) continue;
        const found = this.place(place);
        if ("error" in found || found.satelliteId !== satellite.id || found.folder !== folder.id) continue;
        out.push({ place, path: peerCleanLine(folder.path, 300), engines: [...found.engines] });
        if (out.length >= PLACES_MAX) return out;
      }
    }
    return out;
  }

  setupRefusal(satelliteId: string): string | undefined {
    return this.parts?.setupRuns.handoffRefusal(satelliteId) ?? undefined;
  }

  async request<T>(satelliteId: string, cmd: Command, result: ZodType<T>): Promise<T> {
    const parts = this.parts ?? await (this.load?.() ?? Promise.resolve(null)).catch(() => null);
    if (!parts) throw new PeerLinkError("offline", NOT_YET);
    // Read after the await (CS-02): the satellite may have been removed meanwhile.
    const satellite = parts.registry.resolve(satelliteId);
    if (!satellite || satellite.state === "gone") throw new PeerLinkError("refused", "This satellite was removed.");
    const link = parts.links.get(satelliteId);
    if (!link) throw new PeerLinkError("offline", "This satellite is not linked now.");
    return link.request(cmd, result);
  }

  log(line: string): void { this.options.log(line); }
}

/** `$HOME` as R08's platform probe reads it: absolute, no "..", one line. */
export function parseHome(stdout: string): string | null {
  const line = stdout.split("\n").find((text) => text.startsWith("home="));
  const home = line?.slice(5).trim() ?? "";
  // eslint-disable-next-line no-control-regex
  if (!home.startsWith("/") || home.split("/").includes("..") || /[\u0000-\u001f\u007f]/.test(home) || home.length > 1024) return null;
  return home.replace(/\/+$/, "") || "/";
}

/** R08's fixed layout: the data folder `$HOME/.botling`, its botlingd socket and peer token. */
export function remotePathsOf(home: string): PeerRemotePaths {
  const root = `${home === "/" ? "" : home}/.botling`;
  return { socket: `${root}/botlingd.sock`, token: `${root}/peer.token` };
}

/** What a link needs of the supervisor's transport: R03 `SshTransport` has all of it; a wrapper passes it on. */
export type LinkTransport = PeerTransport & Pick<SshTransport, "exec">;
const LINK_METHODS = ["forward", "cancelForward", "readSecret", "exec"] as const;

/**
 * The transport as a link transport when it has every link method, else null. Read by capability, never by class:
 * the supervisors' transports are wrapped (index.ts `guarded`), so `instanceof SshTransport` is false for all of them.
 */
export function linkTransportOf(transport: object): LinkTransport | null {
  const methods = transport as Partial<Record<(typeof LINK_METHODS)[number], unknown>>;
  return LINK_METHODS.every((name) => typeof methods[name] === "function") ? transport as LinkTransport : null;
}

/** For a wrapper (index.ts `guarded`): the inner transport's link methods, each calling it; none unless it has all. */
export function linkMethodsOf(inner: object): Partial<LinkTransport> {
  const t = linkTransportOf(inner);
  if (!t) return {};
  return {
    forward: (socket) => t.forward(socket),
    cancelForward: (socket) => t.cancelForward(socket),
    readSecret: (path) => t.readSecret(path),
    exec: (command, opts) => t.exec(command, opts),
  };
}

/**
 * The connector over the supervisor's SSH master (R03 `SshTransport`, through index.ts `guarded`): $HOME read once per
 * link, then R09's `sshPeerConnector` (forward, token, live checks after each await). A transport that cannot forward
 * refuses.
 */
export function supervisorConnector(supervisor: SshSupervisor): PeerConnector {
  const live = () => supervisor.state.kind === "live";
  let inner: PeerConnector | null = null;
  return async () => {
    if (!inner) {
      const transport = linkTransportOf(supervisor.transport);
      if (!transport) throw new PeerLinkError("offline", "This satellite's transport cannot forward its socket.");
      if (!live()) throw new PeerLinkError("offline", "The satellite's ssh master is not up.");
      const result = await transport.exec(sh`printf 'home=%s\\n' "$HOME"`, { timeoutMs: 15_000, maxStdout: 4096 });
      const home = result.code === 0 ? parseHome(result.stdout.toString("utf8")) : null;
      if (!home) throw new PeerLinkError("offline", "The satellite's $HOME could not be read.");
      inner = sshPeerConnector(transport, remotePathsOf(home), live);
    }
    return inner();
  };
}

export interface SatellitePeerLinkOptions {
  serverId: string;
  version: string;
  cursors: PeerCursorStore;
  sink: PeerEntrySink;
  log: (line: string) => void;
  /** Tests: the connector (default `supervisorConnector`). */
  connector?: (satellite: Satellite, supervisor: SshSupervisor) => PeerConnector;
}

/** R-wire's `peerLink` factory: one satellite's link, its entries into `sink` with the cursor in server.db. */
export function satellitePeerLink(options: SatellitePeerLinkOptions): (satellite: Satellite, supervisor: SshSupervisor) => PeerLink {
  return (satellite, supervisor) => new PeerLink({
    satelliteId: satellite.id, primary: options.serverId, version: options.version,
    connect: (options.connector ?? ((_s, sup) => supervisorConnector(sup)))(satellite, supervisor),
    cursors: options.cursors, sink: options.sink, log: options.log,
  });
}
