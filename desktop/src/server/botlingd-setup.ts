// Small setup values shared by the daemon and its CLI.
import { dirname } from "node:path";

export const BOTLINGD_VERSION = "3.0.0-m1";

/** Where the built server's out/ folder is: `<out>/server/main.cjs` → `<out>`. */
export function outDirOf(script: string): string {
  return dirname(dirname(script));
}
