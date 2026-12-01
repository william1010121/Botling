// Small setup values shared by the daemon and its CLI.
import { dirname } from "node:path";

declare const __BOTLING_BUILD_VERSION__: string;
export const BOTLINGD_VERSION = typeof __BOTLING_BUILD_VERSION__ === "string"
  ? __BOTLING_BUILD_VERSION__ : (require("../../package.json") as typeof import("../../package.json")).version;

/** Where the built server's out/ folder is: `<out>/server/main.cjs` → `<out>`. */
export function outDirOf(script: string): string {
  return dirname(dirname(script));
}
