// What main.ts uses of its core client, as one narrow type (`XHost = Readonly<Pick<…>>`): `ServerClient` (botlingd)
// and `V5CoreClient` (Core v5) both satisfy it, so main picks one at start-up and nothing else in main changes.
import { join, resolve } from "node:path";
import type { ServerClient } from "../server-client";

export type CoreClientLike = Readonly<Pick<ServerClient,
  "start" | "stop" | "request" | "call" | "cancel" |
  "prepareRestart" | "cancelRestart" | "announceRelease" |
  "pid" | "hostPids" | "pluginGroups">>;

/**
 * Which core the v3 window talks to. `BOTLING_FRONTEND_CORE=v5` puts the real v3 renderer on Core v5 through this adapter;
 * anything else keeps botlingd. (`--core-v5` / `BOTLING_CORE_V5=1` start the separate Pilot UI before main.ts loads.)
 */
export function frontendCore(env: Record<string, string | undefined>): "v3" | "v5" {
  return env.BOTLING_FRONTEND_CORE === "v5" ? "v5" : "v3";
}

/**
 * The window's data folder (its Electron profile in `<dir>/electron`, its single-instance lock, its settings). On Core v5
 * it is never botlingd's: `BOTLING_DATA_DIR` names botlingd's folder, so the v5 window takes the folder beside it
 * (`<BOTLING_DATA_DIR>-core-v5`); `BOTLING_FRONTEND_V5_DATA_DIR` names its own outright.
 */
export function frontendDataDir(options: {
  env: Record<string, string | undefined>; packaged: boolean; appData: () => string; root: string;
}): string {
  const { env, packaged, appData, root } = options;
  if (frontendCore(env) === "v5") {
    if (env.BOTLING_FRONTEND_V5_DATA_DIR) return resolve(env.BOTLING_FRONTEND_V5_DATA_DIR);
    if (env.BOTLING_DATA_DIR) return `${resolve(env.BOTLING_DATA_DIR)}-core-v5`;
    return resolve(packaged ? join(appData(), "Botling 3 (Core v5)") : join(root, ".data-v3-core-v5"));
  }
  return resolve(env.BOTLING_DATA_DIR || (packaged ? join(appData(), "Botling 3") : join(root, ".data-v3")));
}
