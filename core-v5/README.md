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
| GET `/api/capabilities` | `{desktopProtocol: 1, messageTime, messageMeta}`, plus `coordinator` and `liveSteps` with a coordinator engine, `sshUnix`, `surfaces` and `surfaceDesktop` when enabled (Unix socket only). |
| POST `/api/bots` | `{id, name}` (local only). The Unix socket also accepts the project settings below. |
| PATCH `/api/bots/:id` | Update `name`, `cwd`, `permissionMode`, `defaultWorkerEngine`, `defaultWorkerModel`, or `defaultWorkerEffort` (Unix socket only). |
| GET `/api/bots` | Readable projects with `id`, `name`, `latestMessage` (up to 160 characters or null), `latestAt` (its `createdAt` or null), `activeWorkers` (queued + running), and `pendingApprovals` |
| GET `/api/bots/:id/snapshot` | Project, up to 100 messages, active workers, pending approvals, queue `halted`, and action permissions. Pass `?before=<nextBefore>` for older messages when `nextBefore` is present and non-null, or `?after=<id>` (0 for the start) for the messages after that ID, oldest first, with `nextAfter` for the next page. Each message has `createdAt` (epoch ms; null for rows written before it existed). On the Unix socket, a coordinator reply carries its turn's `steps` (`{id, name, detail?, status: "running"\|"done"\|"failed"}`), a user message whose turn ended without a reply carries that turn's steps, `meta` maps each metadata key to `{value, version}`, and `coordinator.live` adds `seq` and `steps`. |
| POST `/api/bots/:id/messages` | `{requestId, text}` (requires reply grant). The Unix socket also accepts `attachmentIds`. |
| POST `/api/bots/:id/messages/:messageId/meta` | `{key, version, value}` for `replyTo` (a message ID in the same project, or null), `reactions` (`[{emoji, actor}]`), or `choices` (`{options: [{label, detail?}], chosen?, answer?}` or null); `version` is the one last read, 0 for none. Returns `{version}`; a stale version returns 409, and repeating the write that made the current version returns it again (Unix socket only, requires reply grant). |
| POST `/api/bots/:id/attachments` | Upload one file (Unix socket only). Returns 201 with `{id, sha256, name, mimeType, size}`. |
| GET `/api/bots/:id/attachments/:message/:attachment` | Download an attachment by its message ID and attachment index from the snapshot (Unix socket only). |
| POST `/api/bots/:id/workers` | `{requestId, task, engine?}` (local only). The Unix socket also accepts `model` and `effort`. |
| POST `/api/bots/:id/workers/:workerId/cancel` | Request cancellation of a queued or running worker (Unix socket only). |
| POST `/api/bots/:id/approvals` | `{kind, prompt}` (local only) |
| POST `/api/approvals/:id` | `{kind:"reply", version, text}` or `{kind:"approve", version, decision:"allow"\|"deny"}` |
| GET `/api/events` | SSE. On `ready` or `refresh`, fetch snapshots. On `changed`, fetch snapshots for the listed project IDs. On `plugins`, local clients can refresh the plugin inventory. With `?live=1` (Unix socket only) the stream also sends `live` events `{projectId, lane: "coordinator", id, seq, textDelta?, steps?, removed?}` at most every 100 ms per running turn, plus one immediately when the turn ends, before its reply is stored and `changed` is sent: append `textDelta` to the snapshot's `coordinator.live.text`, replace steps by `id`, and delete the step IDs in `removed`, for frames whose `seq` is above the snapshot's. A turn keeps its latest 100 steps; an older one is evicted, announced once in `removed` if a frame carried it, and the latest 1,000 evicted IDs never come back. Step IDs are at most 200 characters: an engine ID that is longer or starts with `#` becomes `#`, its SHA-256, `:` and its first 134 characters. The stored reply keeps those steps, dropping the oldest past 32 KiB of JSON. A stream that falls behind gets `refresh` instead of the queued frames. |
| GET `/api/plugins` | Active revisions, six contribution slots, guide and skill paths (local only). |
| POST `/api/plugins/:id/commands/:cmd` | JSON input, with JSON result (local only). |
| POST `/api/plugins/reload` | Send `{}`. Returns `{rejected: string[]}` with the IDs of candidates that failed (local only). |

A repeated message or dispatch with the same request ID and payload returns the original
record. Reusing that request ID with a different payload returns 409. Approval rights follow
the stored card kind. Repeating the same version and decision as the original actor returns
the recorded result.

