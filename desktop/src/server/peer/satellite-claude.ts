// The satellite's real worker engine (design P, card R10): `claude` workers in the allowed folders, and botlingd's
// wiring of `SatelliteWorkers` over its store (botlingd.ts imports this file lazily, satellite mode only). The worker
// life cycle itself is workers.ts.
import { statSync } from "node:fs";
import { ContractError, type PeerCapabilities } from "../../contract";
import { ClaudeWorkerAdapter, type ClaudeAdapterOptions, type ClaudeWorkerHead } from "../../core/agent/claude-workers";
import { ClaudeHead, type HeadConfig, type HeadHandlers } from "../../core/agent/head";
import { resolveExecutable } from "../../core/process/executable";
import type { Db } from "../store";
import { SatelliteWorkers, type SatelliteCoreFactory } from "./workers";

type EngineRow = PeerCapabilities["engines"][number];


/** The tools a satellite Claude worker may use without asking (its permission setting decides the rest). */
const SATELLITE_ALLOWED_TOOLS = ["Bash", "Read", "Edit", "Write", "Glob", "Grep"];

/** The Claude adapter of a satellite: the `claude` CLI at `command`, no browser, no tab tools, no plugins. */
export function claudeSatelliteCores(command: () => string, head: (config: HeadConfig, handlers: HeadHandlers) => ClaudeWorkerHead): SatelliteCoreFactory {
  return {
    adapter(engine, options) {
      if (engine !== "claude") throw new ContractError("bad_request", `this satellite runs no ${engine} workers`);
      const adapterOptions: ClaudeAdapterOptions = {
        base: () => ({ command: command(), cwd: options.cwd(), sessionId: "", resume: false, allowedTools: SATELLITE_ALLOWED_TOOLS, bypassPermissions: options.bypassPermissions }),
        cwd: options.cwd,
        coordinatorName: options.coordinatorName,
        subagentModel: () => null,
        workerTools: options.workerTools,
      };
      const adapter = new ClaudeWorkerAdapter(adapterOptions, head);
      adapter.notify = (id, args) => ({ ...(options.notify(id, args) as object), message: "Sent to your owner. Keep working; an answer, if any, joins this run as a message." });
      return adapter;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// botlingd's wiring (botlingd-start.ts `startSessions`, satellite mode only)

/**
 * The engines found in the service's environment: `claude` as `BOTLING_CLAUDE_PATH` or on `PATH`. Whether it is signed
 * in is not asked of the CLI here (that would run it at every welcome): `signedIn` is `found`, and a run that is not
 * signed in fails on its own and is reported as failed.
 */
export function localEngines(env: Record<string, string | undefined>): () => EngineRow[] {
  return () => {
    const command = env.BOTLING_CLAUDE_PATH?.trim() || "claude";
    const path = resolveExecutable(command, Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string")));
    let found = false;
    try { found = path.includes("/") && statSync(path).isFile(); } catch { found = false; }
    return [{ engine: "claude", found, signedIn: found }];
  };
}

/** The satellite's workers over botlingd's store: real `claude` workers in the allowed folders. */
export function satelliteWorkers(options: { dataDir: string; submit<T>(command: (tx: Db) => T): Promise<T>; env: Record<string, string | undefined>; log(line: string): void }): SatelliteWorkers {
  const env = options.env;
  return new SatelliteWorkers({
    dataDir: options.dataDir,
    submit: options.submit,
    engines: localEngines(env),
    cores: claudeSatelliteCores(() => env.BOTLING_CLAUDE_PATH?.trim() || "claude", (config, handlers) => new ClaudeHead(config, handlers)),
    log: options.log,
  });
}
