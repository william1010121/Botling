# Botling desktop (React + TypeScript + Electron)

Developer shell updates: [renderer build/watch and Cmd+R workflow](docs/renderer-development.md).

Current line: **4.x** (`package.json` version `4.0.0`). The app is still named **Botling 3** (`productName`, app id
`io.github.william1010121.Botling3`, data folder `<appData>/Botling 3`); 4.x ships on the `-v4` update channel (see
[`docs/release-v3.md`](../docs/release-v3.md)). The 2.x phase-by-phase build history, decisions and spike verdicts
that used to fill this file are in [`docs/history.md`](../docs/history.md); how to work in this repo is in
[`AGENTS.md`](../AGENTS.md) and [`docs/code-standards.md`](../docs/code-standards.md).

`desktop/` builds, tests and packages without the archived Swift 1.x tree (`Sources/`, `Tests/`, `Package.swift`). The
shared character art is in `desktop/assets/avatars-static`. Web/src is *bundled from source* into the desktop's chat frame
(its packages come from `desktop/node_modules`); `Web/src/contract.json` is read (for the shared `ccb.save` limit), never written.

## Core desktop pilot

From the checkout, install the isolated daemon's dependencies and launch the pilot:

```sh
npm ci --prefix core-v5
cd desktop
npm run build
npm start -- --core-v5
```

`BOTLING_CORE_V5=1` is equivalent to the flag. The pilot uses separate Electron
user data, session data and a single-instance lock under `/tmp/botling-pilot-<uid>`.
Its private `state/` holds the Unix socket, SQLite database and installed plugins.
App-managed workers run in `workspace/`. The OS may clean these temporary directories.

The launcher starts Node 24.2+ from PATH, or from `BOTLING_CORE_V5_NODE`. Use
`BOTLING_CORE_V5_ROOT` for an alternate core-v5 checkout with dependencies installed.
The Electron app closes its own daemon on exit. The daemon serves product APIs over
the Unix socket and keeps the separate loopback MCP listener. If an independently
managed daemon is already running against a private pilot fixture directory, launch with
`BOTLING_CORE_V5_EXTERNAL_STATE=/absolute/private/fixture` to use its `botling.sock`.
Use a separate test workspace and state for that daemon. The app leaves its lifecycle
to its operator.

### Core Pilot updates

The Pilot title bar's update menu reloads the UI, restarts the app-managed local
Core, or opens the Main bot's App restart confirmation.

- To override the shell, put `index.html`, `pilot.js` and `pilot.css` in
  `<profile>/pilot-overrides/`. Keep the HTML references to `./index.js` and
  `./index.css`. These URLs serve the override files. Reloading the UI reads
  the three files as a set and falls back to the bundled shell if any fails validation.
- To override the local Core, stage a runnable Core v5 tree (including its
  dependencies) at `<profile>/core-override/` with entry point `src/daemon.ts`.
  The Pilot uses its usual Node executable. Each Core start checks the override
  and uses the normal runtime when the override is absent or fails validation.

The override roots must be owned by the current user with mode `0700`.
Use regular files owned by that user and keep them free of symlinks and group or
world write permissions. The Pilot profile is the `profile/` directory inside
its data root (`BOTLING_CORE_V5_DATA_DIR` when set).

### Surface OS pilot

The local pilot opens Chat, Note, Research OS and Design Duel as peer workspaces. AI Event
Center shows unviewed P0/P2 deliveries from its latest page and pending P1 decisions.
Routines uses the daemon's existing schedule controls. Surface URLs retain the project,
Surface and optional entity, so Back and Forward restore the same view and thread scope.

