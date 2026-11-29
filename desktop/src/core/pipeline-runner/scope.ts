import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

export function pipelineScope(folder: string, dataDir: string) {
  const path = realpathSync.native(folder);
  const stat = statSync(path, { bigint: true });
  const data = realpathSync.native(dataDir);
  const fold = (p: string) => p.replace(/^\/System\/Volumes\/Data(?=\/)/, "");
  const inside = (root: string, child: string) => {
    const rel = relative(fold(root), fold(child));
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };
  if (!stat.isDirectory() || inside(path, data) || inside(data, path) || path.length > 2_000) {
    throw new Error("The pipeline requires a project workspace separate from Botling app data.");
  }
  return { path, identity: `${stat.dev}:${stat.ino}` };
}
