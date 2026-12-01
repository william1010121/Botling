// The folder hash of the plugin catalog, written once for the build scripts: for every file under a folder, sorted by path,
// "<path>\0<sha256 of the file>\n" (path with "/" separators), hashed again. A link or a special file counts as a file and is
// read through. `src/core/plugins/catalog.ts` `folderHash` is the TypeScript copy the core uses (product code, it cannot import
// this file); `test/unit/folder-hash-parity.test.ts` proves the two give the same hash.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const sha = (data) => createHash("sha256").update(data).digest("hex");

function listFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? listFiles(join(dir, entry.name)) : [join(dir, entry.name)]));
}

/** The hash of a plugin folder as the catalog and the core take it. */
export function folderHash(dir) {
  const files = listFiles(dir).map((file) => relative(dir, file).split(sep).join("/")).sort();
  return sha(files.map((file) => `${file}\0${sha(readFileSync(join(dir, file)))}\n`).join(""));
}
