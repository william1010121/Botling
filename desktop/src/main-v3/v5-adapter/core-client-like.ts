// What main.ts uses of its core client, as one narrow type (`XHost = Readonly<Pick<…>>`): `ServerClient` (botlingd)
// and `V5CoreClient` (Core v5) both satisfy it, so main picks one at start-up and nothing else in main changes.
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

/** The Electron profile folder of each core, so the v3-on-v5 window never shares botlingd's data or single-instance lock. */
export function frontendDataFolder(core: "v3" | "v5", packaged: boolean): string {
  if (core === "v5") return packaged ? "Botling 3 (Core v5)" : ".data-v3-core-v5";
  return packaged ? "Botling 3" : ".data-v3";
}