`cwd` accepts an existing absolute directory or `null` to use the imported project
folder or daemon workspace. A project uses `ask` by default and can also select
`workspace-write` or `full`. Settings apply to newly started sessions. Worker engine,
model and effort defaults can be cleared with `null`. The coordinator's engine is
independent. `app_handoff` accepts per-dispatch overrides.

The ordinary worker pool allows four simultaneous sessions globally and three
per project. The project coordinator can inspect `app_workers_list`, enqueue
a message with `app_send_message`, or request `app_cancel_task` for one worker.
Workers use `app_notify_owner` to send up to eight reports or questions per run.
Notes wake the configured coordinator immediately. Reports from completed rounds
stay visible after a failed follow-up and wake the coordinator after a clean stop.

Upload a multipart `file` or send an `application/octet-stream` body with
`X-Filename` and `X-Mime-Type` headers. Accepted formats are PNG, JPEG, GIF, WebP,
PDF and UTF-8 text. Send up to 16 attachments and 16 MiB of decoded file bytes
per message. Upload IDs are scoped to their project.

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

## Note in the v3 window with Core v5

The v5 adapter launches the Note extension built by `cd desktop && npm run build`.
The extension reuses the v3 Note database implementation inside the Core v5 process.
The Note tab calls it over the local socket, and the engine's Botling MCP session provides
the same Note as `app_note_*`. Coordinator tools edit their own Note. Workers read their
project's Notes. The files live under `<state>/notes/<projectId>/`. Note events and pictures
use the local socket. An externally managed isolated daemon can load the same extension:

```sh
BOTLING_STATE_DIR=/path/to/private/staging-state BOTLING_COORDINATOR_ENGINE=mock \
  node desktop/out/notes/launch.mjs "$PWD/core-v5/src/daemon.ts" --desktop
```

On each rehearsal rebuild, pass `--notes-dir=/path/to/staged-note-copies` after the three
importer arguments. In that directory make one folder per selected bot with a Note.
Use the v5 ID from the import mapping, or compute it as `v3-` followed by the first 48
hex digits of SHA-256 of the UTF-8 legacy bot ID. Stage its `note.md`, the matching
checkpointed SQLite save of `note.db` if present (an SQLite online backup also works),
and `note-assets/` from the **same frozen v3 backup**. For a v3 sub bot, take the files
from its own sub-bot folder. The source is a staging copy and the destination is a newly
created state directory. The import output includes each staged file's SHA-256 and
reports `note: null` for a bot with no staged Note. Reconcile missing Notes before cutover.

To retain existing margin threads and reading positions, stage a copy of the v3
`plugin-data/botling.note/storage.json` file with the same rehearsal backup. Save the
importer's JSON output as `mapping.json`, then seed the new app data directory before
starting the window:

```sh
node core-v5/scripts/import-note-profile.ts /path/to/staged-storage.json mapping.json /path/to/staging-app-data
```

The target must be the private staging app data directory used by the v5 adapter.
The command rekeys `view:`, `margin:`, and the pending-margin index through the
selected bot IDs. It exclusively creates `v5-adapter/plugin-data/botling.note/storage.json`;
an existing file causes refusal to preserve the profile's current Notes.

The desktop extension preserves frozen card pictures and leaves live card commands
unavailable until the Board bridge supplies the Note card handlers. Paste or drop
image bytes to add them to the Note. Existing absolute image links are kept as written.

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

For Pin Area, stage a copy of v3 `server/plugin-data/botling.pin-area/storage.json`
as `staged-pin-area-storage.json` beside the export. Add `--seed-pin-area <isolated-desktop-profile>`
to the import command. The profile must already exist. The seed uses the import
mapping to write the mapped books into the adapter's plugin data and refuses to
replace existing storage. Run the seed before the desktop opens the profile.

Settings, legacy message payloads, list data and waiting state are kept in the rehearsal
archive. Importing does not activate old grants, reopen old decisions, or start turns for
imported messages. Connect through `BOTLING_CORE_V5_EXTERNAL_STATE` after starting a desktop
daemon on that new state with a separate approved workspace. An operator must keep v3
and v5 writes separate. Each import uses a new destination.

