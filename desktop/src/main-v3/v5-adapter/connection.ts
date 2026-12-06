// The real connection behind `V5CoreClient` (plan §3.2): the Pilot window's own pieces, reused as they are. One local
// machine through `pilotConnections` (its ready/offline status and SSE subscription), `PilotSocket` on Core v5's Unix
// socket, and the app-managed Core v5 sidecar (`sidecarSpec` / `startSidecar`, stopped when the window closes), or an
// outside Core v5 when `BOTLING_CORE_V5_EXTERNAL_STATE` names its state folder.
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { EventEnvelope } from "../../contract";
import type { PilotEvent, PilotMachineEvent } from "../../contract/pilot";
import { localPilotConnection, pilotConnections } from "../pilot/connections";
import { pilotDirs, pilotSocket } from "../pilot/paths";
import { pilotRuntime, sidecarSpec, startSidecar } from "../pilot/sidecar";
import { PilotSocket } from "../pilot/socket";
import { V5CoreClient, type V5Connection } from "./client";
import { LocalStore, localStoreFiles } from "./local-store";

const MACHINE = "local";

export interface SidecarOptions {
  env: NodeJS.ProcessEnv;
  /** The window's data folder; Core v5's own folders go in `<dataDir>/core-v5` unless `BOTLING_CORE_V5_DATA_DIR` names one. */
  dataDir: string;
  /** The built `out/` folder (an unpacked run finds `core-v5/` beside the checkout's `desktop/`). */
  out: string;
  /** `process.resourcesPath` of a packaged app (its bundled Core v5 runtime and Node). */
  resources?: string;
  audit: (entry: string) => void;
}

export function sidecarConnection(options: SidecarOptions): (emit: (event: PilotEvent) => void) => V5Connection {
  return (emit) => {
    const external = options.env.BOTLING_CORE_V5_EXTERNAL_STATE;
    const pool = pilotConnections(() => {
      try {
        if (external !== undefined) {
          if (!isAbsolute(external)) throw new Error("BOTLING_CORE_V5_EXTERNAL_STATE must be absolute.");
          return { client: new PilotSocket(pilotSocket(external)) };
        }
        const root = resolve(options.env.BOTLING_CORE_V5_DATA_DIR || join(options.dataDir, "core-v5"));
        if (!isAbsolute(root)) throw new Error("The Core v5 data folder must be absolute.");
        mkdirSync(dirname(root), { recursive: true });
        const dirs = pilotDirs(root);
        const runtime = pilotRuntime(options.out, options.resources);
        const client = new PilotSocket(pilotSocket(dirs.state));
        return localPilotConnection(client, () => startSidecar(sidecarSpec(options.env, runtime.root, {
          state: dirs.state, workspace: dirs.workspace, profile: dirs.profile,
        }, runtime.node)));
      } catch (error) {
        options.audit(`Core v5 could not be opened: ${String((error as Error)?.message ?? error)}`);
        return undefined;
      }
    }, (event) => emit(localEvent(event)));
    return {
      connect: () => pool.connect(MACHINE),
      post: async (input) => {
        const client = pool.get(MACHINE);
        return client ? client.post(input) : { ok: false, status: 503 };
      },
      close: () => pool.close(),
    };
  };
}

/** One machine here: its events without the machine id. */
function localEvent(event: PilotMachineEvent): PilotEvent {
  if (event.type === "changed") return { type: "changed", projectIds: event.projectIds };
  if (event.type === "ready") return event.surfaces ? { type: "ready", surfaces: true } : { type: "ready" };
  return { type: event.type };
}

export interface CreateV5Options extends SidecarOptions {
  onEvent: (envelope: EventEnvelope) => void;
}

/** The client main.ts makes when `BOTLING_FRONTEND_CORE=v5`; the window's own state goes in `<dataDir>/v5-adapter`. */
export function createV5CoreClient(options: CreateV5Options): V5CoreClient {
  let store: LocalStore;
  try {
    store = new LocalStore(localStoreFiles(join(options.dataDir, "v5-adapter")));
  } catch (error) {
    // The settings cannot be kept: the window still runs on defaults (nothing is written) and says why in the log.
    options.audit(`v5 adapter settings folder unusable, running on defaults: ${String((error as Error)?.message ?? error)}`);
    store = new LocalStore(null);
  }
  return new V5CoreClient({ onEvent: options.onEvent, audit: options.audit, connection: sidecarConnection(options), store });
}
