import { lstatSync, realpathSync } from "node:fs";
import { dirname } from "node:path";

/** An id that is one plain name (L-006). */
export const PLAIN_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A real directory at its expected canonical path, including its intermediate components. */
export function guardedDirectory(folder: string, expected: string): "present" | "absent" | "unsafe" {
  try {
    const info = lstatSync(folder, { throwIfNoEntry: false });
    if (info) return info.isDirectory() && realpathSync.native(folder) === expected ? "present" : "unsafe";
    // An absent leaf can still sit below a redirected parent. Check the nearest existing ancestor
    // before anybody treats the path as safe to create when closing the bot.
    let ancestor = dirname(folder);
    let expectedAncestor = dirname(expected);
    while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
      ancestor = dirname(ancestor);
      expectedAncestor = dirname(expectedAncestor);
    }
    return realpathSync.native(ancestor) === expectedAncestor ? "absent" : "unsafe";
  } catch {
    return "unsafe";
  }
}
