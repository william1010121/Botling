// The files the Gemini Mac app's "Local MCP" connection needs, all under ~/.local (the folder the Gemini app's default
// sandbox lets a Local MCP command use):
//   ~/.local/bin/botling-html-mcp            the stdio shim Gemini starts (sh + curl, 0755); left in place when turned off
//   ~/.local/share/botling/html-mcp.json     {port, token} for other clients (Gemini CLI), 0600
//   ~/.local/share/botling/html-mcp.curlrc   curl's config for the shim (url, bearer header, no proxy), 0600
// ~/.local/share/botling is 0700. The secret is written only to those two files (never to the shim, a log or a command
// line: `ps` would show it), and both go when the connection is turned off or Botling quits.
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../durable/atomic";

export type HtmlMcpPaths = {
  /** ~/.local/share/botling: the connection files (0700). */
  shareDir: string;
  config: string;
  curlrc: string;
  /** ~/.local/bin: the shim's folder (shared with other tools; never re-moded). */
  binDir: string;
  /** What the user pastes into Gemini's "Command" field. */
  shim: string;
  /** Where html_render writes when no folder is chosen in Settings. */
  defaultOutput: string;
};

export const SHIM_NAME = "botling-html-mcp";

export function htmlMcpPaths(home: string = homedir()): HtmlMcpPaths {
  const shareDir = join(home, ".local", "share", "botling");
  const binDir = join(home, ".local", "bin");
  return {
    shareDir, binDir,
    config: join(shareDir, "html-mcp.json"),
    curlrc: join(shareDir, "html-mcp.curlrc"),
    shim: join(binDir, SHIM_NAME),
    defaultOutput: join(shareDir, "html-out"),
  };
}

/** A path inside a single-quoted sh word. */
const shQuote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * The stdio shim: each JSON-RPC line from Gemini goes to Botling's loopback endpoint with curl (`-K` reads the url and
 * the bearer header from the 0600 curlrc, so the token never appears in `ps`), and the one-line answer goes back. A
 * notification (HTTP 202) prints nothing. When Botling is closed or the connection is off, a request gets a JSON-RPC
 * error with its id, so Gemini shows why instead of waiting for its timeout.
 */
export function shimScript(curlrc: string): string {
  return `#!/bin/sh
# Botling HTML (MCP over stdio). Written by Botling: Settings > Engine setup > Gemini app.
# Forwards each JSON-RPC line to Botling on 127.0.0.1. Needs Botling open with the connection on.
RC=${shQuote(curlrc)}
CURL=/usr/bin/curl
[ -x "$CURL" ] || CURL=curl
fail() {
  id=$(printf '%s' "$1" | sed -nE 's/.*"id"[[:space:]]*:[[:space:]]*("[^"]*"|-?[0-9]+).*/\\1/p')
  [ -n "$id" ] && printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"%s"}}\\n' "$id" "$2"
}
while IFS= read -r line || [ -n "$line" ]; do
  [ -z "$line" ] && continue
  if [ ! -r "$RC" ]; then fail "$line" "Botling is not running, or its Gemini app connection is off (Botling: Settings > Engine setup)."; continue; fi
  out=$(printf '%s' "$line" | "$CURL" -K "$RC" --data-binary @- -w '\\n%{http_code}' 2>/dev/null)
  code=$(printf '%s' "$out" | tail -n 1)
  case "$code" in
    200) printf '%s\\n' "$out" | sed '$d' ;;
    202) ;;
    401) fail "$line" "Botling refused the connection key. Turn the Gemini app connection off and on in Botling, then retry." ;;
    *) fail "$line" "Botling is not running, or its Gemini app connection is off (Botling: Settings > Engine setup)." ;;
  esac
done
`;
}

/** curl's config for the shim: one request to the endpoint, never through a proxy (a proxy would see the token). */
export function curlConfig(port: number, token: string): string {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535 || !/^[0-9a-f]{64}$/.test(token)) throw new Error("Invalid connection.");
  return [
    `url = "http://127.0.0.1:${port}/mcp"`,
    `request = "POST"`,
    `header = "Authorization: Bearer ${token}"`,
    `header = "Content-Type: application/json"`,
    `header = "Accept: application/json"`,
    `noproxy = "*"`,
    `proto = "=http"`,
    `max-time = 30`,
    `silent`,
    "",
  ].join("\n");
}

/**
 * Write `name` in the canonical folder `dir` as a whole new file (the shared atomic writer: staged beside it with O_EXCL,
 * same dev:ino, one rename; a symlink at the target is replaced, never followed). The folder must be a real folder that
 * is still the one resolved, checked before staging and again right before the rename together with `checkStill` (CS-02).
 */
export function writeFileStaged(dir: string, name: string, data: string | Buffer, mode: number, checkStill?: () => void): string {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(name) || name.startsWith(".")) throw new Error("Invalid file name.");
  const folder = lstatSync(dir, { bigint: true });
  if (!folder.isDirectory() || realpathSync.native(dir) !== dir) throw new Error("Output folder unavailable.");
  const check = () => {
    const now = lstatSync(dir, { bigint: true });
    if (!now.isDirectory() || now.dev !== folder.dev || now.ino !== folder.ino || realpathSync.native(dir) !== dir) throw new Error("Output folder changed.");
    checkStill?.();
  };
  const target = join(dir, name);
  writeFileAtomic(target, data, check, mode);
  return target;
}

/** A folder Botling owns: made if missing, a real folder (not a link), mode `mode`; its canonical path. */
export function ownedFolder(path: string, mode: number): string {
  mkdirSync(path, { recursive: true, mode });
  const stat = lstatSync(path);
  if (!stat.isDirectory()) throw new Error(`${path} is not a folder.`);
  if ((stat.mode & 0o777) !== mode) chmodSync(path, mode);
  return realpathSync.native(path);
}

/** Write the shim (only when it differs from what is there) and the connection files for `port` and `token`. */
export function writeConnection(paths: HtmlMcpPaths, port: number, token: string): void {
  const share = ownedFolder(paths.shareDir, 0o700);
  mkdirSync(paths.binDir, { recursive: true });
  const bin = realpathSync.native(paths.binDir);
  const script = shimScript(join(share, "html-mcp.curlrc"));
  let current: string | null = null;
  try {
    const stat = lstatSync(paths.shim);
    if (stat.isFile() && (stat.mode & 0o777) === 0o755) current = readFileSync(paths.shim, "utf8");
  } catch { current = null; }
  if (current !== script) writeFileStaged(bin, "botling-html-mcp", script, 0o755);
  writeFileStaged(share, "html-mcp.curlrc", curlConfig(port, token), 0o600);
  writeFileStaged(share, "html-mcp.json", JSON.stringify({ port, token, url: `http://127.0.0.1:${port}/mcp` }) + "\n", 0o600);
}

/**
 * Remove the connection files, but only while they still hold this run's `token`: a newer Botling core (a hot swap, a
 * second start) that already wrote its own keeps them. The shim stays: with no curlrc it answers "Botling is not running".
 */
export function removeConnection(paths: HtmlMcpPaths, token: string): boolean {
  let held: unknown;
  try { held = JSON.parse(readFileSync(paths.config, "utf8")); } catch { held = null; }
  const ours = !!held && typeof held === "object" && (held as { token?: unknown }).token === token;
  if (!ours) return false;
  rmSync(paths.curlrc, { force: true });
  rmSync(paths.config, { force: true });
  return true;
}
