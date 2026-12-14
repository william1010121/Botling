// Satellite mode (design P, docs/remote-server-ssh.md "Satellite mode and the `peer` role"): who may open a session on
// a `botlingd`, and what a peer session is welcomed with.
//
// `admitHello` is the one hello check of the socket session (session.ts `checkHello`):
//
//   hello                         | primary (no satellite.json)      | satellite
//   ------------------------------|----------------------------------|------------------------------------------------
//   as:"peer"                     | refused (role): the primary is   | `peer.token` (constant time), not the local
//                                 | always the client of a peer link | token, `deviceId` = satellite.json `primary`,
//                                 |                                  | a bundle version to declare → a peer session
//   no `as`, `botlingd.token`     | a local session                  | a local session, but never the window
//                                 |                                  | (`deviceId` "desktop"): a satellite has none
//   anything else                 | refused (token)                  | refused (token)
//
// The hello's own schema (protocol/messages.ts) already refused a peer hello with an outbox or naming another stream
// (`malformed`); the session's kind (`SessionKind.peer`) then makes the frame codec refuse every message and stream a
// peer may not use (protocol/roles.ts `roleRefusal`, `peerRefusal`).
import { createHash, timingSafeEqual } from "node:crypto";
import type { PeerCapabilities, PeerWelcome } from "../../contract";
import { PeerBundle } from "../../contract/peer";
import type { MessageOf, SessionKind } from "../../protocol";
import { sameToken } from "../session/paths";
import { readBundleVersion, readPeerToken, readSatelliteConfig, type SatelliteConfig } from "./config";
import { PEER_HANDLERS, PeerDispatcher, type PeerGrant, type PeerHandlerTable } from "./dispatch";
import type { PeerStream } from "./stream";
import type { SatelliteWorkers } from "./workers";

/** The `deviceId` the desktop window says hello with (session.ts `opened`). */
const WINDOW_DEVICE = "desktop";

/** What the hello check needs of a satellite; null on a primary. */
export interface SatelliteGate {
  /** `satellite.json` read now (null when gone or broken: no peer is admitted). */
  config(): SatelliteConfig | null;
  /** `peer.token` read now (null: no peer is admitted). */
  peerToken(): string | null;
  /** What a peer session is welcomed with, or null when this satellite cannot say (no bundle version). */
  welcome(config: SatelliteConfig): PeerWelcome | null;
}

/** A hello the session refuses: the `bye` reason and its detail (never a token). */
export interface HelloRefusal { reason: "role" | "token"; detail: string }

export type HelloAdmission =
  | { ok: true; kind: SessionKind; peer?: { welcome: PeerWelcome; grant: PeerGrant } }
  | { ok: false; refusal: HelloRefusal };

const LOCAL_KIND: SessionKind = { local: true };

function digest(token: string): Buffer { return createHash("sha256").update(token).digest(); }

/** Admits or refuses a session's `hello`. `satellite` is null on a primary. */
export function admitHello(hello: MessageOf<"hello">, localToken: string, satellite: SatelliteGate | null): HelloAdmission {
  const refuse = (reason: HelloRefusal["reason"], detail: string): HelloAdmission => ({ ok: false, refusal: { reason, detail } });
  if (hello.as === "peer") {
    if (!satellite) return refuse("role", "this botlingd is a primary: it takes no peer link (the primary is always the one that dials)");
    // The local token never opens a peer link, whatever else the hello says.
    if (localToken !== "" && sameToken(hello.token, localToken)) return refuse("token", "botlingd.token does not open a peer link; use peer.token");
    const token = satellite.peerToken();
    if (token === null) return refuse("token", "this satellite has no usable peer.token (run setup again)");
    if (!sameToken(hello.token, token)) return refuse("token", "the peer token does not match (read peer.token again)");
    const config = satellite.config();
    if (!config) return refuse("role", "this satellite has no valid satellite.json; it serves no primary");
    if (hello.deviceId !== config.primary) return refuse("role", "this satellite serves another primary");
    const welcome = satellite.welcome(config);
    if (!welcome) return refuse("role", "this satellite cannot say its bundle version (run setup again)");
    const opened = digest(token);
    const grant: PeerGrant = {
      primary: config.primary,
      tokenCurrent: () => {
        const now = satellite.peerToken();
        return now !== null && timingSafeEqual(digest(now), opened);
      },
    };
    return { ok: true, kind: { local: false, peer: { primary: config.primary } }, peer: { welcome, grant } };
  }
  if (localToken === "" || !sameToken(hello.token, localToken)) return refuse("token", "the local token does not match (read botlingd.token again)");
  if (satellite && hello.deviceId === WINDOW_DEVICE) return refuse("role", "this botlingd is a satellite: it has no window (open Botling on the primary)");
  return { ok: true, kind: LOCAL_KIND };
}

