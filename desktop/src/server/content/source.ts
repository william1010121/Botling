// What a chat line's file is now (user decision 2026-12-15, protocol v1 §9A.3): Botling keeps no copy of a file posted in
// chat. A line links to the original file and shows it as it is now; when the file is gone the line says "File deleted".
//
// A content id names the source file (its real path when the line finished), not bytes: `sha256:` + the SHA-256 of
// "botling-content-source", a NUL and that path. Every line that names one file shares its row, and two files with the
// same bytes never share one (the old hash ids did, so a rewrite of one file showed in the other's lines).
import { createHash } from "node:crypto";
import { statSync } from "node:fs";

/** A file's stat signature: size, mtime in ns and inode (decimal text). */
export interface StatSig { size: number; mtimeNs: string; ino: string }

export function statSig(path: string): StatSig {
  const stat = statSync(path, { bigint: true });
  return { size: Number(stat.size), mtimeNs: String(stat.mtimeNs), ino: String(stat.ino) };
}

/** The content id of a source file (its real path). */
export function sourceContentId(source: string): string {
  return `sha256:${createHash("sha256").update("botling-content-source\0").update(source).digest("hex")}`;
}
