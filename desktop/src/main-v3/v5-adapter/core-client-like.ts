// What main.ts uses of its core client, as one narrow type (`XHost = Readonly<Pick<…>>`): `ServerClient` (botlingd)
// and `V5CoreClient` (Core v5) both satisfy it, so main picks one at start-up and nothing else in main changes.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ServerClient } from "../server-client";

export type CoreClientLike = Readonly<Pick<ServerClient,
  "start" | "stop" | "request" | "call" | "cancel" |
  "prepareRestart" | "cancelRestart" | "announceRelease" |
  "pid" | "hostPids" | "pluginGroups">>;

/** The command-line flags that pick the window's core: `--core-v3` rolls back to botlingd, `--core-v5-frontend` asks for Core v5. */
export const CORE_V3_FLAG = "--core-v3";
export const CORE_V5_FRONTEND_FLAG = "--core-v5-frontend";
/** The packaged metadata field (`package.json`) that makes Core v5 the window's default; `false` in git, flipped only when packaging. */
export const FRONTEND_DEFAULT_FIELD = "botlingFrontendCoreDefault";

/**
 * Which core the v3 window talks to, first match wins (a reversible default, plan §8 Phase 4):
 *   1. `--core-v3` or `BOTLING_FRONTEND_CORE=v3`: botlingd (the instant rollback, over everything below);
 *   2. `--core-v5-frontend` or `BOTLING_FRONTEND_CORE=v5`: Core v5 through this adapter;
 *   3. the packaged default (`botlingFrontendCoreDefault: true` in the app's `package.json`): Core v5;
 *   4. otherwise botlingd.
 * Only the exact spellings count (another value of the variable falls through). (`--core-v5` / `BOTLING_CORE_V5=1` start the
 * separate Pilot UI before main.ts loads.)
 */
export function frontendCore(env: Record<string, string | undefined>, argv: readonly string[] = [], packagedDefault: unknown = undefined): "v3" | "v5" {
  if (argv.includes(CORE_V3_FLAG) || env.BOTLING_FRONTEND_CORE === "v3") return "v3";
  if (argv.includes(CORE_V5_FRONTEND_FLAG) || env.BOTLING_FRONTEND_CORE === "v5") return "v5";
  return packagedDefault === true ? "v5" : "v3";
}

const METADATA_BYTES = 1024 * 1024;

/**
 * The app's packaged default (`botlingFrontendCoreDefault` in `<root>/package.json`): true only when the field is exactly
 * `true`. A missing, unreadable, oversized or malformed file reads as false (botlingd), so a broken package never moves the
 * window to Core v5. `log` hears why a file that exists could not be read.
 */
export function frontendCoreDefault(root: string, log: (entry: string) => void = () => undefined): boolean {
  // statSync / readFileSync, as main-v3/main.ts reads the same file: Electron serves them from app.asar in a packaged app.
  const file = join(root, "package.json");
  let text: string;
  try {
    const size = statSync(file).size;
    if (size > METADATA_BYTES) { log(`package.json is larger than ${METADATA_BYTES} bytes; ${FRONTEND_DEFAULT_FIELD} not read`); return false; }
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") log(`package.json not read for ${FRONTEND_DEFAULT_FIELD}: ${(error as Error).message}`);
    return false;
  }
  let metadata: unknown;
  try { metadata = JSON.parse(text); } catch (error) {
    log(`package.json is not JSON; ${FRONTEND_DEFAULT_FIELD} not read: ${(error as Error).message}`);
    return false;
  }
  return typeof metadata === "object" && metadata !== null && Object.hasOwn(metadata, FRONTEND_DEFAULT_FIELD)
    && (metadata as Record<string, unknown>)[FRONTEND_DEFAULT_FIELD] === true;
}

/**
 * The window's data folder (its Electron profile in `<dir>/electron`, its single-instance lock, its settings). On Core v5
 * it is never botlingd's: `BOTLING_DATA_DIR` names botlingd's folder, so the v5 window takes the folder beside it
 * (`<BOTLING_DATA_DIR>-core-v5`); `BOTLING_FRONTEND_V5_DATA_DIR` names its own outright. A v5 folder that is botlingd's
 * after all (the same path, a symlink to it, another letter case) is refused: the window does not start on it.
 */
export function frontendDataDir(options: {
  env: Record<string, string | undefined>; packaged: boolean; appData: () => string; root: string;
  /** The core main already picked (`frontendCore` with its arguments and packaged default); absent: the environment's alone. */
  core?: "v3" | "v5";
}): string {
  const { env, packaged, appData, root } = options;
  const v3 = resolve(env.BOTLING_DATA_DIR || (packaged ? join(appData(), "Botling 3") : join(root, ".data-v3")));
  if ((options.core ?? frontendCore(env)) !== "v5") return v3;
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