export interface SatelliteOptions {
  dataDir: string;
  /** The installed bundle (`server/`, `host/`, … and the installer's `version` file). */
  outDir: string;
  log(line: string): void;
  /** Tests give their own; the real one is `PEER_HANDLERS`. */
  handlers?: PeerHandlerTable;
  /** The satellite's workers (R10, workers.ts); absent (and none attached): no worker is started, no engine declared. */
  workers?: SatelliteWorkers;
}

/** A `botlingd` in satellite mode: its hello gate, its peer `welcome` and its request dispatcher. */
export class Satellite implements SatelliteGate {
  readonly dispatcher: PeerDispatcher;
  private workers: SatelliteWorkers | null;

  constructor(private readonly options: SatelliteOptions) {
    this.workers = options.workers ?? null;
    this.dispatcher = new PeerDispatcher({
      dataDir: options.dataDir, config: () => this.config(), log: options.log, workers: () => this.workers,
    }, options.handlers ?? PEER_HANDLERS);
  }

  /**
   * The workers, once server.db is open (botlingd.ts builds the `Satellite` before the store; R10). Until then a worker
   * command is refused and no engine is declared. Attached once.
   */
  attachWorkers(workers: SatelliteWorkers): void {
    if (this.workers) throw new Error("the satellite's workers are attached once");
    this.workers = workers;
  }

  config(): SatelliteConfig | null {
    try {
      return readSatelliteConfig(this.options.dataDir);
    } catch (error) {
      this.options.log(`satellite: ${(error as Error).message}`);
      return null;
    }
  }

  peerToken(): string | null { return readPeerToken(this.options.dataDir); }

  /** The `peer:` stream a peer session reads (R11, stream.ts); null without workers (a `sub` is then refused). */
  get stream(): PeerStream | null { return this.workers?.stream ?? null; }

  /** What this satellite declares: only what has a handler; the engines its worker start (R10) runs, found here. */
  capabilities(): PeerCapabilities {
    return {
      engines: this.dispatcher.offers("peer.worker.start") ? this.workers?.engines() ?? [] : [],
      contentRead: this.dispatcher.offers("peer.content.read"),
      workerStart: 1,
      approvals: this.dispatcher.offers("peer.worker.approve"),
    };
  }

  /** The Core options of satellite mode (`satelliteCoreOptions`): no routine clock, no quiet-run reminders. */
  coreOptions(): { routineTickMs?: number; watchMs?: number } { return satelliteCoreOptions(true); }

  welcome(config: SatelliteConfig): PeerWelcome | null {
    const bundle = PeerBundle.safeParse(readBundleVersion(this.options.outDir));
    if (!bundle.success) return null;
    // `PeerFolder` only: the root identity (`root`) stays on the satellite.
    const folders = config.folders.map(({ id, label, path }) => ({ id, label, path }));
    return { bundle: bundle.data, folders, capabilities: this.capabilities() };
  }
}

/**
 * The Core options of satellite mode: no heads start by themselves (no routine clock, no quiet-run reminders). With
 * no `cmd` taken (session.ts `cmdScope`) and no window, nothing on a satellite starts a head turn.
 */
export function satelliteCoreOptions(satellite: boolean): { routineTickMs?: number; watchMs?: number } {
  return satellite ? { routineTickMs: 0, watchMs: 0 } : {};
}
