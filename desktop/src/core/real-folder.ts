// Real folder path normalization (nearest existing ancestor for a new path), so a typed path,
// a symlink, and the case of a Mac volume compare equal.
import { realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";

/** The real path (the nearest existing ancestor for a new one), so a typed path, a symlink and the case of a Mac volume compare equal. */
export function realFolder(path: string): string {
  let at = resolve(path);
  const rest: string[] = [];
  for (let depth = 0; depth < 64; depth++) {
    try { return join(realpathSync.native(at), ...rest.reverse()); } catch { /* not there yet: its parent */ }
    const parent = resolve(at, "..");
    if (parent === at) break;
    rest.push(basename(at));
    at = parent;
  }
  return resolve(path);
}
