// What main.ts uses of its core client, as one narrow type (`XHost = Readonly<Pick<…>>`): `ServerClient` (botlingd)
// and `V5CoreClient` (Core v5) both satisfy it, so main picks one at start-up and nothing else in main changes.
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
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
 * (`<BOTLING_DATA_DIR>-core-v5`); `BOTLING_FRONTEND_V5_DATA_DIR` names its own outright. A v5 folder that is botlingd's
 * after all (the same path, a symlink to it, another letter case) is refused: the window does not start on it.
 */
export function frontendDataDir(options: {
  env: Record<string, string | undefined>; packaged: boolean; appData: () => string; root: string;
}): string {
  const { env, packaged, appData, root } = options;
  const v3 = resolve(env.BOTLING_DATA_DIR || (packaged ? join(appData(), "Botling 3") : join(root, ".data-v3")));
  if (frontendCore(env) !== "v5") return v3;
  const v5 = env.BOTLING_FRONTEND_V5_DATA_DIR ? resolve(env.BOTLING_FRONTEND_V5_DATA_DIR)
    : env.BOTLING_DATA_DIR ? `${resolve(env.BOTLING_DATA_DIR)}-core-v5`
      : resolve(packaged ? join(appData(), "Botling 3 (Core v5)") : join(root, ".data-v3-core-v5"));
  if (canonicalPath(v5) === canonicalPath(v3)) {
    throw new Error(`The Core v5 window cannot use botlingd's data folder (${v5} is ${v3}); set BOTLING_FRONTEND_V5_DATA_DIR to another folder.`);
  }
  return v5;
}

/** The path with symlinks resolved as far as it exists (the rest kept), letter case folded where the disk ignores it. */
export function canonicalPath(path: string, platform: NodeJS.Platform = process.platform): string {
  const fold = (value: string) => (platform === "darwin" || platform === "win32" ? value.toLowerCase() : value);
  const rest: string[] = [];
  let head = resolve(path);
  for (;;) {
    let real: string | null = null;
    try { real = realpathSync.native(head); } catch { real = null; }
    if (real !== null) return fold(join(real, ...[...rest].reverse()));
    const parent = dirname(head);
    if (parent === head) return fold(resolve(path));
    rest.push(basename(head));
    head = parent;
  }
}
