// A bounded, read-only view of the coordinator's own files: its working directory, or with `within` only that folder of it
// (a coordinating head's `.bot`, coordinator-scope.ts `codexReadScope`; its `worktrees/` checkouts excluded).
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, type Stats } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { withinOwn } from "../agent/coordinator-scope";

export const APP_READ_PATH_LIMIT = 4096;
export const APP_READ_PAGE_LIMIT = 4096;
const FILE_LIMIT = 1024 * 1024;
const ENTRY_LIMIT = 100;
const SCAN_LIMIT = 1000;
const LIST_BYTES_LIMIT = 28 * 1024;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const protectedName = /^(?:\.env.*|\.?credentials.*|settings\.local\.json|\.botling-signing|\.git|id_(?:rsa|dsa|ecdsa|ed25519.*)|\.pgpass|\.claude\.json|\.ssh|\.aws|\.gnupg|\.npmrc|\.netrc|\.git-credentials|plugin-secrets\.json|auth\.json)$|\.(?:key|pem|p12|p8|pfx|jks|keystore|env)$/i;
const parts = (path: string) => path.split(process.platform === "win32" ? /[\\/]/ : "/");
export const protectedPath = (path: string) => parts(path).some((name) => protectedName.test(name));
const sameInode = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;

function inside(root: string, path: string): string | null {
  const rel = relative(root, path);
  return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) ? null : rel;
}

// Hold the workspace identity for the session, so later replacement of its path cannot grant access.
// `within` undefined: all of `cwd`, as before; null: all of it but `worktrees/`; a folder: only that folder, but its `worktrees/`.
export function workspaceRead(cwd: string, within?: string | null) {
  const scoped = (rel: string) => within === undefined || withinOwn(rel, within);
  const fail = (error: string) => ({ success: false, payload: { error } });
  const unavailable = () => fail("Path unavailable in this bot's workspace.");
  const locateRoot = () => {
    if (!isAbsolute(cwd)) return null;
    try {
      const path = realpathSync.native(cwd);
      const stat = lstatSync(path);
      return stat.isDirectory() ? { path, stat } : null;
    } catch { return null; }
  };
  const root = locateRoot();

  return (args: Record<string, unknown>): { success: boolean; payload: unknown } => {
    const { path, offset = 0, limit = APP_READ_PAGE_LIMIT } = args;
    if (typeof path !== "string" || !path || path.length > APP_READ_PATH_LIMIT || path.includes("\0") ||
        parts(path).includes("..") || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
        typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > APP_READ_PAGE_LIMIT) {
      return fail("Expected a workspace path without '..', a nonnegative offset and a limit of 1–4096.");
    }
    if (!root) return unavailable();
    try {
      const candidate = isAbsolute(path) ? path : join(root.path, path);
      const requested = inside(root.path, candidate) ?? inside(resolve(cwd), candidate);
      if (requested === null || protectedPath(requested) || !scoped(requested)) return unavailable();
      const target = realpathSync.native(candidate);
      const canonical = inside(root.path, target);
      if (canonical === null || protectedPath(canonical) || !scoped(canonical)) return unavailable();

      const before = lstatSync(target);
      const stillAtTarget = () =>
        realpathSync.native(cwd) === root.path && sameInode(root.stat, lstatSync(root.path)) &&
        realpathSync.native(candidate) === target && sameInode(before, lstatSync(target));
      if (before.isDirectory()) {
        if (args.offset !== undefined || args.limit !== undefined) return fail("Offset and limit apply to files only.");
        if (!stillAtTarget()) return unavailable();
        const payload = listDirectory(target);
        return stillAtTarget() ? { success: true, payload } : unavailable();
      }
      if (!before.isFile() || before.nlink !== 1) return unavailable();
      if (before.size > FILE_LIMIT) return fail("Files larger than 1 MiB are unavailable.");
      const fd = openSync(target, READ_FLAGS);
      try {
        const opened = fstatSync(fd);
        if (!opened.isFile() || opened.nlink !== 1 || !sameInode(before, opened) || !stillAtTarget()) return unavailable();
        if (opened.size > FILE_LIMIT) return fail("Files larger than 1 MiB are unavailable.");
        // The extra byte catches growth past the cap. Always check the entire bounded file for binary data.
        const buffer = Buffer.allocUnsafe(opened.size + 1);
        let count = 0;
        while (count < buffer.length) {
          const bytes = readSync(fd, buffer, count, buffer.length - count, null);
          if (bytes === 0) break;
          count += bytes;
        }
        if (count !== opened.size || fstatSync(fd).nlink !== 1 || !stillAtTarget()) return unavailable();
        const content = buffer.subarray(0, count);
        if (content.includes(0)) return fail("Binary files are unavailable.");
        let text: string;
        try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content); }
        catch { return fail("Binary files are unavailable."); }

        const characters = Array.from(text);
        const page = characters.slice(offset, offset + limit);
        const next = offset + page.length;
        return { success: true, payload: { text: page.join(""), next_offset: next < characters.length ? next : null } };
      } finally { closeSync(fd); }
    } catch { return unavailable(); }
  };
}

function listDirectory(path: string) {
  const entries: { name: string; type: "file" | "directory" }[] = [];
  let bytes = 0;
  const directory = opendirSync(path);
  try {
    for (let scanned = 0; scanned < SCAN_LIMIT; scanned++) {
      const entry = directory.readSync();
      if (!entry) return { entries, truncated: false };
      if (protectedName.test(entry.name) || !(entry.isFile() || entry.isDirectory())) continue;
      // Reconfirm entries against the validated pathname. A redirected directory stream
      // must not contribute names from its replacement directory.
      const entryPath = join(path, entry.name);
      const current = lstatSync(entryPath);
      if (current.isFile() !== entry.isFile() || current.isDirectory() !== entry.isDirectory()) continue;
      const item: (typeof entries)[number] = { name: entry.name, type: entry.isFile() ? "file" : "directory" };
      // The Codex tool result contains JSON inside a JSON string.
      bytes += Buffer.byteLength(JSON.stringify(JSON.stringify(item))) + 30;
      if (entries.length === ENTRY_LIMIT || bytes > LIST_BYTES_LIMIT) break;
      entries.push(item);
    }
    return { entries, truncated: true };
  } finally { directory.closeSync(); }
}
