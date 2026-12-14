// The setup runner botlingd wires into R19's setup runs (card R-ship): R08's setUpSatelliteHost over the satellite's own
// SSH master (the R03 SshTransport its R05 supervisor keeps), with this build's bundle (bundle-source.ts) and the
// configuration this primary gives it (version 1, this server's id, the satellite's folders from the registry).
//
// Guards (each with a test in test/unit/satellite-setup-runner.test.ts):
// - Fail closed before anything is sent: the switch off or the satellite gone, no usable bundle (missing, or a tgz
//   that does not hash to its version), no transport or a master that is not live: the run fails, no exec is made.
// - CS-02: every remote step (each exec) asks again that the switch is on and the satellite still there; a step after
//   the switch went off or the satellite was removed is refused, so a run never goes on for a removed satellite.
// - Upgrade restart (R08 step 8): `workersRunning` answers 0 only when it can be shown (workersRunningSeam below);
//   anything else keeps the old service running (`waiting`).
import type { SatelliteSetupStep } from "../../contract/satellites";
import { loadSatelliteBundle } from "./bundle-source";
import { InstallError, type InstallHost } from "./install";
import type { PeerLinkStatus } from "./link";
import type { Satellite } from "./registry";
import { setUpSatelliteHost, type SetupOptions } from "./setup";
import type { SatelliteSetupOutcome, SatelliteSetupRunner } from "./setup-runs";
import type { SupervisedTransport } from "./supervisor";

export type SetupRunErrorKind = "stopped" | "ssh";

/** A run refused by the runner itself (kind and one clean line reach the window as the run's error). */
export class SetupRunError extends Error {
  constructor(readonly kind: SetupRunErrorKind, message: string) {
    super(message);
    this.name = "SetupRunError";
  }
}

export interface SetupRunnerHost {
  /** This build's bundle folder (satelliteBundleDir); null: none. */
  readonly bundleDir: string | null;
  /** This server's id: the one primary the satellite serves (satellite.json `primary`). */
  readonly primary: string;
  /** The satellite's transport over the app's master (its supervisor's), or undefined when it has none yet. */
  transport(satelliteId: string): SupervisedTransport | undefined;
  /** A setup step may still act for the satellite: the switch is on, it is there and not removed (asked per exec). */
  allowed(satelliteId: string): boolean;
  /** The satellite's running workers, asked right before an upgrade restart (workersRunningSeam). */
  workersRunning(satelliteId: string): Promise<number>;
  /** Tests: setUpSatelliteHost's knobs (pin, health timing, lock wait). */
  readonly setupOptions?: Partial<Pick<SetupOptions, "pin" | "health" | "lockWaitSec" | "nodeBaseUrl" | "nodeTarball">>;
  /** Tests: the setup itself (default R08's setUpSatelliteHost). */
  readonly setUp?: (host: InstallHost, options: SetupOptions) => ReturnType<typeof setUpSatelliteHost>;
}

type ExecTransport = SupervisedTransport & Pick<InstallHost, "exec">;
const canExec = (transport: SupervisedTransport): transport is ExecTransport => typeof (transport as Partial<InstallHost>).exec === "function";

const STOPPED = "SSH satellites were turned off or this satellite was removed while it was being set up.";

/** R19's runner: one satellite's setup with this build's bundle over its own SSH master. */
export function satelliteSetupRunner(host: SetupRunnerHost): SatelliteSetupRunner {
  const setUp = host.setUp ?? setUpSatelliteHost;
  return async (satellite: Satellite, onStep: (step: SatelliteSetupStep) => void): Promise<SatelliteSetupOutcome> => {
    const id = satellite.id;
    if (!host.allowed(id)) throw new SetupRunError("stopped", STOPPED);
    // The whole bundle, hash-checked, before the transport is touched: a bad bundle sends nothing.
    const bundle = loadSatelliteBundle(host.bundleDir);
    const transport = host.transport(id);
    if (!transport || !canExec(transport)) throw new SetupRunError("ssh", `${satellite.name} has no SSH connection in this app yet; turn SSH satellites on and try again.`);
    if (transport.masterState !== "live") throw new SetupRunError("ssh", `${satellite.name} is not connected over SSH yet; try again once Settings shows it connected.`);
    const guarded: InstallHost = {
      alias: transport.alias,
      // CS-02: each remote step is asked for again; the run's earlier awaits may have outlived the switch or the satellite.
      exec: (command, opts) => (host.allowed(id) ? transport.exec(command, opts) : Promise.reject(new SetupRunError("stopped", STOPPED))),
    };
    const config = { version: 1, primary: host.primary, folders: satellite.folders.map(({ id: folderId, label, path }) => ({ id: folderId, label, path })) };
    let result: Awaited<ReturnType<typeof setUpSatelliteHost>>;
    try {
      result = await setUp(guarded, {
        ...host.setupOptions, bundle, config, onStep,
        workersRunning: () => host.workersRunning(id),
      });
    } catch (error) {
      // No nodeTarball hook yet (the app cannot upload Node): a satellite that cannot download it is told what to do.
      if (error instanceof InstallError && error.kind === "download") {
        const todo = "let the satellite reach https://nodejs.org over HTTPS (curl or wget), then retry.";
        throw new InstallError("download", `${satellite.name} could not download Node and this app cannot upload it yet: ${todo} ${error.message}`);
      }
      throw error;
    }
    return result.outcome === "ready"
      ? { outcome: "ready", bundle: bundle.version }
      : { outcome: "waiting", bundle: bundle.version, workers: result.workers };
  };
}

/**
 * The running workers of a satellite until R12's ledger and R10's `peer.worker.status` exist. CS-19 shortcut, named:
 * it does not ask the satellite at all. It answers 0 only when no ledger rows for the satellite exist (`ledgerRows`;
 * absent = this build has no ledger, so no handoff to a satellite can have been made) and its peer link is not live
 * and was never welcomed since botlingd started (a link that was live may have carried a handoff); the switch off or
 * the satellite gone also refuse. Every refusal is a throw, which setUpSatelliteHost reads as unknown: the old service
 * keeps running (`waiting`). Replace with `peer.worker.status` over the link when R12 lands.
 */
export function workersRunningSeam(deps: {
  link(satelliteId: string): PeerLinkStatus | undefined;
  ledgerRows?: (satelliteId: string) => number | null;
  allowed(satelliteId: string): boolean;
}): (satelliteId: string) => Promise<number> {
  return async (satelliteId) => {
    if (!deps.allowed(satelliteId)) throw new Error(STOPPED);
    const link = deps.link(satelliteId);
    if (link && (link.state.kind === "live" || link.linkedAt !== null)) throw new Error("A peer link to the satellite is or was live: workers may be running.");
    const rows = deps.ledgerRows ? deps.ledgerRows(satelliteId) : 0;
    if (rows !== 0) throw new Error("The ledger has tasks on the satellite (or could not be read): workers may be running.");
    return 0;
  };
}
