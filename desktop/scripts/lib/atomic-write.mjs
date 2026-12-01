// A file written in one step for the build scripts: the bytes go to `<file>.<pid>.tmp` beside it, then one rename puts them in
// place, so a reader sees the old file or the new one and a failed write keeps the old one. The temporary file never stays.
// The folder of `file` must exist. `options` is what `writeFileSync` takes (for example `{ mode: 0o600 }`).
import { renameSync, rmSync, writeFileSync } from "node:fs";

export function writeFileAtomic(file, contents, options) {
  const temporary = `${file}.${process.pid}.tmp`;
  try { writeFileSync(temporary, contents, options); renameSync(temporary, file); }
  finally { rmSync(temporary, { force: true }); }
}