Use a private fixture project and grant each opted-in Surface using the
[Core v5 socket pilot setup](../core-v5/README.md#surface-os-socket-pilot). Seed Research OS
there if the project needs audit data. The timeline uses dependency stages because the
audit records carry observation times. Scoped thread sends and Design Duel execution
require a private daemon with a verified adapter and a project-bound workspace.

### Packaged rehearsal

On a Mac, from `desktop/`:

```sh
node scripts/verify-core-pilot.mjs
```

The script builds an ad-hoc signed unpacked **Botling Core Pilot.app** under
`BOTLING_DIST_DIR` or `dist-pilot/`, then checks its asar, bundled Node and nine
Tier 1 plugins. It launches a hidden Electron window with a disposable profile and
an isolated SQLite database. It requires no Node on the app's PATH and checks that
the renderer receives the plugin inventory over preload IPC and the daemon's Unix
socket. Use `--verify-only` to repeat the smoke against an existing unpacked build.
Start the normal pilot window with `--core-v5` or `BOTLING_CORE_V5=1`. A packaged
build uses its own Node and core runtime.

### SSH rehearsal

Deploy the matching `core-v5/` checkout on a machine you control, install its
production dependencies with `npm ci --omit=dev --prefix core-v5`, and use Node
24.2+ on the remote service and SSH login PATH. Run this under a supervisor as
the SSH login user, with a separate private state directory and workspace:

```sh
BOTLING_STATE_DIR=/home/operator/.botling-pilot BOTLING_WORKSPACE=/home/operator/workspace \
  node core-v5/src/daemon.ts --ssh
```

Connect from the desktop:

```sh
BOTLING_CORE_V5_SSH_HOST=operator@host.example \
BOTLING_CORE_V5_SSH_SOCKET=/home/operator/.botling-pilot/botling.sock \
  npm start -- --core-v5
```

Set `BOTLING_CORE_V5_SSH_PORT` for a nonstandard SSH port. The remote SSH
policy must allow local stream-local forwarding and an SSH command session.
The app requires an
existing trusted host key and SSH agent or default key, and accepts a literal
hostname or IPv4 address with optional user. The dedicated connection ignores
SSH config files so aliases cannot add forwards, proxies, or multiplexing.
Use the canonical remote path without symlinks. The local and remote socket
files are mode 0600 in private directories owned by their respective users.
The app verifies the remote path in the SSH session, requires the compatible
SSH-mode API, and reconnects after the previous SSH process has exited.
It opens no product TCP listener or TCP forward. The daemon keeps its separate
private loopback MCP listener for native engines. Closing the desktop disconnects
the tunnel while the remote service continues running.

Project writes and imported attachment downloads use the same Unix HTTP API.
The pilot connects to an operator-provisioned service. Automatic installation
and upgrades, native workspace parity, and a live production-host rehearsal
remain cutover gates. See [remote server design](../docs/remote-server-ssh.md).

### Default and rollback

`node scripts/package.mjs --dir --with-core-pilot` builds a daily-shaped
candidate with both runtimes. The packaged default is stamped by
`botlingCorePilotDefault` in `electron-builder.config.cjs`, currently `false`.
The signed-off candidate can select v5 by changing that value to `true`; the
same setting includes the v5 resources. The v5 default uses a separate durable
`Botling Core Pilot` directory under the OS app data directory. Set an
absolute private `BOTLING_CORE_V5_DATA_DIR` to rehearse against a dedicated
durable location ahead of that switch. The standalone pilot keeps its explicit
launch flag and separate bundle identity.

For the daily-shaped bundle, `--core-v3` or `BOTLING_CORE_V5=0` takes precedence
over the stamp and v5 opt-ins. Headless `--botlingd` and the report CLI take
precedence over desktop selection. Before transferring write ownership, freeze
v3 writes, drain the outbox and active turns, confirm process-group exit, and
verify the final export and backup. For rollback, freeze v5 writes and retain
its database and assets. Replay the verified incremental import or retain those
writes for recovery before resuming writes on v3. Keep a runnable v3 installer
and snapshots through the signed-off rollback window.

## Removed features

Temporary teams (the `<team>` tag, `core/teams.ts`, the built-in `ccb-teams` plugin, the Now card's team
rows, `teams.updated` and the snapshot's `teams`) and group chats ("New group", the `group` role,
`groups.create/edit/delete`, `GroupChats`) were removed on the user's decision. The main bot uses
subagents instead of teams. Nothing on disk is deleted: old `runs/`, `plugins/ccb-teams/`,
`teams.v1-backup/`, `groups.json` and `groups/` stay as they are and are never read. @ call-ins,
bots' @, hand-offs, the shared chat of several heads and subagent rows are separate features and stay.

## Updates and first open

First open on macOS (Open Anyway, quarantine): [First open / 首次開啟](../docs/first-open.md).

Releases are found, downloaded and installed by **electron-updater** against GitHub Releases. The channel is `v<major>`
of the app version (`desktop/release-channel.cjs`): 3.x follows `v3`, 4.x follows `v4`; the feed is `<channel>-mac.yml`.
Updates check at most every 6 hours; Settings → Updates has **Check now**. **Download update** and **Restart to update**
are separate clicks, and an ordinary quit never installs. Running work is saved and resumed after the restart
(`core/restart-continuation.ts`). macOS updates need a Developer ID signed and notarized build (the release workflow does
that); an ad-hoc signed development build cannot update itself. Releases are macOS arm64 only. How to cut a release:
[`docs/release-v3.md`](../docs/release-v3.md). Update-failure recovery and rollback details are in
[`docs/history.md`](../docs/history.md) ("Updates (2.1.0)").

## Run it

Keep build, test and download caches beside the checkout (choose a volume with enough free space):

```sh
cd desktop
mkdir -p .cache/npm .cache/electron .cache/tmp
export npm_config_cache="$PWD/.cache/npm"
export electron_config_cache="$PWD/.cache/electron"  # not ELECTRON_CACHE
export TMPDIR="$PWD/.cache/tmp"
export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
npm install
```

| Command | What it does |
| --- | --- |
| `npm run dev:fake` | Build and open the app with the fake CLI (no usage). |
| `npm run dev` | Same with the real `claude` CLI in harmless mode — `--safe-mode`, no tools, no MCP, no saved session (`BOTLING_HARMLESS=0` makes it a real bot that asks before tools). |
| `npm run build` | Bundle main, preload, core and renderer into `out/` (not committed). |
| `npm test` | Unit tests (vitest, real processes) then Electron end-to-end tests (Playwright). The full suite, run before a release. |
| `npm run test:live` | Three short real `claude` turns through the long-lived head (spends a little usage). |
| `npm run test:live:codex` | One real Codex turn and one real two-head claim (three turns; Codex gets a throwaway `CODEX_HOME` with a copy of `auth.json` only). |
| `npm run test:live:3a` | Phase 3a's real checks: claude hearing a message mid-turn, a monitored command through `codex app-server`'s `command/exec`, a Catch-up summary by `codex exec` (same throwaway `CODEX_HOME`). |
| `npm run typecheck` | `tsc --noEmit`. Not run on the Mac: use `scripts/remote-test.sh <sha> --typecheck-only` (see `AGENTS.md`). |
| `npm run link-deps` | Link `node_modules` to the shared install in a new worktree (`scripts/link-deps.sh`). |
| `npm run lint` / `lint:update` | Lint baseline check (`scripts/lint/check.mjs`) / update the baseline. |
| `npm run release:check` / `test:release` | Release metadata check / its node tests (`docs/release-v3.md`). |
| `npm run build:plugins` | Build the shipped plugins into `out/builtin-plugins/`. To hot-update Reports in a running app, turn on Developer mode and run `desktop/scripts/push-builtin-plugin.sh botling.report` from the checkout root. The next `--build-report` invocation uses the validated push, and the core refreshes the guide link under `<core data>/plugin-guides/botling.report`. Pass `--remove` to restore the shipped copy. |
| `npm run dist:mac` | Build out/, then electron-builder: `dist/mac-arm64/Botling 3.app`, `dist/Botling-3-<version>-mac-arm64.zip`, `.dmg` and `<channel>-mac.yml` (ad-hoc signed unless a Developer ID is given). `npm run dist:dir` builds only the unpacked app. macOS arm64 only. |
| `npm run test:packaged` | Packaged smoke and delivery tests (after `npm run dist:mac`; `BOTLING_PACKAGED_APP=<…/Botling 3.app>` for another copy). |

Since Phase 3b the build also writes `out/host/host.mjs` (Web/host/src/host.ts) and `out/host/check-plugin.cjs` (the plugin check, the command Maintainer runs).

Data goes to `$BOTLING_DATA_DIR`, by default `desktop/.data/` in development (ignored by git) and
`<appData>/Botling 3` when packaged. The core's part is `<data>/core/`, in the Swift app's layout
(below); Electron's own profile, partitions and caches are under `<data>/electron/`. Tests use
throwaway folders in `desktop/.cache/test-data/`.

Import: an ordinary **packaged** app imports `~/.claudecodebot` on its first start (read-only).
A development
run imports only what `BOTLING_IMPORT_FROM=/path/to/a/1.x/folder` names, so `npm run dev*` and the
tests never read the real folder. Try it on a copy: `BOTLING_IMPORT_FROM=… BOTLING_DATA_DIR=.tmp/try npm run dev:fake`.

Other knobs (all optional): `BOTLING_APPROVAL_TIMEOUT_MS` (default 10 min, as 1.x),
`BOTLING_IDLE_MS` (a head tidies and sleeps after 30 min idle), `BOTLING_TIDY_TIMEOUT_MS` (the tidy
turn's limit, 5 min), `BOTLING_QUIT_TIDY_MS` (how long an awake bot may tidy when the app quits; unset: no limit, as
in 1.x; 0: no tidy), `BOTLING_LANGUAGES` (system languages,
set by main, for the reply language when settings.json names none), `BOTLING_INTERRUPT_GRACE_MS` (how long Stop
waits for claude before ending the tree, 2 s), `BOTLING_HARMLESS=0` (real tools, CLAUDE.md, MCP and
saved sessions in `npm run dev`), `BOTLING_HARMLESS_TOOLS=Bash` (tools that exist in harmless mode),
`BOTLING_MODEL`, `BOTLING_CLAUDE_PATH`, and for Codex heads `BOTLING_CODEX_PATH` (default `codex`),
`BOTLING_CODEX_MODEL`, `BOTLING_CODEX_EFFORT` (low … xhigh), `BOTLING_CLAIM_WAIT_MS` (how long the second
head waits for the lead's first words, 20 s as 1.x), `BOTLING_FAKE_CODEX` (the fake app-server, set by
main for `dev:fake`), `BOTLING_ROUTINE_TICK_MS` (how often routines are checked, 15 s; 0: never),
`BOTLING_COMPONENT_SCAN_MS` (how often the component library is looked at for changes, 1.5 s),
`BOTLING_PLAIN_SHELL=1` (component
commands run with `/bin/sh -c` instead of 1.x's login shell `zsh -lc`; the tests set it so they never
read the user's shell files). A real Codex head reads the user's own `~/.codex` (or `CODEX_HOME`) like 1.x; the
thread's approval policy and sandbox are always said explicitly. Since Phase 3b: `BOTLING_NODE_PATH`
(the Node that runs the plugin host; default: the core's own runtime — under Electron, Electron run as
Node, development only), `BOTLING_GIT_PATH` (git for the plugin library; default: Homebrew's, then
`/usr/bin/git` only when the developer tools are installed), `BOTLING_MOCK_KEYCHAIN=1` (safeStorage
uses Chromium's mock keychain: the e2e tests set it, so they never touch the login keychain),
`BOTLING_TEST_SEAL_KEY` (a headless core — the unit tests — seals secrets with this key instead of
safeStorage; without it and without Electron, secrets cannot be kept). Since Phase 5b: `BOTLING_TEST_UPDATE_FEED`
(a JSON file standing in for GitHub's releases list, unpackaged only), `BOTLING_CHECK_COMMAND` (set by main:
the plugin check Maintainer is told to run, `'<electron>' [<desktop>] --check-plugin`).

**A packaged build ignores the test-only variables** (`src/main/packaged.ts`, dropped before main reads
anything, so the core never sees them either): every `BOTLING_TEST_*` and `FAKE_*`, `BOTLING_FAKE_CLI`,
`BOTLING_FAKE_CODEX`, `BOTLING_MOCK_KEYCHAIN`, `BOTLING_NO_EXTERNAL`, `BOTLING_HIDDEN`, `BOTLING_QUIET`,
`BOTLING_QUIT_ON_CLOSE`, `BOTLING_HARMLESS`, `BOTLING_HARMLESS_TOOLS`, `BOTLING_PLUGIN_HOST`,
`BOTLING_PLAIN_SHELL`, `BOTLING_SHOT_COMMAND`, `BOTLING_CHECK_COMMAND` and `ELECTRON_RUN_AS_NODE`; it always
runs the real CLIs as a real bot (`BOTLING_AGENT=claude`, `BOTLING_HARMLESS=0`, as 1.x). The rest (data
folder, import source, CLI paths, models, timeouts) are the user's knobs and still apply.

A bot gets two heads from bot.json's `heads` key in 1.x's format (`{"engines":["claude","codex"],
"answerWith":"both"}`, kept by the import), or with the `heads.set` command (there is no Settings page
yet). A bot whose `engine` is `codex` has a Codex head only.

In the fake CLI (`npm run dev:fake`) a message can start with a directive: `/tool ls -la` (asks to run
it: try Allow once / Don't allow), `/tool:WebFetch https://x` (a tool that can be "always" allowed),
`/slow` (streams until Stop), `/stubborn` (ignores Stop and SIGTERM: the tree is killed), `/card`,
`/crash`, `/resume` (says which session it runs and whether it was resumed), `/choices`, `/task`,
`/react <message id>`, `/agent` (a subagent that reads a file and
reports), `/bgagent` and `/bgagent:silent` (a background subagent that reports later in claude's own
turn, which says something or only `<no-reply/>`). App notes in a message (`(App: …` paragraphs) are
not echoed; the tidy note is answered `OK` after writing the memory file it names.
`FAKE_CLAUDE_INPUT=<file>` logs every message the fake reads (what claude would see). Both fakes also
take `/say <text>` (reply exactly that, e.g. a `<handoff>` tag) and `/solo <words>` (with two heads, the
head that hears the other's words first says only `<no-reply/>`), and answer work the other head
hands over ("Did it: <task>"; `/handoff:claude <task>` as the task hands it on) and hand-backs
("Done: <reply>"); since Phase 3b handed-over `/slow …` works until interrupted (Codex: until steered,
then "Answered you: …"), the resume note is answered "Carried on: finished the handed work.", and work
the app hands over ("(From the main bot) …", Maintainer's jobs) is answered "On it." without echoing its
tags. `FAKE_CODEX_WORKER_GATE=<file>`: a worker reports only once that file exists. Since Phase 3a: `/linger <words>` (says "Thinking it over." before a tool call, takes
`FAKE_CLAUDE_LINGER_MS`, then "You said: …", with "(heard mid-turn: N)" when the other head's words
came meanwhile); the other head's words that arrive while a turn runs are read into it (logged with
`midTurn: true`), or — `FAKE_CLAUDE_NO_ABSORB=1`, what real claude did for a text-only turn — answered
in a turn of their own (`<no-reply/>` after `FAKE_CLAUDE_NOTE_MS`); messages sent with a `uuid` get
`command_lifecycle` queued/started lines.

The fake Codex (`test/fixtures/fake-codex.mjs`) speaks app-server's JSON-RPC: `/tool <cmd>` (asks
first), `/slow`, `/choices`, `/worker <task>` (an app-managed worker that reports after
`FAKE_CODEX_WORKER_MS`; `/slowworker`, `/failworker` in the task), report turns that record an
`app_task_checkpoint` (`/nocheckpoint` in the report: none), and a tidy done through a worker.
`FAKE_CODEX_INPUT=<file>` logs every turn input, steer, report and thread start. Since Phase 3a:
`/monitor <cmd>` (app_monitor_start; `command/exec` really runs the command, `command/exec/terminate`
ends it; the `app_monitor_result` wake answers "Monitor <status>, exit <code>: <stdout>"), `/routine
<json>` (app_routines with those arguments), and `exec …` as Catch-up runs it (bullets citing the last
three messages; `FAKE_CODEX_EXEC_LOG`, `FAKE_CODEX_EXEC_FAIL=1`, `FAKE_CODEX_EXEC_MS`).

## Architecture as built

```
┌────────── app page: app://botling/index.html (sandbox, contextIsolation, no Node) ──────────────┐
│ React chrome (App.tsx): left column of bots (BotRow), header, banners                          │
│ WorkspaceStore (epoch/seq, resync, every bot + the shown chat) · Client (ids, cancel)          │
│ payload.ts: contract views → the ChatState that ChatPayload.swift builds                       │
│  └─ chat frame: app://botling/chat.html (same origin, own CSP, no bridge)                       │
│      Web/src/main.ts unchanged (markdown, KaTeX via ccb-latex, steps, choices, footer…)        │
│      + chat-frame/entry.ts: webkit.messageHandlers shim → postMessage to the app page;          │
│        Phase 0 cards in their bubbles + CardBroker; Stop button; Escape                         │
│        └─ card frames: <iframe sandbox="allow-scripts" src="botling-card://card/<bot>/<msg>/<card>">│
└──────────────── preload: botling.post(envelope) / botling.subscribe(fn) only ──────────────────┘
                 │ ipc "botling:post" / "botling:message"
┌──────────────── main (thin) ─────────────────────────────────────────────────────────────────────┐
│ sender = the app window's main frame · zod · allow-list · request ids scoped per window          │
│ protocols: app:// (APP_CSP; chat.html gets CHAT_CSP) · botling-card:// (card CSP)                │
│ frames: chat.html only as the app page's child, put there by it; cards only from the app page or │
│ the chat page; anything else (a card navigating itself) is refused · accounts (persist:account-*)│
└──────────────── utilityProcess (parentPort) — same code runs on stdio under plain Node ──────────┘
┌──────────────── core (trusted) ──────────────────────────────────────────────────────────────────┐
│ Core: validates again, routes by bot · first start: read-only import of a 1.x folder            │
│ Bot (bot.ts), one per bot: chat.json/bot.json/tasks.json/subagents.json in 1.x's format ·       │
│   one turn at a time (steered) · approvals · reply tags (reply.ts) · tasks.ts · subagents.ts ·    │
│   prompts.ts + briefing.ts (Prompts.swift, wake/tidy, archive) ·                                 │
│   ClaudeHead (agent/head.ts): one long-lived `claude -p --input-format stream-json` per bot,     │
│   own process group, --session-id then --resume, --permission-prompt-tool stdio; stream.ts parses│
│   or CodexHead (agent/codex.ts): one `codex app-server` per bot (CodexSession = the protocol),    │
│   a coordinator with app_handoff workers; codex-threads/<session> keeps the thread and workers   │
│   two heads: the primary Bot + a partner Bot (partner-<engine>/), lines mirrored into one chat;  │
│   heads.ts: hand-off tags, the Conductor (budgets, hand-backs, the limit card), notes            │
│ routines.ts (routines.cron + scheduled-routines.json, the 15 s clock)                            │
│ components/ (library, commands after Allow, pins, pictures by token) · agent/monitors.ts         │
│ ProcessLedger: ends heads a crashed core left · durable/ (atomic files, locks)  │
│ plugins/ (registry, sealed secrets, host client) · maintainer.ts (Maintainer's desk, installs)   │
└──────────────┬───────────────────────────────────────────────────────────────────────────────────┘
               │ JSON-RPC lines on stdio, every message checked (host-client.ts)
┌──────────────┴─ plugin host (untrusted): Web/host/src/host.ts unchanged, own process group ─────────┐
│ every enabled plugin's program part; allow-listed environment (no BOTLING_*, no secrets but each   │
│ plugin's own, in its spec); may ask only what Host API v3 lists (api.ts; each checked in          │
│ plugins/index.ts); exec/spawn run in the host; restarted after 300 ms, the plugin it ran is blamed │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
Secrets: the core asks main (`{botling:"seal"}` on its port) to seal/open with safeStorage; only sealed
bytes reach <core>/plugin-secrets.json. Plugin panels: the app page frames the plugin's web part at
botling-card://page/<token> (sandboxed, PANEL_CSP: inline + blob: scripts, no network).
```

Files: `src/contract/` (the typed contract), `src/core/` (core process: `server.ts` routes,
`bot.ts`, `agent/head.ts` + `agent/stream.ts`, `store/` (records, BotStore, layout, importer),
`agent/runner.ts` = Phase 0's per-turn runner, kept), `src/main/`, `src/preload/`, `src/renderer/`
(React shell, `payload.ts`, `avatars.ts`, `chat-frame/`), `test/unit`, `test/e2e`, `test/live`,
`test/fixtures/fake-claude.mjs` (a stand-in CLI with a per-turn and a long-lived mode),
`test/fixtures/swift-data.ts` (a synthetic 1.x folder).

### Data layout (the Swift app's, `Workspace.Layout`)

```
<core>/main/                chat.json, bot.json, subagents.json, tasks.json, … and the main bot's
                            working folder (memory.md, routines.cron)
<core>/projects.json        Workspace.Project rows {id, name, folder (file URL), avatar, job?}
<core>/projects/<ID>/       each project's or bot's chat files
<core>/bots/<ID>/           a bot of its own's working folder (.bot/memory.md, …)
<core>/settings.json        AppSettings (kept, not used yet)
<core>/import.json          2.0: what the import brought over (its presence = done)
<core>/<bot>/head.json      2.0: {sessionId, started} — the claude session the head resumes
<core>/<bot>/partner-<engine>/   the other head of a two-head bot: its own chat.json (its lines, also
                            in the shared chat.json), subagents.json, bot.json — as 1.x
<core>/codex-threads/<session>   1.x's: the Codex thread a bot session is; .previous-threads,
                            .managed (the tool schema the thread was made with), .workers.json
                            (CodexManagedWorkerRecord: task id, name, instructions, thread, run, …),
                            .monitors.json (CommandMonitor: command, state, exit code, output, wake)
<working folder>/routines.cron, scheduled-routines.json   1.x's: the bot's routines (main: <core>/main/;
                            a project: <project>/.bot/; scheduled-routines.json beside routines.cron)
<core>/<bot>/pins.json      1.x's: the bot's pinned components
<core>/plugins/<plugin>/components/<name>/   the component library (template.html, about.md, …);
                            ccb-components first. The first launch imports 1.x's (text files only)
<core>/approved-commands.json   1.x's format: component commands the user allowed, by folder
                            (2.0 does not import 1.x's: it asks again)
<core>/catchup-summaries.json   1.x's format: ≤ 200 summaries by range; botling.catchup copies it into
                            plugin-data/botling.catchup/summaries.json once and leaves it
<core>/plugins/             1.x's: the plugin library (a git repo once Maintainer gets work): plugins'
                            folders, ccb-components, ccb-core (the component editor agent), PLUGINS.md,
                            and Maintainer's notes (.bot/memory.md)
<core>/plugins.json         1.x's format: disabled, settings (never a secret one), failures, installed
<core>/plugin-secrets.json  2.0: plugins' secret settings, sealed by safeStorage (base64), 0600
<core>/plugin-data/<name>/  1.x's: a program part's storage (ccb.storage)
<core>/component-editor.json    1.x's: hashes of the editor file the app wrote / you chose to keep
<core>/install-staging/     1.x's: a fetched plugin until you answer Install / Don't install
<core>/projects/DEC0DE00-…/     Maintainer's chat files (1.x's fixed id)
<core>/bots/<ID>/           1.x's: a bot of its own's folder (New bot, <new-bot>, a plugin's bots.create);
                            its projects.json row has `job` (and `plugin` when a plugin made it)
<core>/plugins/ccb-teams/   old: the removed temporary teams' agent files; no longer read or made, left alone
<core>/runs/<yyyyMMdd-HHmmss>-<team>/   old: a removed team's run folder; left alone
<core>/removed-bots.json    1.x's: bots plugins made that you removed (`plugin/name`), not made again
<core>/folders.json         1.x's: folders you let Maintainer read (<need-folder>), a list of paths
<core>/bot-mentions.json    1.x's: the bot @s delivered (message, sender, recipient, body, ISO date), ≤ 500
<core>/groups.json          1.x's: group chats ({id, name, members}); groups/<ID>/ each group's chat files (the feature is removed: the files are kept, never read or deleted)
```

bot.json keys 2.0 now writes too: `heads` and `engine` (1.x's); since Phase 3a `routineRuns` (when
each routines.cron job last ran) and `components` (its own list). Chat lines keep 1.x's `displays`
(name, data, at, command, savedAt, id, refresh). Chat lines carry 1.x's `engine`,
`to`, `seenBy` and `decisionID` (and choices their `id`).

Formats follow Swift's `JSONEncoder` as 1.x uses it: dates are **seconds since 2001-01-01**
(`deferredToDate`), UUIDs upper case, URLs as `file://` strings, nil fields left out. 2.0 keeps
every key it does not know as it was, and adds its own (`turnID`, `state`, `cards`, `error`), which
1.x's decoder ignores. Message ids are UUIDs (1.x fails a whole chat.json on one bad id).

### The contract (`src/contract/index.ts`, protocol version 10)

Phase 5a adds, without a version bump (every new field is optional): `component.report` and
`chat.feedback` (main captures the screenshot), `component.revert`, `spec.make`, `spec.act`, `spec.close`,
`spec.wide`, `codex.models`; event `spec.updated` and the snapshot's `spec` (`SpecStateView`);
`MessageView.specs` / `component` / `feedback` / `completionVerification`; `BotView.components` and
`lastActivity`; `ComponentInfoView.working` / `hasPrevious`; `TaskView.helps`; `WaitingItemView.groupId`;
settings' `developerMode` and `developerProject`.

Version 10 (Phase 4c) adds: `groups.create`, `groups.edit`, `groups.delete`; `BotView.role` "group"
with `BotView.members`, `BotView.guest` (a bot answering in its chat now) and `BotView.openTasks`;
`MessageView.sourceId` (the bot that said a line that is not the chat's own); settings' `railCollapsed`
and `pinnedBots`. A group's chat takes the chat commands (`chat.snapshot`, `chat.send`, `chat.choose`,
`chat.answer`, `chat.read`) by its id.

Version 9 (Phase 4b) adds: `bots.create` (New bot), `bots.remove`, `subagent.settle`, `results.list`,
main-only `result.open`; `BotView.job` and `BotView.subagentRows` (`SubagentRowView`: id, title,
status, head, start/end, `unsettledAt`, `settled`, prompt); event `bot.removed`;
settings' `rightPanelCollapsed`. The shared helpers
`resultLinks` (1.x's `Bot.results`), `listedRows` / `settledRows` (`TraceBook.listed` / `.settled`)
live in the contract so the renderer and the core use the same code.

Version 8 (Phase 4a, the main bot's world) adds: main-only `projects.pick` (main's folder picker, then
`projects.add`, which the page may not send: it never names a path), core `projects.add`, `waiting.list`,
`waiting.ignore`, event `waiting.updated` and the snapshot's `waiting` (`{items: [{botId, text,
messageId}], doing: {botId: "In progress" line}}`). Version 7 (Phase 4a) added attachments (`files.pick`
in main, `files.add`, `files.data`, `files.remove`, `attachment.file`, event `files.updated`,
`chat.send` with files only, `chat.answer.images`), plugins' web parts for the chat page (`plugins.web`,
`plugins.loaded`, `plugins.failed`, `plugins.notice`, `plugins.file`) and, without a version bump,
Settings (`settings.get`, `settings.set`, `bot.settings`, `bot.configure`, event `settings.updated`).

Version 6 (Phase 3b) adds: `plugins.list`, `plugins.enable`, `plugins.setting`, `plugins.secret` (a
value goes in, never comes back), `plugins.command`, `plugins.panel` (a panel's web part and settings),
`plugins.call` (a panel's `host.call`; the plugin comes from the frame), event `plugins.updated`, the
snapshot's `plugins`, `card.page.panel`, and `chat.send`'s `stoppedBy` (a plugin's beforeSend stopped the
message: `turnId` is null, `messageId` the notice).

Version 5 (Phase 3a) adds: `routines.list`, `routines.change` and event `routines.updated`;
summaries (since the botling.catchup plugin: the snapshot's `decorations` and event `chat.decorations`,
chat extension v2); `MessageView.displays`, the snapshot's `components` (the library), `pins`,
`floating`, `pinChoices`, events `pins.updated` and `components.updated`; `component.command`,
`component.detail`, `component.save`, `pin.add`, `pin.change`, `pin.arrange`, `pin.command`,
`pin.shown`; main-only `card.page` (a component frame's page) and core-only `card.image` (a picture by
token).

Version 4 (Phase 2b) adds: `chat.send.to` (both, or one head), `heads.set`, `heads.answerWith`,
`handoff.stop`, `rounds.stop`; event `heads.updated`; `BotView.heads`; `MessageView.engine / to /
seenBy / decisionId`; the snapshot's `runs` (every turn under way, with its head and steps) and
`heads` (answerWith, the rounds line, the hand-offs). Below is the Phase 1b description.

- Envelopes: `request {v, id, cmd}`, `cancel {v, cancel}`, `response {v, id, ok, result|error}`,
  `event {v, epoch, seq, event}`. `v` is `PROTOCOL_VERSION` (2); another version gets
  `unsupported_version`, not a guess.
- Every hop validates with zod (`strictObject`: unknown fields are errors, so smuggled ids fail).
- Error codes: `bad_request, unsupported_version, forbidden, not_found, conflict, cancelled,
  core_unavailable, internal`. Exactly one response per request id, including cancelled ones.
- Cancellation cancels the *request* (e.g. `turn.await` stops waiting); `turn.stop` is the
  separate, explicit way to stop work.
- `epoch` is new each time the core starts; `seq` is gapless within an epoch. The renderer applies
  events after its snapshot, buffers those that arrive while a snapshot is in flight, and takes a
  new snapshot on a gap or a new epoch.
- Commands: `chat.snapshot {botId?, haveComponents?}` (every bot + that bot's chat; the component templates are left out, `componentsUnchanged`, when `haveComponents` is still the `componentsStamp` of the list), `chat.send`, `chat.choose`
  (a button on a question: what it does comes from its `action`, never its words), `chat.read`,
  `turn.stop`, `turn.await`, `card.save`, `card.action`, `card.html` (main only). All chat commands name their `botId`.
- Events: `bot.updated` (phase asleep/awake, working, approvals, unread, problem), `message.added`,
  `message.updated`, `turn.started`, `turn.delta`, `turn.steps`, `turn.finished`, `card.updated`,
  `card.acted`. Chat events name their `botId`.
- An approval is a `MessageView` with `choices` (actions `allowOnce`/`alwaysAllow`/`deny`) and
  `approval {tool, expires}`; the reused chat page draws it as its usual choice buttons.


