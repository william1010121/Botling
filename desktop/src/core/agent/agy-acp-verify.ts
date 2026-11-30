import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isAgy15Command, verifyAgy15Signature } from "./agy-worker-policy";

export const ACP_VERSION = "1.4.3";
export const ACP_SERVER_SHA = "1251927db3e21f3d693fd042d6890d82f65eb00587e97f1f3d8f0d798e7f0954";
export const ACP_HARNESS_SHA = "9e8fdc6e20a3262ca0a771850ca4a8414ca839a642cc964ec5c547cc2c33c200";

/** What `verifyAcpRuntime` touches, so a test can count the heavy steps. `memo`: the identity each file had when it last passed. */
export interface AcpVerifyDeps {
  platform: string; arch: string;
  /** device, inode, size, mtime and ctime of the file (followed through a link, as the read is). Throws when it cannot be read. */
  identity(path: string): string;
  /** SHA-256 of the whole file (282 MB and 123 MB: the sync read and hash take about 0.4 s each on a warm cache). */
  hash(path: string): string;
  /** Throws unless `codesign --verify --strict` accepts the file (about 0.1 to 0.25 s each, the loop stuck meanwhile). */
  codesign(path: string): void;
  /** Throws unless an ACP 1.5.x `agy` binary is signed by Google LLC (`TeamIdentifier=EQHXZ8M8AV`). */
  verify15Signature?(path: string): void;
  memo: Map<string, string>;
}
/** Exact (bigint) so a 64-bit inode or a timestamp to the nanosecond is not rounded to a double; the file is followed through a link, as the read and the spawn are. */
export function fileIdentity(path: string): string {
  const info = statSync(path, { bigint: true });
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}
const realAcpDeps: AcpVerifyDeps = {
  platform: process.platform, arch: process.arch, memo: new Map(),
  identity: fileIdentity,
  hash: (path) => createHash("sha256").update(readFileSync(path)).digest("hex"),
  codesign: (path) => { execFileSync("/usr/bin/codesign", ["--verify", "--strict", path], { stdio: "ignore", timeout: 10_000 }); },
  verify15Signature: verifyAgy15Signature,
};

/**
 * Pin both executable artifacts, not a mutable settings assertion or a CLI flag.
 *
 * Every route check, delivery and head start of a message to an Antigravity head calls this, and it is all synchronous: hashing 405 MB and
 * two `codesign` runs stuck core's event loop for about 0.75 s a call and three to five calls a message, longer than the 3 s the
 * orchestration rules ask has (switching a bot to Antigravity said "the rules plugin did not answer in time"). A file that passed is
 * checked again in full only when its identity (device, inode, size, mtime, ctime) is not the one that passed: a write, a replacement or a
 * touch changes ctime, which a process cannot set back, so the pin still holds at each use. A refusal is never remembered. The identity is taken
 * before the bytes are read, so a file replaced while it is hashed is not the one remembered. What passed is keyed by path and by the digest it
 * had to match (a file that passed as the harness does not pass as the server).
 */
export function verifyAcpRuntime(command: string, deps: AcpVerifyDeps = realAcpDeps) {
  if (deps.platform !== "darwin" || deps.arch !== "arm64" || !isAbsolute(command)) throw new Error("Verified ACP runtime required (macOS arm64). Legacy agy CLI remains disabled.");
  if (isAgy15Command(command)) {
    const seen = `${deps.identity(command)}|agy-1.5`;
    if (deps.memo.get(command) === seen) return;
    deps.memo.delete(command);
    deps.codesign(command);
    (deps.verify15Signature ?? realAcpDeps.verify15Signature!)(command);
    deps.memo.set(command, seen);
    return;
  }
  for (const [path, digest] of [[command, ACP_SERVER_SHA], [join(dirname(command), "localharness_external"), ACP_HARNESS_SHA]] as const) {
    const seen = `${deps.identity(path)}|${digest}`;
    if (deps.memo.get(path) === seen) continue;
    deps.memo.delete(path);
    if (deps.hash(path) !== digest) throw new Error("ACP runtime hash mismatch; no process started.");
    deps.codesign(path);
    deps.memo.set(path, seen);
  }
}
