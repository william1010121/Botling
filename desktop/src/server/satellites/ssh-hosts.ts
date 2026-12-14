// The `Host` aliases in the user's ssh config, for the satellite setup list. Only `Host` and `Include` are read: every
// other option (HostName, Match, ProxyJump …) is ssh's own business, read through `ssh -G` (ssh.ts). Wildcard patterns,
// negations and aliases ssh.ts would refuse are left out.
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { ALIAS_PATTERN } from "./ssh";

const MAX_FILE = 1 << 20;
const MAX_DEPTH = 16;

/** One config file's text: a regular file within MAX_FILE, opened without blocking (a FIFO named like the file is refused). */
function readConfig(path: string): string | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_FILE) return null;
    const buf = Buffer.alloc(st.size);
    let read = 0;
    while (read < st.size) {
      const n = readSync(fd, buf, read, st.size - read, read);
      if (n <= 0) break;
      read += n;
    }
    return buf.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** `Include` arguments: relative to ~/.ssh, "~/" expanded, `*` and `?` allowed in the last part only. */
function includePaths(pattern: string, sshDir: string, home: string): string[] {
  const full = pattern.startsWith("~/") ? join(home, pattern.slice(2)) : isAbsolute(pattern) ? pattern : join(sshDir, pattern);
  const name = basename(full);
  if (!/[*?]/.test(name)) return [full];
  if (/[*?]/.test(dirname(full))) return [];
  const re = new RegExp(`^${name.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  try {
    return readdirSync(dirname(full)).filter((entry) => re.test(entry) && !entry.startsWith(".")).sort().map((entry) => join(dirname(full), entry));
  } catch {
    return [];
  }
}

/** Splits a config line into its keyword and arguments (`Host a b`, `Host=a`, `"quoted words"`). */
function words(line: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|([^\s"]+)/g;
  const text = line.replace(/^\s*(\S+?)\s*=\s*/, "$1 ");
  for (let m = re.exec(text); m; m = re.exec(text)) out.push(m[1] ?? m[2]!);
  return out;
}

/** The usable `Host` aliases in `configPath` (default ~/.ssh/config) and the files it includes, in order, without repeats. */
export function listHostAliases(configPath = join(homedir(), ".ssh", "config"), home = homedir()): string[] {
  const sshDir = join(home, ".ssh");
  const seen = new Set<string>();
  const visited = new Set<string>();
  const aliases: string[] = [];
  const walk = (path: string, depth: number) => {
    if (depth > MAX_DEPTH || visited.has(path)) return;
    visited.add(path);
    const text = readConfig(path);
    if (text === null) return;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/^\s+/, "");
      if (!line || line.startsWith("#")) continue;
      const [keyword, ...args] = words(line);
      const key = keyword?.toLowerCase();
      if (key === "include") for (const arg of args) for (const file of includePaths(arg, sshDir, home)) walk(file, depth + 1);
      else if (key === "host") {
        for (const alias of args) {
          // ALIAS_PATTERN has no "*", "?" or "!", so wildcard patterns and negations fail it too.
          if (alias.startsWith("-") || !ALIAS_PATTERN.test(alias) || seen.has(alias)) continue;
          seen.add(alias);
          aliases.push(alias);
        }
      }
    }
  };
  walk(configPath, 0);
  return aliases;
}
