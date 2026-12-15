// The files the Gemini Mac app's "Local MCP" connection needs, all under ~/.local (the folder the Gemini app's default
// sandbox lets a Local MCP command use):
//   ~/.local/bin/botling-html-mcp          the stdio shim Gemini starts (sh + curl, 0755); left in place when turned off
//   ~/.local/share/botling/html-mcp.json   {port, token, url} (0600): written when turned on, removed when turned off
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type HtmlMcpPaths = {
  /** ~/.local/share/botling. */
  shareDir: string;
  config: string;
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
  return { shareDir, binDir, config: join(shareDir, "html-mcp.json"), shim: join(binDir, SHIM_NAME), defaultOutput: join(shareDir, "html-out") };
}

/** A path inside a single-quoted sh word. */
const shQuote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * The stdio shim: for each JSON-RPC line from Gemini it reads the port and token from html-mcp.json, sends the line to
 * Botling's loopback endpoint with curl, and prints the one-line answer. A notification (HTTP 202) prints nothing. When
 * Botling is closed or the connection is off, a request gets a JSON-RPC error with its id, so Gemini shows why.
 */
export function shimScript(config: string): string {
  return `#!/bin/sh
# Botling HTML (MCP over stdio). Written by Botling: Settings > Engine setup > Gemini app.
# Forwards each JSON-RPC line to Botling on 127.0.0.1. Needs Botling open with the connection on.
CONF=${shQuote(config)}
CURL=/usr/bin/curl
[ -x "$CURL" ] || CURL=curl
OFF="Botling is not running, or its Gemini app connection is off (Botling: Settings > Engine setup)."
fail() {
  id=$(printf '%s' "$1" | sed -nE 's/.*"id"[[:space:]]*:[[:space:]]*("[^"]*"|-?[0-9]+).*/\\1/p')
  [ -n "$id" ] && printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"%s"}}\\n' "$id" "$2"
}
while IFS= read -r line || [ -n "$line" ]; do
  [ -z "$line" ] && continue
  conf=$(cat "$CONF" 2>/dev/null)
  port=$(printf '%s' "$conf" | sed -nE 's/.*"port":([0-9]+).*/\\1/p')
  token=$(printf '%s' "$conf" | sed -nE 's/.*"token":"([0-9a-f]+)".*/\\1/p')
  if [ -z "$port" ] || [ -z "$token" ]; then fail "$line" "$OFF"; continue; fi
  out=$(printf '%s' "$line" | "$CURL" -s --noproxy '*' --max-time 30 -X POST -H "Authorization: Bearer $token" \\
    -H 'Content-Type: application/json' -H 'Accept: application/json' --data-binary @- -w '\\n%{http_code}' "http://127.0.0.1:$port/mcp" 2>/dev/null)
  code=$(printf '%s' "$out" | tail -n 1)
  case "$code" in
    200) printf '%s\\n' "$out" | sed '$d' ;;
    202) ;;
    401) fail "$line" "Botling refused the key. Turn the Gemini app connection off and on in Botling, then retry." ;;
    *) fail "$line" "$OFF" ;;
  esac
done
`;
}

/** Write the shim (0755) and html-mcp.json (0600) for `port` and `token`. */
export function writeConnection(paths: HtmlMcpPaths, port: number, token: string): void {
  mkdirSync(paths.shareDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.binDir, { recursive: true });
  writeFileSync(paths.shim, shimScript(paths.config), { mode: 0o755 });
  chmodSync(paths.shim, 0o755);
  writeFileSync(paths.config, JSON.stringify({ port, token, url: `http://127.0.0.1:${port}/mcp` }) + "\n", { mode: 0o600 });
  chmodSync(paths.config, 0o600);
}

/** Remove html-mcp.json. The shim stays: without the json it answers "Botling is not running". */
export function removeConnection(paths: HtmlMcpPaths): void {
  rmSync(paths.config, { force: true });
}
