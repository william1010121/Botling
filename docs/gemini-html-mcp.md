# Gemini app connection (html_preview / html_render over Local MCP)

The Gemini Mac app can call Botling's HTML renderer through its **Local MCP** connector. Botling must be open.
Owner request 2026-12-15 (「我想要讓 gemini 桌面版可以用」 html_render / html_preview, returning PNG and HTML files to that
app); the owner showed the app's `Connectors → + Custom → Connect to an MCP server → Local MCP` dialog (Name,
Description, Command, "Allow full file access").

## Set up

1. Botling: Settings → Engine setup → **Gemini app** → turn on **Gemini app connection (Local MCP)**.
2. Copy the command shown there (copy icon). It is `~/.local/bin/botling-html-mcp` as an absolute path, for example
   `/Users/<you>/.local/bin/botling-html-mcp`.
3. Gemini Mac app: Connectors → + Custom → Local MCP. Name `Botling HTML`, Description
   `Render offline HTML/SVG to PNG and files via Botling`, Command: paste. Leave "Allow full file access" off: the shim
   and the default output folder are inside `~/.local`, which the app's default sandbox allows.
4. Gemini caches tool definitions: after a Botling update that changes them, reconnect the connector in Gemini.

### Gemini CLI (fallback, not built into the app)

Gemini CLI can start the same shim from `~/.gemini/settings.json`:

```json
{ "mcpServers": { "botling-html": { "command": "/Users/<you>/.local/bin/botling-html-mcp", "timeout": 30000, "trust": false } } }
```

It could also use `httpUrl` with the port and token in `~/.local/share/botling/html-mcp.json`, but both change on every
Botling start, so the shim is the stable choice.

## How it works

```
Gemini.app (sandbox) ─ spawns ─> ~/.local/bin/botling-html-mcp   (/bin/sh + curl, one JSON-RPC line in, one out)
                                   └─ POST http://127.0.0.1:<port>/mcp, config from ~/.local/share/botling/html-mcp.curlrc
                                        └─ botlingd core: renderDocument + captureHtmlPreview (the chat's renderer)
```

Code: `desktop/src/core/outside-mcp/` — `server.ts` (loopback endpoint), `html-tools.ts` (the two tools),
`install.ts` (shim and connection files), `service.ts` (the switch). UI: `desktop/src/renderer/GeminiConnectionSettings.tsx`.

## Tools

- `html_preview {html | file, theme?: "light" | "dark"}` → a text block with the measurements and diagnostics
  (`contentHeight`, `console`, `pageErrors`, `blockedRequests`, overflow warnings) and an `image` block (PNG, 728 px
  wide, the chat's preview width; there is no `width` argument).
- `html_render {html | file, name, theme?}` → writes `<name>.html` (the self-contained offline document, styles and
  assets inlined as in chat) and `<name>.png` to the output folder, and answers with a text block holding both absolute
  paths plus the measurements, and the PNG as an `image` block. The same name again replaces that pair.

Whether the Gemini app passes MCP `image` blocks to the model is not documented; the paths always come with it.
`resource_link` blocks are not sent (older MCP clients reject unknown content types).

## Security decisions

- **Off by default.** settings.json `htmlMcpEnabled` must be a literal `true`; a missing, damaged or other value is off.
  While off nothing listens and no connection file exists. The three keys (`htmlMcp`, `htmlMcpOutputDir`,
  `htmlMcpReadRoot`) are machine settings: only this Mac's own window can change them.
- **Who may call.** `127.0.0.1` only, OS-chosen port. `Host` must be `127.0.0.1:<port>` or `localhost:<port>`
  (no DNS rebinding); any `Origin` header is refused (no web page); `Authorization: Bearer <token>` with a 256-bit
  random token compared in constant time; only `POST /mcp` with `application/json`; bodies up to 128 KiB.
- **Token.** New on every start (each time the switch goes on, and each Botling start). Kept only in
  `~/.local/share/botling/html-mcp.json` and `html-mcp.curlrc` (0600, folder 0700). Never in the shim, a command line
  (`ps`), a log or an error. curl is told `noproxy "*"` so a proxy setting cannot see it. Turning off or quitting
  removes both files, but only while they still hold this run's token (a newer core's stay).
- **Shim.** `~/.local/bin/botling-html-mcp`, 0755, rewritten only when it differs, left in place when turned off (it
  then answers "Botling is not running…" with the request's id instead of Gemini timing out).
- **Output.** `name` must match `^[A-Za-z0-9_-]{1,64}$`; the caller never picks a folder or extension. Files are staged
  beside the target with `O_EXCL | O_NOFOLLOW`, checked (same dev:ino, folder still canonical, switch still on) and
  renamed into place; a symlink at the target is replaced, not followed. Files 0644; the default folder
  `~/.local/share/botling/html-out` is made 0700. A chosen output folder must exist.
- **`file` input.** Read only inside the readable folder (Settings; default: the output folder) through the chat's
  `html-file.ts` checks: absolute `.html/.htm/.svg`, no `..`, canonical path, no symlinked file or folder escaping, no
  dot folders, `O_NOFOLLOW`, one link, same dev:ino; assets beside it likewise.
- **Network.** The renderer is the chat's: offline Chromium, every request aborted, DNS mapped to nothing, CSP.
- **Time and load.** One capture runs at a time (shared queue with chat); at most one running and one waiting from
  outside, more are told Botling is busy. Each call answers within 20 s (Gemini's Local MCP gives up at about 25 s); a
  render past that is told to stop.
- **Known trust limit.** Any program running as the same macOS user can read the 0600 files and call the endpoint
  (the same trust as the Antigravity tool bridge).

## Open risks

- The Local MCP option, its sandbox rules and the 25 s limit are not in Google's documentation (community sources,
  2026-10 to 2026-12) and may change.
- Not verified on the owner's Mac: that the sandboxed shim may run `/usr/bin/curl` and reach `127.0.0.1`, and whether the
  app shows `image` blocks to the model.
- A cold Chrome start plus a heavy page can pass 20 s; the call then fails with a clear message and can be retried.
