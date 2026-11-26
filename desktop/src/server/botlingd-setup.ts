// botlingd setup helper: locates the built server's out/ folder.
import { dirname } from "node:path";

/** Where the built server's out/ folder is: `<out>/server/main.cjs` → `<out>`. */
export function outDirOf(script: string): string {
  return dirname(dirname(script));
}
