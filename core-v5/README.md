# Botling v5 core

The core runs on macOS or Linux with Node 24.2+ and a single daemon per state directory.

```sh
npm ci
npm test
npm run check:loc
npm start
```

The daemon defaults to `~/.botling-core-v5`, `botling.sock` in that directory, and HTTP on
`127.0.0.1:4177`. Set `BOTLING_STATE_DIR` and `BOTLING_PORT` to override those defaults. The
state directory must be private to the daemon user. Workers default to the in-process Mock
engine. Set `engine` to `claude`, `codex`, or `agy` when dispatching real work. The native
engines use `BOTLING_WORKSPACE` as their working directory, defaulting to the daemon's cwd.
Claude uses the official Agent SDK and its bundled CLI. Codex requires `codex app-server`
on PATH and Antigravity requires `agy acp` on PATH. Authenticate each CLI before using it.
Native permission prompts use the existing project approvals endpoint.

The queue waits for the previous worker's process group to exit before starting the next.
An unconfirmed native exit sets `halted` in snapshots and leaves queued work untouched,
including after restart. Running work whose daemon exited is marked failed at startup.

For local clients the Unix socket accepts `Host: localhost`:

```sh
curl --unix-socket ~/.botling-core-v5/botling.sock http://localhost/api/bots \
  -H 'Content-Type: application/json' -d '{"id":"demo","name":"Demo"}'
```

Set `BOTLING_ACCESS_JSON` to require Cloudflare Access JWTs on HTTP API requests. Keep the
Unix socket for local administration. Configure the Cloudflare Tunnel origin to
`http://127.0.0.1:4177` (or `BOTLING_PORT`) only with Access mode enabled. Protect `/remote`,
`/remote/*`, and `/api/*` with the same Access application. Restrict ingress to those paths
and use a catch-all 404. Never route `/mcp` or the separate MCP listener through the Tunnel.

Open `https://<access-host>/remote` on the phone. The app supports adding it to the home
screen where the browser offers that action. It requires a network connection and keeps
project data in page memory. It reconnects using EventSource and reloads the selected
snapshot on SSE notifications or when the page becomes visible. If the session expires,
choose **重新登入** to open the Access sign-in flow again.

Example configuration with placeholder issuer, audience, and JWT subjects:

```json
{
  "issuer": "https://team.cloudflareaccess.com",
  "audience": "application-audience",
  "grants": [
    {"subject": "access-subject-id", "projectIds": ["demo"], "permissions": ["reply"]},
    {"subject": "operator-subject-id", "projectIds": ["demo"], "permissions": ["approve"]}
  ]
}
```

| Method and path | JSON body or response |
| --- | --- |
| POST `/api/bots` | `{id, name}` (local only) |
| GET `/api/bots` | Readable projects with `id`, `name`, `latestMessage` (up to 160 characters or null), `activeWorkers` (queued + running), and `pendingApprovals` |
| GET `/api/bots/:id/snapshot` | Project, up to 100 messages, active workers, pending approvals, queue `halted`, and action permissions. Pass `?before=<nextBefore>` for older messages when `nextBefore` is present and non-null. |
| POST `/api/bots/:id/messages` | `{requestId, text}` (requires reply grant) |
| POST `/api/bots/:id/workers` | `{requestId, task, engine?}` (local only) |
| POST `/api/bots/:id/approvals` | `{kind, prompt}` (local only) |
| POST `/api/approvals/:id` | `{kind:"reply", version, text}` or `{kind:"approve", version, decision:"allow"\|"deny"}` |
| GET `/api/events` | SSE. On `ready` or `refresh`, fetch snapshots. On `changed`, fetch snapshots for the listed project IDs. On `plugins`, local clients can refresh the plugin inventory. |
| GET `/api/plugins` | Active revisions, six contribution slots, guide and skill paths (local only). |
| POST `/api/plugins/:id/commands/:cmd` | JSON input, with JSON result (local only). |
| POST `/api/plugins/reload` | Send `{}`. Returns `{rejected: string[]}` with the IDs of candidates that failed (local only). |

A repeated message or dispatch with the same request ID and payload returns the original
record. Reusing that request ID with a different payload returns 409. Approval rights follow
the stored card kind. Repeating the same version and decision as the original actor returns
the recorded result.

## Plugins

The daemon loads each plugin from a directory named for its `pluginId`. The bundled examples live
under `core-v5/plugins/`. Put installed plugins under `BOTLING_STATE_DIR/plugins/`. To develop a
plugin, set `BOTLING_PLUGIN_DEV_DIR` to an existing directory that contains your plugin directory.
The dev directory is watched recursively. For any given ID, discovery selects dev, installed,
then builtin. Invalid candidates retain the active revision. Removing an override lets the next
source take over. Removing the last source deactivates the plugin.

A `manifest.json` declares `pluginId`, a SemVer `version`, the six contribution slots and optional
`guides` and `skills` arrays of relative file paths. `entry` points to the TypeScript or JavaScript
module that exports `commands` and `tools` objects keyed by contribution ID. A command takes a JSON
value. A tool supplies a description, roles, JSON Schema and an `invoke(input, context)` function.
Each handler validates its inputs and returns a JSON-compatible result. The examples show both
entry shapes.

esbuild resolves relative source imports from a captured snapshot. The isolated runner supports
JavaScript and promises, with time limits and an empty environment. Plugin handlers receive JSON
values and MCP's scoped context. Write any reusable dependencies as modules in the plugin
directory. The manifest, code, guide and skill files share a content-hashed revision. Guide and skill
files are materialized in the daemon's private staging directory for its lifetime.

Use the local Unix socket through the CLI:

```sh
node src/daemon.ts plugin list
node src/daemon.ts plugin run report-sample report.render '{"title":"Weekly report"}'
node src/daemon.ts plugin guide report-sample
node src/daemon.ts plugin skill report-sample skills/report/SKILL.md
node src/daemon.ts plugin reload
```

The reload command exits with status 1 when any candidate is rejected. Both builtin and installed
sources can be resampled with this command. The report sample exercises CLI, MCP, chat card
metadata and guides. The deps sample exposes a dependency inventory through its own command and tab.

Trusted embedded callers can register in-process handlers with
`daemon.plugins.load(manifest, handlers, tools)` and restore a previously registered revision
with `daemon.plugins.activate(pluginId, revision)`.

The daemon starts a separate, ephemeral loopback listener for the native engine `/mcp`
endpoint. It uses short-lived, project- and role-scoped bearer credentials issued to
native sessions. Trusted coordinator code can obtain a scoped connection through
`daemon.coordinatorMcp(projectId)` and revoke it when the session ends. The coordinator
can call `app_handoff` with the worker request shape above. A worker can call
`app_task_checkpoint` with `{requestId, text}` to persist progress for its own work item.
Antigravity forwards MCP over a local stdio bridge. Claude and Codex use MCP over HTTP.