To seed the Pin Bar, place a read-only copy of v3 Board's `storage.json` beside
the export as `staged-board-storage.json`. Append `--seed-board <isolated-profile>`
to the import command and point the desktop window at that profile. Beside the export,
stage `staged-ccb-components/components` and, if present, `staged-ccb-components/scripts`
from v3's component library. The copy keeps each file's contents and owner execute bit.
The report lists files containing old library path references for inspection.
For an import that hashes the Main bot's ID, append `--board-main <selected-v3-id>`
to attach the historical Main book to that imported bot. The importer prints pin,
unmapped pin, and command re-approval counts and refuses to overwrite existing
Board storage or a component library. Both seed options can use the same import
and isolated profile. Use the desktop ApprovalSheet after import.

### Built-in routines

The daemon reads its schedule on startup and every 15 seconds. Use coordinator MCP
`app_routines` with `operation` set to `list`, `create`, `history`, `pause`, `resume`, or
`cancel`. The local Unix socket exposes the same service under `/api/bots/:id/routines`:

| Request | Input |
| --- | --- |
| GET base | Optional `?before=<routine-id>` cursor |
| POST base | `{kind, request_id, task, timezone?, at?, cron?, command?, cooldownMs?}` |
| POST `/control` | `{id, operation}` |
| GET `/:routine/history` | Optional `?before=<epoch-milliseconds>` cursor |

A `once` schedule takes a future ISO-8601 `at` with seconds and an explicit offset. A
`recurring` schedule takes a five-field numeric `cron`. The scheduler stores the IANA
`timezone` and coalesces missed recurring occurrences to the latest due local minute
that day. Once schedules catch up across days. Pause and cancel stop future occurrences,
and resuming a recurring schedule starts from the resume time. Resuming an overdue
`once` routine makes it due immediately, so it fires on the next scheduler tick.
Reuse the same `request_id` to retry a create. If a coordinator is unavailable, the occurrence waits
in SQLite. Queueing the coordinator turn and marking the occurrence delivered share
one transaction. A scheduled chat entry carries `source: "routine"`.

A `watch` takes `cron` and a one-line shell `command`. Its first failure wakes the
coordinator. Further failures wake it after the stored cooldown (six hours by default),
and a passing check re-arms it. Nonzero exit, a timeout, or a line starting with
`ALERT` on either stream constitutes failure. The runner uses `/bin/sh` and a
two-minute timeout. It runs a non-login shell, so settings only in files such as
`~/.zprofile` are unavailable unless exported to the daemon before launch. The
runner inherits the daemon's command environment, prepends the
local and Homebrew bin directories to PATH, and filters out `BOTLING_*` settings
and private engine transport variables. It records the outcome and reason. Shell
output stays out of the stored prompt. A crash during a shell claim leaves the routine
`delivery_uncertain` so the operator can inspect the previous run before replacing it.

Watch execution is opt-in via `BOTLING_ENABLE_WATCH=1`. This authorizes the project's
coordinator to register local commands running as the daemon user. The default watch
directory is `BOTLING_WORKSPACE` or daemon cwd. Set `BOTLING_WATCH_PROJECTS_JSON`
to a JSON object mapping project IDs to existing absolute directories to restrict
watch execution to those projects and give each its own cwd.

For the v3 window with an app-managed Core v5 daemon, set both `BOTLING_ENABLE_WATCH=1`
and `BOTLING_WATCH_PROJECTS_JSON` in the window's launch environment. Build the map from
the approved projects in the staged import, using their v5 IDs and canonical workspace
paths. This launch path requires each entry to match the project's current configured
or imported workspace. System bots, unlisted projects and projects without a matching
directory cannot run watches. An invalid workspace entry is logged and skipped
while Core starts with the remaining projects. Use an isolated checkout or directory as the configured
workspace during rehearsal. The workspace sets the process's cwd. Checks run with
the daemon user's filesystem permissions.

For cutover, keep the imported state offline while saving a copy and exporting its
active routine list by project ID, routine ID, kind, and scheduled time. Start the
v5 adapter (or Core daemon directly) with `BOTLING_PAUSE_ROUTINES_ON_START=1`.
Before routine scheduling or turn recovery starts, Core pauses all active routines
in one transaction. Startup refuses if there are pending or running occurrences,
queued or running routine turns, or routine turns with an unconfirmed exit. Confirm
the source scheduler has stopped and verify the paused list in the window or through
the Routines API. Resume approved IDs individually using the saved list. Remove the
flag on the next launch to preserve those choices. A launch with the flag applies
the hold again, including an app-managed sidecar restart in that window.

