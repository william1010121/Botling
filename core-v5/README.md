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
state directory must be private to the daemon user. Use `node src/daemon.ts --ssh`
with an explicit `BOTLING_STATE_DIR` for a supervised SSH pilot. It serves product
HTTP only on its mode-0600 Unix socket, advertises the SSH capability on that socket,
and stays running when SSH disconnects. Workers default to the in-process Mock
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

## Desktop M2 pilot

The separate desktop entry starts the coordinator on the pilot socket. The pilot uses the
mock adapter by default. Set `BOTLING_CORE_V5_ENGINE=codex`, `claude`, or `agy` on the
pilot launcher to try an installed native adapter in the pilot workspace. For an externally
managed `node src/daemon.ts --desktop` process the equivalent variable is
`BOTLING_COORDINATOR_ENGINE`. A completed turn saves the session for the next turn.
Cleanly cancelled turns settle after the engine group exits. A turn interrupted by an
unclean daemon exit is recorded as interrupted, and a project with an unconfirmed native
group stays halted across restarts pending an operator's investigation.

The bundled `pilot-sample` proves the tab, chat-card and pin contracts. The active revision
comes from `plugin list`. The local socket operator can create persistent examples by POSTing
to `/api/bots/:id/frame-records` with `pluginId`, `revision`, `id`, `slot` (`chatCards` or
`pinItems`), `contribution` (`pilot-sample.card` or `pilot-sample.pin`), `fallback` and
`data: {"text":"Pilot sample"}`. A card also needs the numeric `messageId` from that project.
The pilot confirms each frame command in its own UI. The same sandboxed command can run
via `node src/daemon.ts plugin run pilot-sample pilot-sample.inspect null`.

### Rehearse a v3 import

Use a full v3 backup and explicit project IDs. The exporter requires the backup's
`backupAt` marker, opens it read-only, and uses the existing message codec and
content-ref checks. From the checkout root:

```sh
desktop/node_modules/.bin/esbuild desktop/scripts/export-core-v5-rehearsal.ts \
  --bundle --platform=node --format=cjs --outfile=desktop/out/export-core-v5-rehearsal.cjs
node desktop/out/export-core-v5-rehearsal.cjs /path/to/v3-backup.db /path/to/new-export.json bot-id
node core-v5/scripts/import-rehearsal.ts /path/to/new-export.json /path/to/staged-assets /tmp/new-pilot-state
```

Stage approved attachment bytes in the asset directory under their plain SHA-256 filenames.
The importer verifies the hashes and prints the project/message ID mapping, order,
attachment hashes and archived waiting counts. Missing legacy refs appear as unavailable.
Settings, legacy message payloads, list data and waiting state are kept in the rehearsal
archive. Importing does not activate old grants, reopen old decisions, or start turns for
imported messages. Connect through `BOTLING_CORE_V5_EXTERNAL_STATE` after starting a desktop
daemon on that new state with a separate approved workspace. An operator must keep v3
and v5 writes separate. Each import uses a new destination.

### Tier 1 pilot plugins

The daemon discovers the Tier 1 packages in `plugins/`. Use `node src/daemon.ts plugin list` to see the active revisions. Each stored card or pin names the revision that created it. The pilot shell displays its saved fallback when that revision is unavailable.

| Package | Pilot surface |
| --- | --- |
| `botling.note` | Tab and `note.outline` command/MCP tool for supplied Note Markdown, including cell IDs and routes |
| `botling.board` | Saved pin chip and its text, via `board.pin` |
| `botling.cards` | Static web preview card with a text fallback, via `cards.preview` |
| `botling.catchup` | Saved summary bullets, via `catchup.summary` |
| `botling.routines` | Tab for supplied schedules and commands for listing and computing state changes |
| `report` | Saved report summary, inline `report.build`, and a local file builder |
| `botling.orchestration` | `orchestration.rules` returns the bundled rule data |
| `botling.design` | `/design` declaration and command metadata |

The Note database, the routine scheduler, automatic catch-up generation, and legacy component services still run through their desktop paths. The pilot displays saved records and validates the data its plugins consume.

For a full local report with figures, diagrams, math, and embedded images, run
`node plugins/report/cli.mjs --build-report body.html output.html`. The file builder prints warnings
and a link to the result. See [the report guide](plugins/report/guide.md) for other modes and the Chromium option.
