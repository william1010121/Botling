# Gemini app connection (html_preview / html_render over Local MCP)

The Gemini Mac app can call Botling's HTML renderer through its **Local MCP** connector. Botling must be open.
Owner request 2026-12-15 (「我想要讓 gemini 桌面版可以用」 html_render / html_preview, returning PNG and HTML files to that
app); the owner showed the app's `Connectors → + Custom → Connect to an MCP server → Local MCP` dialog (Name,
Description, Command, "Allow full file access").

## Set up

1. Nothing to turn on: the connection is always ready while Botling runs (owner decision 2026-12-15: 「拿掉，Botling 啟動就自動準備好」).
   Each Botling start listens on `127.0.0.1` and writes the shim and the connection file.
2. Botling: Settings → Engine setup → **Gemini app**. Copy the command shown there (copy icon). It is `~/.local/bin/botling-html-mcp` as an absolute path, for example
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
                                   └─ POST http://127.0.0.1:<port>/mcp, port and token from ~/.local/share/botling/html-mcp.json
                                        └─ botlingd core: renderDocument + captureHtmlPreview (the chat's renderer)
```

Code: `desktop/src/core/outside-mcp/` — `server.ts` (loopback endpoint), `html-tools.ts` (the two tools),
`install.ts` (shim and connection files), `service.ts` (start at Botling start, stop at quit). UI: `desktop/src/renderer/GeminiConnectionSettings.tsx`.

## Tools

- `html_preview {html, theme?: "light" | "dark"}` → a text block with the measurements and diagnostics
  (`contentHeight`, `console`, `pageErrors`, `blockedRequests`) and an `image` block (PNG, 728 px
  wide, the chat's preview width; there is no `width` argument).
- `html_render {html, name, theme?}` → writes `<name>.html` (the self-contained offline document, styles and
  assets inlined as in chat) and `<name>.png` to the output folder, and answers with a text block holding both absolute
  paths plus the measurements, and the PNG as an `image` block. The same name again replaces that pair.

Whether the Gemini app passes MCP `image` blocks to the model is not documented; the paths always come with it.
`resource_link` blocks are not sent (older MCP clients reject unknown content types).

## Security (kept deliberately small)

User decision 2026-12-15: keep only these three protections; anything more was judged overdone.

- **Token.** The shim reads the port and token from `~/.local/share/botling/html-mcp.json` (0600) and sends
  `Authorization: Bearer <token>`; a missing or wrong token gets 401. One random token per Botling run. The json is
  written when Botling starts and removed when it quits.
- **No browser requests.** Any `Origin` header gets 403, and `Host` must be `127.0.0.1:<port>` or `localhost:<port>`.
- **`name`.** Must match `^[A-Za-z0-9_-]{1,64}$`, so the caller never picks a folder or an extension.

By design, not as extra defense: it listens on `127.0.0.1` only. There is no on/off switch (an old settings.json
`htmlMcpEnabled` key is ignored). `htmlMcpOutputDir` is a machine setting. The output folder is the user's own choice and is not checked beyond existing. Any program running as the
same macOS user can read the json and call the endpoint. The shim (0755) stays after Botling quits; it then answers
"Botling is not running…" with the request's id. Each call answers within 20 s (Gemini gives up at about 25 s).

Which home: `CoreOptions.htmlMcpHome`. The app's own options (`coreProcessOptions`) give the real home only for the real
app (live agent, not a swap's self-check), or `BOTLING_HTML_MCP_HOME` when set; the botlingd test harness sets that to a
temp folder beside the data folder. A Core with no `htmlMcpHome` (one a test builds) starts no connection, so no test
writes or removes the real home's json or shim (`test/unit/html-mcp-home.test.ts`).

## Open risks

- The Local MCP option, its sandbox rules and the 25 s limit are not in Google's documentation (community sources,
  2026-10 to 2026-12) and may change.
- Not verified on the owner's Mac: that the sandboxed shim may run `/usr/bin/curl` and reach `127.0.0.1`, and whether the
  app shows `image` blocks to the model.
- A cold Chrome start plus a heavy page can pass 20 s; the call then fails with a clear message and can be retried.