For one-way v3 schedule import, add a `routineBackup` field to each chosen project in a
staged rehearsal JSON file. Supply `scheduled` as the version-1 `scheduled-routines.json`
object. Supply `cron` as the text of `routines.cron` and `timezone` as the file's original
IANA zone. Optional `routineRuns` and `routineWatches` preserve last-run and cooldown data
from the v3 settings. The importer converts Swift timestamps, keeps legacy IDs, and
preserves uncertain claims. Start only one scheduler against the imported workload.

### Scoped plugin host effects

A plugin declares the capabilities it needs in its manifest, such as `records`,
`workers`, `events`, `slots`, `hooks`, and `workspace-fs`. The local socket operator grants a subset to one
project and one active revision through POST `/api/bots/:id/plugin-grants`, with
`{pluginId, revision, capabilities, workerScopes?}`. For `workers`, name the
allowed execution scopes in `workerScopes`. Use an empty capability array to revoke.
A changed or removed revision loses its old grant.

A bound frame command, recognized slash command, or coordinator MCP plugin tool can
return `{value?, hostEffects: [...]}`. The host validates and runs up to eight effects
in one SQLite transaction. It returns `{value, effects}` to the caller. The host derives
project, plugin, revision and caller from the invocation. Unscoped CLI commands return
ordinary JSON. Effect scopes and the active revision are checked again after the handler
returns and before its effects run.

- `records.get/list/put/remove` provide project and plugin namespaced storage. The
  store allows 256 keys per namespace and 8 KiB of JSON-escaped UTF-8 per value.
  Mutations use an expected `version`, starting at 0 for a new key. Deletions retain
  a version so an old update cannot recreate a record.
- `workers.handoff/list/get/cancel` take an explicitly granted `scope`. Handoff uses
  a `requestId` per scope. A queued worker rechecks its grant at start. Running work
  stops on revocation, and the scheduler waits for its process group to exit
  before starting the next worker. Status and a bounded terminal report are
  available through the same scope.
- `slots.getTab/setTab` and `slots.getFrame/putFrame/removeFrame` use contributions
  declared by that plugin. Writes use an expected `version` and allow 2 KiB of
  JSON data. A chat card references a message in the same project. Socket
  snapshots include tab state, cards, and pins with their saved revision.
- GET `/api/bots/:id/plugin-events?pluginId=…&revision=…` streams project-scoped
  invalidations with an `events` grant. URL-encode the revision. Refetch the
  relevant snapshot on connection and on change. Revoking the grant or changing
  the revision closes its stream.
- The socket composer dispatches registered exact slash tokens through
  `/api/bots/:id/messages`. The handler receives the remainder of the input and
  host-provided `projectId` and `requestId`. Receipts and effects commit together;
  replaying the request returns the previous result. Unregistered text uses the
  ordinary chat path.

### Turn hooks and workspace files

Declare `capabilities: ["hooks"]` and `hooks: [{"id":"beforeTurn"}]` in a
manifest and export `hooks.beforeTurn` from the plugin entry. Each project
grants hook access to the exact revision. The same grant enables a summary of
the manifest's staged `guides` and `skills` paths. The coordinator and public
workers dispatch hooks at their turn or job boundary. Plugin-owned worker
transcripts stay in their original execution scope.

- `beforeTurn({projectId, role, messageId?, workerId?, text})` may return
  `promptPrefix`, `systemAppend` (or `systemPrompt`), and `hostEffects`.
  Additions have a 16 KiB escaped UTF-8 budget per plugin and 32 KiB per turn.
  Claude receives the addition as a plain SDK system prompt. Codex and ACP
  sessions receive a separate context block in the first turn input.
- `afterTurn({projectId, role, messageId?, workerId?, status, replyText?})` runs
  after the result is saved. The reply is capped at 16 KiB.
- `onUsage({projectId, role, engine, model?, timestamp, ...tokens})` runs on
  each received usage event. Possible readings are `inputTokens`,
  `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `contextUsed`, and
  `contextLimit`. Agy's ACP `usage_update` supplies context readings.
  The latest snapshot includes `usageTelemetry` per engine and calculates
  Pilot's `engineUsage` fraction when the event includes a context limit.
  `/api/events` signals the snapshot change through the existing project
  invalidation. Hooks run with bounded execution time, and failures are isolated.

For workspace file effects, declare and grant `workspace-fs`. Use an explicit
project `cwd` and a project-relative path under the existing
`.bot/plugins/<pluginId>/` directory for the calling plugin. The host
refuses symlinks, hard links and non-regular files.

- `{op: "fs.read", path, maxBytes?}` returns `{content, sha256}` for UTF-8
  text or `null` for a missing file.
- `{op: "fs.write", path, content, expectedSha256?}` returns `{sha256}`.
  Pass the previously read hash for an optimistic update or `null` to require
  a missing file. The host writes by same-directory atomic replacement.
- Each read or write is limited to 64 KiB and runs as the sole effect in its
  invocation. Use a frame command, MCP tool, or hook. A workspace effect is
  refused inside a durable slash transaction.
- A `beforeTurn` hook can return a single `fs.read` effect and then receive
  its result array as the second argument on a continuation call. Return
  the prompt additions from that call.

### Tier 1 pilot plugins

The daemon discovers the Tier 1 packages in `plugins/`. Use `node src/daemon.ts plugin list` to see the active revisions. Each stored card or pin names the revision that created it. The pilot shell displays its saved fallback when that revision is unavailable.

| Package | Pilot surface |
| --- | --- |
| `botling.note` | Tab and `note.outline` command/MCP tool for supplied Note Markdown, including cell IDs and routes |
| `botling.board` | Saved pin chip and its text, via `board.pin` |
| `botling.cards` | Static web preview card with a text fallback, via `cards.preview` |
| `botling.catchup` | Saved summary bullets, via `catchup.summary` |
| `report` | Saved report summary, inline `report.build`, and a local file builder |
| `botling.orchestration` | `orchestration.rules` returns the bundled rule data |
| `botling.design` | `/design` declaration and command metadata |

The Note database, automatic catch-up generation, and legacy component services still run through their desktop paths. The pilot displays saved records and validates the data its plugins consume.

For a full local report with figures, diagrams, math, and embedded images, run
`node plugins/report/cli.mjs --build-report body.html output.html`. The file builder prints warnings
and a link to the result. See [the report guide](plugins/report/guide.md) for other modes and the Chromium option.

### Surface OS socket pilot

Use a dedicated local v5 daemon and a fresh private state directory. Surface APIs are opt-in
on its Unix socket. Chat's existing message and slash routes, including `/design`, and Note's
outline endpoint remain available. To stop the pilot, stop the daemon and retain its state
directory. Relaunch with the flag to recover the same state.

```sh
PILOT_STATE=$(mktemp -d /tmp/botling-surface.XXXXXX)
BOTLING_STATE_DIR="$PILOT_STATE" BOTLING_ENABLE_SURFACES=1 node src/daemon.ts --desktop
```

Keep the launcher stdin open. Use the socket at `$PILOT_STATE/botling.sock` from another shell.
Create a project with `POST /api/bots`. Read `GET /api/plugins` for revision IDs and grant each
selected plugin via `POST /api/bots/:id/plugin-grants` with
`{"pluginId":"research-os","revision":"<active revision>","capabilities":["surfaces"]}`.
Send the same identifiers with `capabilities: []` to revoke.

All paths below start with `/api/bots/:id`.

| Method and path | Behavior |
| --- | --- |
| GET `/surfaces` | List Chat and plugin Surfaces with grants and optional frame routes. |
| POST `/surfaces/open` | Get a deep link using `{"target":{"surfaceId":"research-os","entityId":"…"}}`. The entity ID is optional. |
| GET `/surfaces/:surface/view` | Read entity state, source freshness, links and the tab projection. Supports `?entity=…` or `?before=…`. |
| GET `/surfaces/:surface/thread` | Read the selected Surface's conversation. Use `nextBefore` for older turns. |
| POST `/surfaces/:surface/thread` | Send `{requestId,text,entityId?}` to a scoped thread. `POST /surfaces/:surface/messages` is the earlier alias. Chat uses its existing message handler. |
| POST `/surfaces/emit` | Send `{requestId,kind,target,refs?,input?,expectedVersion?}`. Commands are `create`, `link`, `confirm`, and `observe`. |
| GET `/surfaces/:surface/jobs/:worker` | Read a scoped job receipt and report. POST `/cancel` with `{}` to cancel a job. |
| GET `/surfaces/changes` | Subscribe to local Surface invalidations. On reconnect, refetch the selected View, Thread or Event Center. |
| GET `/event-center` | Read P0–P2 deliveries and pending decisions. Use `?after=<cursor>` for updates or `?before=<nextBefore>` for older deliveries. Group duplicate reminders by `deliveryId`. |
| POST `/event-center/events` | Submit `{sourceEventId,target,event,historical?}` as the local producer. Historical mode performs silent replay. |
| GET `/event-center/decisions/:decision` | Read a decision. POST `/resolve` with `{expectedVersion,optionId,requestId}` or POST `/withdraw` with `{expectedVersion,requestId}`. The earlier POST route without `/resolve` also accepts answers. |

The desktop socket advertises `surfaceDesktop: true` when the shell can use these routes.
Its `GET /api/events?surfaces=1` stream sends the same Chat and plugin invalidations plus
Surface updates. The plain event stream retains its existing behavior.

Seed the read-only audit summary into the pilot with
`node scripts/seed-surface-pilot.ts "$PILOT_STATE/botling.sock" demo`. The command prints the
canonical workstream IDs and can be rerun. Each record carries its source and observation time.
To record an observation, send `kind:"observe"` and
`input: {runId,cohort,metric,sourceSeq,observedAt,done,total,evidence}`, where evidence is a
`{surfaceId,entityId,version?}` reference. To open a P1 chart gate, submit
`event: {kind:"decision",gate:"last-epoch",evidence,options,dueAt?}` with evidence references
and choices shaped as `{id,label,result:"approved"|"rejected"}`.

For the Design Duel pilot, create a `design-duel-pilot` entity with `input: {title,brief}` and
optional same-project Chat references. Open the returned entity, then submit
`{requestId,kind:"confirm",target,expectedVersion:1}`. With a verified adapter, confirmation
queues the scoped job in the same SQLite transaction as the state change.

The standalone launcher enables the Views and local commands. Surface execution requires a
verified adapter supplied by a trusted embedder using
`startDaemon({…,surfacePilot:{verifiedAdapter,workspaces}})`. Each enabled project uses its
own canonical workspace and bound MCP grant. An unavailable execution profile appears as
`verified-engine-required`.

### Pilot HTML visuals

The bundled chart skill is available through `node src/daemon.ts plugin skill botling.cards skills/chart/SKILL.md`.
Its relative recipes and data fixtures are materialized alongside it. HTML/SVG previews and attachments also
work for visuals that do not use a chart recipe.

- `html_preview({ html, width?, theme? })` returns a PNG and JSON diagnostics with the measured CSS height,
  screenshot height, console output, page errors and blocked request count. Preview uses sandboxed Chromium
  via Playwright, with an isolated offline context and a bounded render deadline. It uses installed Chrome
  at the standard macOS path, Playwright's Chromium, or an executable configured on the daemon with
  `BOTLING_HTML_CHROMIUM`. On a host without Chromium, install it with
  `npx playwright-core install chromium` or configure a sandbox-capable executable.
- `html_render({ html, title, requestId })` attaches a self-contained visual to the live Chat or Surface Thread
  turn. Core returns its reference. Retrying the same request ID and content returns the same reference.
  Visual inputs have a 48 KiB JSON-encoded HTML field budget. Each turn may have up to eight attachments.
  Serve images as data URLs and keep script, markup and styles inline.

Pilot loads references from the local socket through its dedicated iframe protocol. The document has an
opaque origin and offline CSP. It reports its height to the parent and can use `prefers-color-scheme` to
follow the Pilot theme.

### Sub bots on the v3 frontend

The desktop adapter lists sub bots under their parent. They have independent
chat and workers. `POST /api/bots/:parent/sub-bots` on the local socket creates a
discussion or a chat sub bot. A chat can take a first task or active public
workers owned by the parent. Moving a worker keeps its execution session and
approval prompts on the original bot and routes its new reports and questions to
the sub bot. The coordinator can also call `app_create_sub_bot`.

`POST /api/bots/:id/sub-bots/close` archives the sub bot, preserves its data and
returns borrowed workers to their original bot. Stop its own active work and
pause its routines before closing. Imported workflows are available as history.
Finish or stop running workflows in v3 before cutover. The workflow planner,
review and execution lifecycle stay in v3.

For a staged v3 rebuild, use `desktop/scripts/select-rehearsal-projects.py`
in place of the previous `export-selected.py`. It takes the staged backup
directory as its first argument. Keep the existing attachment reconciliation and
bundle preparation, including `archived.sourceProfile` on each exported bot.
A single bundle resolves its parent links automatically. For the existing
multi-batch rebuild, point the import runner at this checkout's importer and
append `--defer-sub-bots` to each import invocation. After merging the batches
and remapping the system IDs, run the following on the new staging DB.

```sh
node core-v5/scripts/import-rehearsal.ts --link-sub-bots "$work/v5-rebuilt-state"
```

The command validates that every imported child has a selected top-level parent.
Verify the resulting parent links and workflow history before switching data dirs.
