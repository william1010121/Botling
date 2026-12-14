# SSH satellites: workers on the user's other machines (design P, phase 1)

Status: **design, final for phase 1** (2026-12-15). Nothing below is built yet. Tier: Tier 1 for this surface only
(`docs/plugin-tiers.md`). Release: 4.x minor, behind an experimental switch, with a security review before general
release (decided 2026-12-15).

History: written 2026-12-01 as design O (card D2: the window switches a whole workspace to a remote `botlingd`). Rewritten
2026-12-15 as design P after the spike (`.bot/artifacts/remote-botlingd-spike/report.md`), the tool survey
(`.bot/artifacts/remote-botlingd-spike/packages.md`) and the T3 Code study (`.bot/artifacts/remote-botlingd-spike/t3code.md`).
The user decisions behind it are quoted in "Decisions". The card plan is `.bot/artifacts/remote-botlingd-spike/cards.md`.

Statements about the code name the file they come from. **(design)** marks a decision of this document, **(measured)** a
number from the spike, **(unverified)** something nobody has tried yet.

## What it is

The user's Mac stays the **primary**: its `botlingd` keeps every bot, chat, memory, Note, routine, plugin setting and every
head turn. Other machines the user owns (Linux only in phase 1) are **satellites**: they run the **same `botlingd`** in a
satellite mode, show no bots of their own, and do one thing for the primary: run **workers** in folders the user allowed,
and serve those folders' bytes.

A head reaches a satellite only through `app_handoff` with a new `host` parameter. Everything else about a worker is what it
is today: the receipt comes back at once with a `task_id`, the report arrives later as `<app_task_result>`, and
`app_send_message` / `app_cancel_task` work by `task_id`.

```
 user's Mac                                                         satellite (Linux)
 ──────────                                                         ─────────────────
 window ── frames ──▶ primary botlingd ──────────────────┐
 (FeLink, local       ├─ bots, chats, memory, heads      │ own ControlMaster (ssh, BatchMode, strict host keys)
  socket only)        ├─ satellite manager (ssh) ────────┼══ ssh ══▶ sshd
                      └─ peer link (frames, role peer) ──┘   -O forward: local 0600 socket ─▶ botlingd.sock
                                                                      satellite botlingd (systemd user unit)
                                                                      ├─ workers (claude / codex / agy CLIs)
                                                                      └─ peer.content.read in allowed folders
```

- **The window connects only to the primary**, exactly as today. It never dials a satellite. Satellites appear in the
  window as entries of `welcome.servers` and as a host badge on a worker.
- **The SSH manager lives in the primary `botlingd`, not in Electron main** **(design)**. The primary keeps running turns
  when the window is closed; a satellite worker's report must reach the head then too.
- **Transport:** the user's own OpenSSH (`/usr/bin/ssh`) with Botling's own ControlPath, `-O forward` of the satellite's
  `botlingd.sock` to a 0600 Unix socket on the Mac. **No TCP port is opened on either side.** No new npm runtime
  dependency (`packages.md` §1).
- **Protocol:** the existing frame protocol (`desktop/src/protocol/`), plus a `peer` role, `peer.*` contract commands
  sent as `req` (`peer.worker.*`, `peer.content.read`), and a `peer:` stream (see "Protocol additions").

## Decisions (2026-12-15)

| # | Question (2026-12-01) | Decided 2026-12-15 |
|---|---|---|
| — | Architecture | **P.** The Mac is the primary `botlingd`; other machines are satellites running the same `botlingd`. Phase 1: only workers run on satellites, through `app_handoff` `host`; heads stay on the Mac. The SSH manager lives in the primary `botlingd`. |
| 1 | Which remotes | **Linux only.** The Mac remote is dropped for now (user decision); `launchd` `gui/<uid>`, TCC and Keychain over SSH (`packages.md` §4, T3 #17936) are not designed here. |
| 2 | Node on the remote | **The app provides a pinned Node** (official Node 24 LTS tarball, `linux-x64` / `linux-arm64`, SHA-256 pinned in the app) under `~/.botling/node-<version>/`. A Node the user installed is never used. |
| 3 | "Same version" | **`<package version>+<bundle sha256>`**, written as `version` in the install. Upload only when it differs. |
| 4 | Byte path | **Frames**, not SSH exec: `peer.content.read` requests with the existing `res.part` chunking. |
| 5 | Dev-server ports | **Forward only when the user asks** (a card button; `ssh -O forward -L 127.0.0.1:<free>:localhost:<port>` on the same master). Never automatic. Not in the phase 1 core cards. |
| 6 | One remote or several | **Superseded by P.** The window has one link (the primary); any number of satellites are listed in `welcome.servers`. |
| 7 | Where project folders live | **Only on the satellite** (cloned or created there). Nothing is pushed from the Mac; the removed git-bundle path is not revived. |
| 8 | Release gating | **4.x behind an experimental switch**, security review before general release. |
| — | Approval per handoff | **None.** The user: 「只要設定好那台就放行，不用批准」 (once a machine is set up, let it through, no approval). See "Security: what the user accepted". |

## Where each thing lives

| Thing | Where |
|---|---|
| Bots, chats, heads, memory, Note, routines, plugin settings | Primary (Mac) |
| Head turns (all bots, including a project bot whose folder is on a satellite) | Primary. The head works on a satellite folder only through workers it hands off there and through `peer.content.read` previews. |
| Worker started with `host` | Satellite `botlingd`, cwd = the chosen allowed folder, engine CLI run on the satellite |
| Worker transcript | Satellite keeps the original; the primary mirrors it read-only in the existing worker log format (T3 `PeerThreadRelay`) |
| Engine sign-in (`claude`, `codex login`, `agy`) | On the satellite, by the user. The app never copies credentials. |
| Git, worktrees, `isolated_git` | Satellite |
| File bytes for previews | Satellite `peer.content.read`, relayed by the primary to the window |
| Satellite list, allowed folders, names | Primary `server.db` (written at setup) and a copy of that satellite's own allowed folders in the satellite's config. **The satellite's copy is the one enforced**; the primary offers as places only the folders the satellite lists in its peer `welcome` (`peer.folders`), so the two lists cannot drift into a start the satellite refuses. Changing folders re-runs setup step 4 over SSH. |

## Setup and version match

All steps run over the app's own SSH master **(design; steps 2–6 measured in the spike with a transient unit)**:

1. **Platform check:** `uname -sm` and `getconf GNU_LIBC_VERSION` (glibc ≥ 2.28 for Node 24); refuse musl and other
   systems with a clear message. The tools later steps need are required here too: `flock` (util-linux), `tar`, `xz`,
   `sha256sum`, `mktemp`, `readlink` and `mv`; a host without one is refused before anything is written. GNU `mv -T` is
   required but not probed: a `mv` without `-T` (BusyBox) fails the install at the final move, `current` untouched
   **(R07 decision)**.
2. **Node:** if `~/.botling/node-<pinned>/` is missing, download the pinned tarball on the satellite (`curl` or `wget`) or,
   when it cannot reach nodejs.org, download on the Mac and upload (about 31–35 MB). Verify against the SHA-256 **the app
   carries**, never against a `SHASUMS256.txt` fetched from the same site. The dev script that bumps the pin verifies
   `SHASUMS256.txt.asc` with `gpgv` and `nodejs/release-keys`. R07 (`desktop/src/server/satellites/install.ts`) does the
   satellite side and the upload; the Mac-side download is the caller's `nodeTarball(target, file)` hook (left to
   R08/R19): its bytes are hash-checked on the Mac before sending and again on the satellite; without the hook an
   offline satellite stops setup with the download error **(R07 decision)**.
3. **Bundle:** read `~/.botling/current/version`. If it differs from the app's `<package version>+<bundle sha256>`, send the
   satellite bundle (`out/{server,host,core,common-skills,builtin-plugins}` without `.map` files and without
   `botling.terminal`; 6.7 MB **(measured)**) over stdin of one exec on the master, verify with `sha256sum -c`, unpack into
   `~/.botling/app-<hash>/` under the install lock, run `--version` from the new folder, then swap the `current`
   symlink with one `rename(2)` done by the pinned Node. A failed or cut upload leaves `current` untouched. The previous
   folder is deleted only after the new service reports healthy, and never while `current` resolves to it (same folder
   by `test -ef`, whatever the link text). The install lock is `flock(1)` on `~/.botling/install.lock` held by the one
   exec that changes anything (not a no-clobber lock file: the kernel releases it when that exec dies, so a killed run
   leaves no stale lock); the installed version is compared again under it. A `~/.botling` that is a symlink is refused
   (fail closed); it is created 0700 **(R07 decisions)**.
4. **Satellite config:** write the satellite mode flag, its display name, the primary's `serverId` (the one primary this
   satellite serves), and its allowed-folder list (absolute real paths) into the satellite's config; mint `peer.token`
   (0600, separate from `botlingd.token`; a new one on every setup run, so re-running setup revokes the old one). An
   allowed folder that is, contains, or lies inside the satellite's data folder (`~/.botling`, the `botlingd` data
   folder) or `~/.ssh` is refused, so neither token can be served by `peer.content.read` or chosen as a worker's cwd.
   The list is at most 64 folders and `PEER_FOLDERS_BYTES` (192 KiB) of JSON (`desktop/src/contract/peer.ts`
   `PeerFolders`), so the peer `welcome` that carries it always fits one frame; setup refuses a longer list.
   **(R08 decisions)** The data folder is `~/.botling` itself (beside `app-*`, `current`, `node-*`). The configuration
   goes as JSON on stdin of the satellite's own `botlingd satellite setup` (from `current`), which checks every folder
   again (an existing folder given as its real path, compared with `realpath`, and not overlapping the data folder or
   `~/.ssh`, also through a symlinked `~/.ssh`) and records each folder's `root` (`dev`/`ino`, R17's `folderRoot`) from
   the satellite, never the one the primary sent. The display name is not written there: it lives in the primary's
   registry (R04); the mode flag is the presence of `satellite.json`. The primary checks the same shape first (strict
   keys, `PeerFolders`: ids, 64 folders, `PEER_FOLDERS_BYTES` of UTF-8 JSON) and refuses with a `config` error before
   anything is sent **(R08 review)**.
5. **Service:** `botlingd service install` writes the **systemd user unit** (`desktop/src/server/service/systemd.ts`,
   `Restart=on-failure`). The unit's environment is `PATH` read once from `"$SHELL" -lc 'printf %s "$PATH"'` (quoted by
   `quoteSystemdEnv`) and nothing else from the SSH session; no `SSH_AUTH_SOCK`, no `DISPLAY`, no session variables
   (T3 #11872). **(R08 decisions)** The installer builds the unit on the Mac with the same `systemdUnit` builder
   (`satelliteServiceSpec` in `service/index.ts`: the pinned Node runs `~/.botling/current/server/main.cjs start`, through
   `current` so a restart picks up a switched bundle; the environment is `BOTLING_SERVER_DATA_DIR`, `BOTLING_SERVICE=1`
   and `PATH`) and writes it beside its target with one rename, then `daemon-reload` and `enable`. `PATH` is the last
   `PATH=` line of `"$SHELL" -lc 'exec env'` (works for fish, whose `"$PATH"` is space-joined; profile output before it
   is ignored), refused when empty, relative or holding control characters. ssh hands every command to the user's login
   shell, so every installer script is sent as `exec /bin/sh -c '<fixed>' botling-sh <base64>` (one line any of sh,
   bash, zsh, fish and csh reads the same); the platform probe requires `base64`, `grep` and GNU `mv` (with `-T`).
6. **Linger:** `loginctl show-user "$USER" -p Linger`. If `no` (both spike hosts **(measured)**), setup stops and shows the
   one command the user must run (`sudo loginctl enable-linger <user>`). The app never runs `sudo`.
7. **Health:** wait for `botlingd status --json` to say it answers and give its socket path; then forward and link.
8. **Upgrade with workers running:** the new bundle may be uploaded and staged, but the service is restarted on it only
   when `peer.worker.status` lists no running worker. Until then the old service keeps serving if the protocol ranges and
   capabilities still overlap; otherwise the satellite shows "needs update, waiting for N workers" and new `host`
   handoffs to it are refused with that text. **(R08 decisions)** The worker count is asked last, right before the
   restart; no answer, an error or anything but a count is unknown and keeps the old service (fail closed). An app
   folder besides `current` means a staged bundle not yet run, so a later setup run restarts it under the same rule.
   Health after a start or restart is `status --json` running and answering with a pid other than the old service's
   that is also the unit's own `MainPID` (`systemctl --user show -p MainPID --value`), so a botlingd started some other
   way for the same data folder does not pass **(R08 review)** (systemd starts the new process only after the old
   control group has exited). There is no automatic rollback when
   health fails: `current` stays on the new bundle (its `--version` try-run passed), the previous folders are kept and
   setup fails with the reason; previous folders are deleted only after a healthy report.

9. **Remove:** stop and disable the unit, delete `~/.botling/app-*`, `current`, the satellite config and `peer.token`;
   keep the pinned Node only if another install uses it; never touch the engines' sign-ins or the user's folders. The
   primary ends the satellite's pending and running tasks as `gone` with a report (CS-13). **(R08 decisions)** Nothing is
   deleted unless systemd reports the unit inactive after `disable --now`. Removed: the unit file, `app-*`, `current`,
   `node-*` (only this install uses it), `satellite.json`, `peer.token` and `botlingd.token`; kept: the rest of the data
   folder (`server.db`), the engines' sign-ins and the user's folders. Only the names the installer makes are deleted
   (`app-<64 hex>`, `node-v<x.y.z>`, `.stage-<mktemp>`, `.current-<pid>`), and the home folder or `/` given as the data
   folder is refused, so a wrong data folder cannot reach the user's files **(R08 review)**. In `ExecStart` a `$` is
   written `$$` (systemd expands `$NAME` there), and a control character in the data folder or Node path is refused.

**(R19 decisions: Settings → Satellites)** The page shows only while `experimentalSatellites` is on (a switch on Settings →
Developer). It starts setup with `satellites.setup { satelliteId }` (admin, plugin-locked like every `satellites.*`): a
run in botlingd's memory (`src/server/satellites/setup-runs.ts`) that answers at once; progress (steps platform, linger,
install, config, service, health, from `setUpSatelliteHost`'s `onStep`) is read from `satellites.list`'s `runs`, next to
`statuses` (the SSH supervisor and the peer link). One run per satellite: a second `satellites.setup` while one runs is
refused (double press, retried slot), and the window takes the action before sending (L-007). **While a run is running,
`setupRuns.handoffRefusal(id)` answers a reason and the primary refuses new handoffs to that satellite (R12/R13 ask it
right before they send).** Only a `ready` outcome is recorded (`recordSetup`, which re-checks the switch and that the
satellite is still there in its write transaction); `waiting` keeps the satellite as it was. A linger failure shows its
command verbatim for the user to copy (the app never runs sudo).

**(R-ship decisions)** The runner is wired in botlingd (`satelliteCommands({ setup: { bundleDir, primary } })`,
`src/server/satellites/setup-runner.ts`): R08's `setUpSatelliteHost` over the satellite's own supervisor transport (its
master must be live, else the run fails as `ssh`), with the configuration `{ version: 1, primary: <this serverId>,
folders }` from the registry. Every remote step asks again that the switch is on and the satellite still there (CS-02),
so a run outliving either fails as `stopped`. The bundle is packed by `scripts/package.mjs` right after the build into
`out/satellite/` (`satellite.tgz` + `version`) and shipped beside app.asar as `Resources/satellite`
(`electron-builder.config.cjs` extraResources); a checkout makes it with `npm run pack:satellite`. botlingd reads only
`Resources/satellite` (packaged) or `<out>/satellite` (checkout) (`bundle-source.ts`): a missing or unparsable `version`
refuses `satellites.setup` before a run starts; a tgz that does not hash to its version fails the run as `bundle` before
anything is sent. Until R12's ledger and R10's `peer.worker.status`, the upgrade's worker count is a narrow seam
(`workersRunningSeam`, CS-19 shortcut): 0 only when no ledger rows name the satellite (this build has no ledger) and its
peer link is not live and was never welcomed since botlingd started; anything else keeps the old service (`waiting`).
When R12's handoffs are wired (R12-wire), `setup.ledgerRows` must be passed (or the seam replaced by
`peer.worker.status`): without it a satellite whose link has not been welcomed yet in this botlingd run answers 0.
Not verified (review R-ship, 2026-12-15): that a packaged build (`dist:dir` / `dist:mac`) really has
`Resources/satellite` (only the config and package script are tested), and a setup on a real Linux host. There is no
`nodeTarball` hook yet: a satellite that cannot download Node itself fails as `download` with one line saying to let it
reach https://nodejs.org and retry. The folders sent in the configuration are the registry's at run start.
`satellites.aliases` lists the ssh config's `Host` aliases (R03 lister) for the add picker; `satellites.retry` is the
user's action on a stop state (supervisor and link `retry()`). Handoffs to a set-up satellite need no approval, and the
page says so in one plain line.

Version notes: `BOTLINGD_VERSION` is already stamped from `package.json` by the build, but every dev build is `4.0.0`, so the
bundle hash is what tells builds apart. `MIN_FE_VERSION` (`desktop/src/server/botlingd-start.ts`) is still `"3.0.0-m1"`;
P does not need it moved (the peer link chooses features by capability flags, and the window only ever talks to the
primary of its own build), so it is left to its own card. Features are chosen by capability flags in the peer
`welcome`, never by comparing version strings (T3 `05_remote.md`).

## SSH handling

Fixed options on every `ssh` the app runs **(design)**:

```
-S <own ControlPath> -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no
-o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes -o GatewayPorts=no -o Tunnel=no
-o PermitLocalCommand=no -o RemoteCommand=none -o RequestTTY=no -o ExitOnForwardFailure=yes
-o StreamLocalBindMask=0177 -o StreamLocalBindUnlink=yes
-o ServerAliveInterval=15 -o ServerAliveCountMax=3      … -- <alias>
```

plus, by kind:

- **The master** (one per satellite, owned by the supervisor): `-M -N -o ControlMaster=yes -o ControlPersist=no`.
- **Every other ssh** (each exec, `-O check|forward|cancel|exit`): `-o ControlMaster=no -o ProxyCommand=false`. A client
  must ride the master or fail; it never opens its own TCP connection. With `ControlMaster=yes` a client finds the
  control socket taken, disables multiplexing and connects on its own (a new TCP connection per exec, the T3 #11287
  failure below); with `ControlMaster=no` and a dead master, ssh falls back to a direct connection, which
  `ProxyCommand=false` turns into an immediate failure (the mux client runs before any proxy command)
  (verified by R03 on OpenSSH 10.0p2: with the master killed an exec exits non-zero, and sshd logs one login and one TCP
  connection in all, the master's; `ProxyCommand=false` on the command line also disables a `ProxyJump` from the config).
- `ClearAllForwardings=yes` drops any `LocalForward`, `RemoteForward` or `DynamicForward` the user's config has for that
  host, so the master never opens a path from the satellite back to the Mac; the app never uses `-R`. The app's own
  `-O forward` requests go through the control socket after start-up and are not affected (verified by R03).
  **Exception (R03):** `ClearAllForwardings=yes` also clears a `-L` given on the same command line, so
  `-O forward` / `-O cancel` run with `-F /dev/null` (no user or system config is read, so none of its forwardings can
  ride along to the master) and without `ClearAllForwardings`; every other fixed option stays. The master, each exec,
  `-O check|exit` and `-G` keep `ClearAllForwardings=yes`.
  `StreamLocalBindMask=0177` makes the forwarded socket 0600 (the default, spike finding 8, now explicit);
  `StreamLocalBindUnlink=yes` lets a relink replace a socket file a killed master left behind. `UpdateHostKeys=no`: the
  app never writes the user's `known_hosts`.
- ssh expands `%` tokens, `${VAR}` and a leading `~` in `-S` and in a forward's local socket path, so a data folder
  holding `%` or `$` (or a relative one) is refused before any ssh starts.
- "Confirmed gone" (CS-15) is both halves: the old master's process group has exited **and** nothing answers `-O check`
  on the control socket. A master that left its group (`ForkAfterAuthentication yes` in the user's config daemonizes it)
  is told `-O exit` until it stops answering; until then the transport refuses a new master.

- The host list and every resolved option come from the user's `~/.ssh/config` through `ssh -G <alias>` (handles
  `Include`, `Match`, `ProxyJump`, `IdentityAgent`). The app's own lister only enumerates `Host` aliases.
- An alias must match `^[A-Za-z0-9._-]+$`, must not start with `-`, and is always placed after `--`
  (CVE-2023-51385). `VerifyHostKeyDNS` is never turned on (CVE-2025-26465).
- The app's master is its own (`-S` in a 0700 folder under the primary's data folder, short hashed name so the path stays
  under macOS's 104-byte socket limit). It never borrows a master from the user's config (spike finding 7).
- Values sent to the satellite go on stdin or through one POSIX single-quote escaper; the spike's raw `'$rpath'`
  interpolation is not carried over. `peer.token` is read with `cat` piped into the primary's memory, never put in argv
  or on disk on the Mac.
- A changed host key: refuse, show the new fingerprint, never accept it automatically.

### Reconnect backoff that does not trip host firewalls (T3 #11287)

A reconnect loop that opens many short SSH sessions makes a host's `ufw limit` (6 connections in 30 s) or fail2ban block the
user's own SSH. Rules **(design)**:

- **One supervisor per satellite** owns its master. Every exec (version check, token read, status) and every forward rides
  that master; none opens its own TCP connection.
- A new master (a new TCP connection) is started only after the old one is confirmed gone (`ssh -O check` fails and the
  old ssh process group has exited, CS-15).
- Backoff for new masters: full jitter on 2 s, 4 s, 8 s … capped at 5 min, **and** a hard budget of at most 3 new TCP
  connections per satellite in any 60 s window, whatever the backoff says.
- No retry at all, until the user acts or the setup changes, after: a host-key mismatch, `Permission denied`, a missing
  agent with `BatchMode`, or an unknown alias. These show as a state on the satellite row. Review R05 adds one more,
  found before any connection: `ssh -G` prints `forkafterauthentication yes` (the user's config forks the master away
  after login, so it would never stay ours and every try would only spend the budget).
- The user's "retry" on the row (`SshSupervisor.retry()`) clears a stop state; while the loop runs it only cuts the
  current backoff or budget wait short. The try after it takes the budget like any other, so pressing it can never pass
  3 connections in 60 s. R03's transport refusals (`busy`: the old master still retiring) are retried, never a stop state.
- Sleep and wake: the primary notices wake from a clock jump (a 5 s tick that sees > 30 s pass) and from the window's
  `powerMonitor` resume when a window is open. On wake it marks every master unverified and runs `-O check` on each
  (T3 `markTunnelsUnverified`); only a failed check starts the backoff. Wake never opens new connections for live masters.

### `SSH_AUTH_SOCK` (T3 #11872)

- **Satellite side:** `ForwardAgent=no` always, and the systemd unit gets `PATH` only, so no satellite process ever holds a
  session-scoped agent socket that dies when an SSH session ends.
- **Primary side:** the primary `botlingd` is long-lived and may have started before the user's agent did (1Password,
  Secretive, a new `ssh-agent`). Each time it starts a **new master** it resolves the agent fresh, in this order:
  `IdentityAgent` from `ssh -G` (ssh handles it itself), the primary's own `SSH_AUTH_SOCK` if that socket exists now, then
  `launchctl getenv SSH_AUTH_SOCK`. It never stores the value. Live masters keep the agent they authenticated with; they
  need it only at login.

## Protocol additions

The additions are to `desktop/src/protocol/` and, for the `peer` commands, `desktop/src/contract/peer.ts`; each is a
protocol boundary (CS-03 mutation batch at review).

### Satellite mode and the `peer` role

- A satellite `botlingd` runs in **satellite mode** (a flag in its config, written at setup). In satellite mode it has no
  window session, no heads, no routines and no satellites of its own; a request to add a satellite is refused (no chaining):
  it takes no `cmd` at all, and refuses every `satellites.*` `req` (`satellites.list` included) from a local session.
- `hello` gains `as: "peer"`. A satellite accepts it only with `peer.token` (constant-time compare) **and** a `deviceId`
  equal to the primary `serverId` in its config (one primary per satellite); a `peer.token` hello without `as: "peer"` is
  refused, and `as: "peer"` with `botlingd.token` is refused. A peer `hello` must carry an empty `outbox` (it is a `cmd`
  path) and name only its own `peer:` stream in `want` / `cursors`. **The primary refuses every `as: "peer"` hello**, so
  the peer link is one-way: the primary is always the client.
- `RoleRule` gains a `peer` column (`desktop/src/protocol/roles.ts`) and `SessionKind` a `peer` field (`{ primary }`, the
  peer's `deviceId`, so the frame codec itself refuses every stream but `peer:<primary>`, `roles.ts` `peerRefusal`); the socket session
  (`desktop/src/server/session/session.ts`, today a constant `{ local: true }`) sets it after the peer `hello`, and a peer
  session is not `local` for `localOnly` rows. A peer may send `hello`, `ping`, `bye`, `req`, and `sub` / `unsub` / `ack`
  for `peer:<its deviceId>` only. A satellite sends a peer only `welcome`, `batch`, `reset`, `res`, `res.part`, `ping`,
  `bye`. Everything else is refused in both directions: `cmd`, `cancel`, `admin`, `history`, `live.resync`,
  `content.find` / `content.open` / `content.file`, every `shell.*`.
- **`peer` commands.** A `req` carries a contract `Command` (`desktop/src/protocol/messages.ts` `Req`), so the requests
  below are contract commands in their own file (`desktop/src/contract/peer.ts`, spread into `BASE_COMMANDS` in
  `desktop/src/contract/commands.ts` as `WORKFLOW_COMMANDS` is), classified in `COMMAND_SCOPES`
  (`desktop/src/protocol/scopes.ts`) under a new scope **`peer`** and in `COMMAND_ROUTES`
  (`desktop/src/server/intents/commands.ts`). A peer session's `req` may carry only `peer`-scope commands; a
  `peer`-scope command is refused from every other session (the local window and `botlingd.token` clients included),
  refused on a primary (satellite mode off), and never grantable to a plugin (`plugin.grant` `requests` lists
  `CommandTypeEnum`, so the grant schema must reject them).
- The SSH login is still the real boundary: whoever can log in can read `botlingd.token` too. The `peer` role limits what
  the **frame link** can do, so a bug or an injected instruction on the primary cannot use the link as an admin session.

### `peer` requests (primary → satellite, as `req`)

| Command `type` | Body | Result |
|---|---|---|
| `peer.worker.start` | `key`, `folder` (one of the satellite's allowed folders, by id), `engine`, `model?`, `effort?`, `bypassPermissions` (the starting bot's worker permission setting, as local workers get it), `name`, `instructions`, `botId` (the starting bot's id: the satellite keeps one worker owner per primary bot id, R10), `bot` (display name, one clean line), `task` (the primary's `task_id`), `run` | `{ worker, created: boolean }` |
| `peer.worker.send` | `key` (this run's), `worker`, `run`, `message` | accepted / busy / ended; a repeated `key` returns the first answer and starts nothing |
| `peer.worker.cancel` | `key` (any run's key of that worker) | `cancel.noted` semantics: noted, idempotent; works before the primary ever learned the `worker` id |
| `peer.worker.status` | `keys[]` | per key: `unknown`, or `{ worker, run, state: running \| ended (with outcome) \| interrupted }` |
| `peer.worker.approve` | `key`, `approval` (the id from the `peer:` entry), `decision` (`allow` / `deny`), `reason?` | applied / unknown (an unknown or expired id is a deny on the satellite) |
| `peer.content.read` | `folder` (id), `path` (relative, see below), `offset`, `length` (≤ 256 KiB) | bytes as base64 in `res` / `res.part` |

Named `peer.content.read`, not `content.read`: the plugin API already has a `content.read` request
(`desktop/src/core/plugins/requests.ts`), and one `peer.` prefix keeps the peer allowlist one rule. Pruning uses the
stream's own `ack` (below); there is no separate ack request. `app_handoff` fields that change how a worker runs and
that `start` does not carry (`isolated_git`, `role`, `subagent_type`, `artifact`) are refused together with `host` in
phase 1, never dropped silently; `group` stays on the primary. `peer.worker.start` and `peer.worker.send` are capped at
252 KiB of JSON-escaped UTF-8 (`PEER_COMMAND_BYTES`, `desktop/src/contract/peer.ts`) so each fits one frame; a `host`
handoff whose `instructions` (or a follow-up whose message) do not fit is refused on the primary, never cut. The answers
are `PeerStartResult`, `PeerSendResult`, `PeerCancelResult`, `PeerStatusResult` (`items`, one per key asked; `ended`
carries `outcome`: `done`, `failed` or `cancelled`), `PeerApproveResult` and `PeerReadResult` (`{ data, size }`) in the
same file. The command route of all six is `peer` (`desktop/src/server/intents/commands.ts`): never through a slot.

`peer.content.read` `path`: relative, no empty, `.` or `..` segment, no NUL, at most 4 096 bytes. It is read through one
descriptor opened `O_NOFOLLOW | O_NONBLOCK` through the root's descriptor (`/proc/self/fd/<root fd>/<path>`), `fstat` a
regular file with one link (a hard link is refused, as `app_read` does), and the opened node's real path
(`/proc/self/fd/<fd>`, satellites are Linux; no `/proc` refuses every read) inside the folder's root, compared as bytes
(CS-17). The root is opened `O_DIRECTORY | O_NOFOLLOW` and must have the dev:ino setup recorded in `satellite.json`
(`folders[].root`, filled by `folderRoot(path)`; a folder without it is refused) and still its recorded real path. Names
`app_read` protects (`protectedPath`, `desktop/src/core/app-tools/read.ts`) are refused, asked or reached. The answer
carries the file's size when read; nothing detects a change between two reads of one file (the reader of several pages
does). `desktop/src/server/content/serve-file.ts` streams HTTP responses and is not reused; only `protectedPath` is (S1).
Code: `desktop/src/server/peer/content.ts`.

**The relay to the window (R18).** The window never dials a satellite. A preview of a satellite file is the content id
`botling-content://s/<satellite id>/<folder id>/<relative path>` (`satelliteContentUrl`, `parseSatelliteUrl` in
`desktop/src/main-v3/content-protocol.ts`): the satellite id and the folder id as path parts
(`/^[A-Za-z0-9_-]{1,64}$/`), the path by the rule above, one URL segment per name (a `/` or NUL hidden in an escape is
refused). Only the app's own session serves it (the browser pane's session answers 404). Main asks the primary
`satellites.content.read` (`satelliteId`, `folder`, `path`, `offset`, `length` ≤ 256 KiB, `read` = a random id per
response) as a `req`; scope `admin`, and the session refuses it from any session that is not the local window
(`LOCAL_REQS`, `desktop/src/server/session/session-core.ts`) and on a satellite. The primary's relay
(`desktop/src/server/satellites/content-relay.ts`) checks every part again, that the satellite is set up with the switch on
(`registry.active()`), that its link is `live` and offers `contentRead` and that folder id, then asks
`peer.content.read`; a protected name (`protectedPath`, as on the satellite) is refused before it is asked. At most 4 reads per satellite are in flight (`SATELLITE_READS_IN_FLIGHT`); more wait in a queue
of 64 (beyond it: refused); a read leaving the queue is checked again (CS-02). Each read is one `req` whose answer comes
as `res.part`s, so the `peer:` stream and other answers go between them on the link. An answer with more bytes than
asked or bytes past its size is refused. Main serves `Range` from these reads (`rangedResponse`): the first read (at the
range's start) gives the size; the body is read 256 KiB a time and a page whose `size` differs from the first ends the
body with an error, as does a page with no bytes before the end (a rewrite that keeps the size is not seen, CS-19).
Dropping the body or aborting the request (also while the first read waits; a request already aborted asks nothing) sends `satellites.content.cancel` (`read`): the preview's waiting reads are
dropped and its in-flight ones are forgotten by the link at once (`request(…, { signal })`, late parts dropped
unbuffered), so their slots are free. The satellite has no read cancel: a cancelled read it already started still
finishes there and its answer is dropped on the primary, so after a cancel the satellite can briefly have more than 4
reads running. That stays bounded: each read is at most 256 KiB, and the satellite runs at most 16 reads at once
(`PEER_READS_RUNNING_MAX`, `desktop/src/server/peer/content.ts`) and refuses one more (`conflict`) until one ends, so a
preview opened and cancelled in a loop cannot pile reads up there. A satellite file's response has the page policy `sandbox` plus the chat-media policy (a PDF none, for
Chromium's viewer), `nosniff`, `no-store`. `SatelliteLinks` is not wired into botlingd yet (R12/R15): until then
`satelliteCommands` has no `links` and every read is refused (`conflict`, not linked).

### Idempotent start keys (T3 #17051)

- `key = sha256(JSON.stringify([primary serverId, bot id, task_id, run]))` as 64 lower-case hex digits (a JSON array,
  so no two field lists hash the same text).
- **The primary records the task as `pending` with its key in its own ledger before it sends `peer.worker.start`.** The
  receipt to the head is returned from that record. If the primary dies before the satellite answers, the record is still
  there on restart.
- The satellite stores `key → worker` in its `server.db` in the same transaction that admits the worker. A start with a
  known key returns the same worker with `created: false` and starts nothing (CS-11).
- The satellite admits starts **one key at a time**: the key column is unique, and a start whose key is still being
  admitted waits for that admission and returns its result. A resend that overtakes the first start therefore cannot
  start a second worker.
- On every (re)link the primary sends `peer.worker.status { keys }` for its pending and running records:
  `unknown` + still pending → resend `start` (or `send`) with the same key; known → adopt it; `unknown` for a record the
  primary had already seen `created` (the satellite lost its data, or was reinstalled) → the task ends `interrupted`
  with that reason and is never started again; a record cancelled in the meantime is never started (the cancel is
  checked again after every `await`, CS-02).
- `send` follows the same rule: every run of a worker has its own key (the `run` in the hash), written `pending`
  before the `send`, so a replayed follow-up starts that run at most once (CS-11).

### The `peer:` stream

- Stream id `peer:<primary serverId>` (the stream-id pattern in `desktop/src/protocol/stream-id-constraints.ts` gains the
  `peer` prefix; CS-04 applies to every test that pins the pattern). The satellite writes one entry per worker event,
  in the normalized worker event form (`desktop/src/core/worker-core/events.ts`), with the existing log cursor
  `(logId, seq)` so the primary catches up from its cursor after a drop.
- It carries worker events, approval requests (below), the final report and `interrupted` markers. It never carries
  `shell.*` or anything addressed to the window. Only the peer session whose `deviceId` is that primary may subscribe;
  a window session's `sub` to a `peer:` stream is refused.
- **What the satellite writes (R11, `desktop/src/server/peer/stream.ts` and `workers.ts`):** four entry kinds, bodies in
  `desktop/src/contract/peer.ts` and entry kinds of `desktop/src/protocol/entries.ts`, each naming the run by its `key`,
  the satellite's `worker` id and the primary's `run`: `peer.event` (one `WorkerEvent` as `event`; text deltas joined into
  one entry per text run; `process` events are left out, a pid of the satellite means nothing on the primary),
  `peer.note` (an `app_notify_owner`; its `files` are paths on the satellite, the primary shows them as such and reads
  them only through `peer.content.read`), and exactly one of `peer.report` (`outcome` `done` / `failed` / `cancelled` and the
  report text) or `peer.interrupted` (`reason: "restart"`) per run: the satellite settles a run once, in the
  `server.db` transaction (`peer_runs`, migration v22) that writes that entry. On `botlingd` start every run still under
  way becomes `peer.interrupted` (its engine process was `botlingd`'s child) and nothing is run again; the worker ledgers
  are opened again so `status` and a later `send` find the worker (a follow-up starts only after the worker core's
  `recover` confirmed the old run's processes are gone, CS-15). One entry is at most 192 KiB of JSON (`PEER_ENTRY_BYTES`);
  a longer text is cut with a marked note (the satellite's worker ledger keeps the whole report). The size cap is
  64 MiB per stream; refusals while unacked entries fill it are `conflict` errors.
  - An entry that still does not fit once cut (very many short strings) is written in its smallest form: its run, the
    fields its kind needs, and `leftOut` / a `LEFT_OUT` text instead of its content (`desktop/src/server/peer/entry-body.ts`),
    so it never takes the other entries of its transaction (a run's settling) down with it.
  - Every batch or `reset` pushed to a peer session checks its `peer.token` again first: a session whose token was
    replaced (setup ran again) gets `bye{token}`, never another entry.
  - A run's last entry is its last: an event or note of a run already settled is not written (one `peer_runs` lookup
    per entry; only an earlier `botlingd`'s run, interrupted at this one's start, can have one: the data-dir lock keeps
    two `botlingd`s off one data folder, so this is defence in depth).
  - A run still under way at a graceful stop is written `peer.interrupted` at the next start (`open`), not at the stop:
    entries reach the primary only through a running `botlingd` anyway. A satellite that never comes back leaves the
    primary's link down ("satellite offline", R09/R12); the primary ends such a run itself (user cancel, satellite
    removed), never by waiting on this stream.
  - A follow-up `send` to a worker whose old run's processes are not confirmed gone (`recover` blocked, CS-15) answers
    `busy` and stores nothing, like a worker at work: no new engine process starts until the old group is gone.
  - Phase 1 writes the stream in one durable `server.db` transaction per event-loop turn of entries (no batching
    window); a chatty worker costs one fsync per turn (CS-19: what is left out is a write-coalescing delay).
- **How the satellite answers a `sub` (R11):** no cursor → batches from the oldest entry it keeps of the current
  `logId`; a cursor of the current `logId` within what is kept → from `cursor.seq + 1`; a cursor of another `logId` →
  `reset` whose `retired` names it (`keptSeq` 0 when this satellite never had it); a cursor of the current `logId` past
  the head (the satellite's data went back) or before the oldest kept entry (the primary's did) → the satellite retires
  its `logId` (`reset`, `reason` `rewind` / `restored`; the kept entries are chained again under a new `logId`, none is
  dropped, and they count as unacked again). After a `reset` nothing more is sent until the primary subscribes again.
  An `ack` counts only up to what that session was sent, and is checked again in the transaction that stores it.
  `peer.worker.cancel` of a key the satellite does not know yet is kept (`peer_cancels`): the start that comes later is
  refused (`cancelled`). A cancel names the worker (any run's key): whatever run it is at is stopped, so a late
  replay of an earlier run's cancel stops a later run too; the primary (R12) sends no `send` to a worker while a
  cancel of it is unanswered. `peer.worker.send` to a worker at work answers `busy` and stores nothing.
  So no send reaches a process already running: every accepted send starts a new engine process, and the folder is
  checked again at that spawn (`recheckFolder`: still allowed, same real path and dev:ino). A folder taken out of
  `satellite.json` while a run is under way does not stop that run; `peer.worker.cancel` does.
- **Ack:** the primary sends the stream's `ack { stream, cursor }` only after it has durably written the entries up to
  that cursor into its own ledger and worker log (so a primary crash between receive and write replays them, CS-13).
- Retention on the satellite: **an unacked entry is never dropped**, by age or by size. Acked entries are pruned after
  14 days, or earlier, oldest first, when the stream passes its size cap. When unacked entries alone fill the cap, new
  `start`s and `send`s are refused with a clear error until the primary acks.
- A `reset` of the stream (the satellite's data restored) makes the primary resubscribe from `null` and reconcile every
  record by `peer.worker.status { keys }`; entries of a retired `logId` are not applied again.
- **What the primary's link expects of the satellite's stream (R09 `src/server/satellites/link.ts`; R11 serves it):**
  - There is no `snap` on a peer session. `sub { cursor: null }` is answered with `batch`es from the oldest entry the
    satellite still holds of its current `logId` (every unacked one is held, above); the primary takes the first batch
    from wherever it starts.
  - `sub { cursor }` of the current `logId` is answered from `cursor.seq + 1`; the cursor is the primary's durable
    position, and `ack`s are cumulative (an ack of seq `n` covers every entry up to `n`).
  - `sub { cursor }` naming a `logId` that is not current (restored data, a reinstall) is answered with a `reset` whose
    `retired` list **names that `logId`** (keptSeq: the last seq kept of it, 0 when nothing is). Only such a reset is
    taken (its retired list and a cleared cursor are stored, then `sub(null)`); a reset that does not retire the
    primary's `logId` is ignored.
  - A `batch` of a `logId` other than the cursor's, with no reset that retired ours before it, stops the link
    (`diverged`, like a `prevHash` that does not continue the stored hash): the primary never skips such entries
    silently, and waits for the user's retry. A batch of a retired `logId` is dropped.
  - Stop states (no retry loop; `retry()` is a user action): `not-satellite` (`bye{role}` or a welcome from this
    primary itself), `token` (`bye{token}`), `incompatible` (`bye{version}`, a welcome the codec refuses such as an
    unknown capability key, no common protocol), `diverged`, `store` (the stored cursor is damaged). A `workerStart`
    version the primary does not speak leaves the link live but offering nothing.
  - Seam for the wiring (R08 and later): `SatelliteLinks.ensure(id, () => new PeerLink({ connect:
    sshPeerConnector(transport, remotePaths, () => supervisor.state.kind === "live"), … }))`, and the supervisor's
    `onState` calls `links.nudge(id)` when the state becomes `live`. The connector refuses unless the master is `live`
    (an `unverified` master after a wake counts as not live) and checks again after each await.
  - Wiring at botlingd start (R-wire, `satellites/index.ts` `reconcile`/`watch`): while `experimentalSatellites` is on,
    every registry satellite (not `gone`, not corrupt) gets exactly one supervisor (`supervisors.ensure`) and, when
    the wiring has a `peerLink` factory, one link (`links.ensure`, the same `SatelliteLinks` R18's relay reads). The
    switch and the registry are read again every 5 s; switch off or a removed satellite stops its link and supervisor.
    The supervisor's `allowed()` (switch on, satellite still there, botlingd not stopping) is asked right before each
    spawn (CS-02). A stop not confirmed gone is retried in the background (6 tries, 1 s doubling, logged), and no new
    supervisor is made for that satellite meanwhile. A master still not confirmed after its retries is remembered by
    alias for the rest of the run: a later supervisor on that alias (switch on again, satellite added again) stops it
    first through its transport's `released()` and spawns nothing until that is confirmed, and botlingd stop tries it
    once more (review R-wire, CS-15 within one run). botlingd stop closes every link and supervisor (finalizer
    "satellite servers"); a group still alive is logged, and the next start's supervisor asks `SshTransport.released()`
    (an earlier run's master on the control socket is told `-O exit` first) before any new master (CS-15). The
    `powerMonitor` resume of botlingd's own Electron process is one `satellites.wake` (main-v3 `systemResumeSource`).
    The setup runner is wired by R-ship (above).
  - R12-wire (`server/satellites/workers-source.ts`): with the switch on **at botlingd start**, a
    `SatelliteWorkersBridge` is made before the core; every Claude bot's worker core (head capability row
    `workersRunIn: "own-process"`) whose switch reads on when the core is made gets a `SatelliteWorkerAdapter` that
    follows the bridge's routing before its interrupted runs are taken up again. CS-19 shortcut: a switch turned on
    later takes workers from the next start (said on the Developer toggle); a switch turned off is read on every check
    (prepare, each send; unreadable settings.json: off) and R-wire stops the links. The routing refuses (throws: the
    link's batch rolls back, the session retries and reads it again) every `peer.*` batch until `open()`, which runs
    after `runtime.start` (every bot built, every adapter bound): no entry is acked for a key nobody follows yet
    (CS-13). Left out (follow-up): a worker core closed and made again while botlingd runs (a workflow coordinator stopped
    and resumed, server/workflow.ts) does not follow meanwhile, so entries for its keys are acked unread; its reattached
    runs ask the status by key, and an `ended` answer keeps the run under way (R12's reconcile waits for the report).
    `peerLink` dials R08's fixed layout `$HOME/.botling/botlingd.sock` and
    `$HOME/.botling/peer.token`, `$HOME` read once per link over the master (absolute, no `..`, no control
    characters); a satellite set up under another data folder is not reachable (custom root: not supported in phase
    1). Registry remove → `removed(id)` → each run on it ends `gone` with a report. `<app_task_result>` carries
    `host="<machine>/<folder>"` (the place the run was started with, one clean line, attribute-escaped). The supervisor's
    transport is wrapped (index.ts `guarded`): the link reads it by capability (`linkTransportOf`: forward,
    cancelForward, readSecret, exec), never `instanceof SshTransport`. R-ship's `ledgerRows` (setup-runner
    `workersRunningSeam`) counts the bots' satellite runs not done or failed (new, running, interrupted, stopped: a
    cancel may be unanswered); null (refused) before `open()`, on any throw, and without the bridge.

### Approvals

A satellite worker whose engine asks for an approval sends it on the `peer:` stream; the primary shows it in the existing
approval flow of the bot that started the worker and answers with `peer.worker.approve`. Approvals appear only where
the bot's own worker permission setting would ask for them locally; setting up a satellite adds none. **Fail closed:** a lost link, a timeout or an
unknown request id is a deny (Core Contract item 4, L-009). This is the engine's per-tool approval the bot already uses
locally, not a per-handoff approval.

### `welcome.servers` with several entries

The primary's `welcome` to the window lists itself and each satellite:
`{ id, name, state, since }` with `state` from the existing `ServerState` (R15, `desktop/src/server/satellites/servers.ts`):

| state | when | `since` |
|---|---|---|
| `live` | the satellite's peer link is welcomed now | when that session was welcomed |
| `stale` | linked before but not now, or never yet: no link made, connecting, waiting to retry | the last welcome, null if never |
| `gone` | removed from the registry; a corrupt registry row; a link stopped for good (not a satellite, token refused, incompatible, diverged, store), i.e. failing setup | removedAt for a removal, else null |

`welcome` is sent once per attach, so a state change after it reaches the window as a `server:<id>` row of the
primary's `srv:` table stream (`ServerRow` in `protocol/table-rows.ts`), not a new `welcome`. A row is always the whole
entry (an omitted row means "unchanged", CS-19); a `gone` row for a stopped link also says why in `stopped` (`diverged`:
the remedy is a retry), which the strict `welcome` entries leave out. Rows are written when a link's status changes,
after a `satellites.*` registry command, and on a 5 s poll (the switch is a setting without a change event); a
removed satellite stays as a `gone` row and is no longer in a new `welcome`. With the experimental switch off there are
no satellite entries at all: `welcome` lists this machine only and every `server:` row is deleted (a tombstone). A
peer session's `welcome` lists the satellite itself only. A primary with the switch on loads the satellite module at
start; switched on later, the list appears with the first `satellites.*` command (Settings → Satellites sends one).
Display data only: nothing reads authority from an entry or a row. Today nothing in the window reads
`welcome.servers`; the display is new (Settings → Satellites, R19, and the worker host badge, R16), and a window reads
the `server:` rows over the `welcome` entries by id (a tombstone removes one). The window never dials them.

**Worker host badge (R16).** A satellite worker's row, receipt and own view carry `satellite: { place, state }`
(`worker-core/satellite.ts` `satelliteHostOf`), with `state` read from the primary's own satellites source
(`SatelliteWorkersBridge.state`: registry plus link), not from the `server:` rows above. `offline` is shown only on a
run under way; `gone` on any run of a removed satellite. A link change or a removal draws the affected rows again
(`SatelliteLinks.onChange` / `removed` → `SatelliteRouting.stateChanged` → `bot/satellite-badges.ts`), and the view and
receipt of runs under way; an offline view adds one status line and clears nothing (CS-14). **CS-19 shortcuts:** an
ended run's receipt further up the chat is not redrawn on the change and shows `gone` at its next redraw; a satellite's
registry state changing without a link change (setup run again, record damaged) is picked up at the next redraw. The
mirrored transcript is the local worker transcript (same events, same components); an entry the satellite sends again
(a stream rotate) is applied once per run by R12's in-memory `seq` + body-hash set, which a primary restart empties.

`SERVER_NAME = "This Mac"` is gone (`desktop/src/server/botlingd-config.ts` `serverName()`): a server names itself by
the name the user gave (settings.json `serverName`, no UI yet) or else its host name (a trailing `.local` dropped), on
the primary and on satellites alike, chosen once per start; outside text is one clean line (control characters
escaped, at most 200 UTF-16 units). The primary shows a satellite by its registry name. Tests that assumed one entry
or "This Mac" were found and fixed under CS-04. The array cap stays 64 (this machine and at most 63 satellites).

### Capabilities in the peer `welcome`

The satellite's `welcome` to a peer carries `peer: { bundle, folders, capabilities }`: `folders` is the satellite's own
enforced list (`id`, `label`, `path`); `capabilities` is per engine `found` / `signedIn` (checked in the **service's**
environment, not the SSH shell), `contentRead`, `workerStart` version, approvals relay. The primary offers a satellite
as a `host` only for what it declares, and only the folders it lists.

**(R10 decisions, accepted by the coordinator 2026-12-15)** `src/server/peer/workers.ts`:

- `peer.worker.start` carries a required `botId` (above): the satellite keeps one worker owner per primary bot id
  (its own ledger under `<data>/peer-workers/<sha256(botId)>`, never the id itself as a path part); the primary (R12)
  must send it.
- `signedIn` is `found`: the satellite does not run the engine's CLI at every `welcome` to ask whether it is signed in;
  a run that is not signed in fails on its own and is reported as failed.
- Phase 1: only Claude has a satellite worker adapter. A satellite declares only `claude` in `capabilities.engines`
  and refuses a `codex` or `agy` start (`bad_request`).
- The folder must already exist (the satellite never creates it), and is checked again at start against
  `satellite.json` read then: its real path is the configured path, and it is not, does not hold, and does not lie in
  the data folder or `~/.ssh` (the setup rule above; so `~` can never be an allowed folder); dev:ino is checked again
  where the engine process is spawned (CS-02).
- A satellite worker's app tools are `app_notify_owner` only: no Note tools, no `app_browser_*`, no tab tools, no
  `app_handoff`, no `host`.

## `app_handoff` `host`, and how the model sees it (T3 #49749)

T3 Code had two tools for "do this on the other machine" (delegate a task, move the thread), and models picked the wrong one.
Botling adds **no new tool** **(design)**:

- One optional parameter, `host`, on the existing `app_handoff` (`desktop/src/core/app-tools/registry.ts`). **Phase 1
  (R13): only a Claude head gets it** (`worker-core/satellite.ts` `satelliteHandoffOn`, read from the capability row):
  the Codex and Antigravity forms carry the parameter in the table, but their heads are never given the `satellites`
  option, since they have no satellite adapter yet (CS-18), and a switch toggle must not restart their threads. Giving
  them `host` is phase 2.
  Its value is a **place**: `<satellite name>/<folder label>`, e.g. `buildbox/api` (both parts match
  `^[A-Za-z0-9_-]{1,64}$`). Omitted means "here", today's behavior.
- **The parameter depends on the experimental switch only**, not on how many satellites exist. Its description is
  conditional (CS-18): "exactly one place `app_list_models` lists under `places` now". A Claude head gets it when it
  starts with the switch on and its worker core has the satellite adapter (`Satellites.takesHost`; the core is made with
  the switch read once, R12-wire). **CS-19 shortcut:** a switch toggle restarts no head. Turned on later, `host`
  appears once this bot's worker core and head start with it on (botlingd's next start); turned off, a head that still
  offers `host` has every such handoff refused ("Workers on other machines are turned off"). Adding, removing or
  renaming a satellite or folder changes nothing in any head's tools or prompt (no prompt hash, no Codex stamp change).
- **The places live in the result of `app_list_models`** (a coordinator query tool all three forms already have), as
  `places: [{ place, path, engines }]` (at most 64; `path` one clean line of at most 300 characters) while the head
  that asks was given `host` and the switch is still on: each folder a set-up, live satellite offers now, listed only
  when `place()` takes that very name for that very folder (`SatelliteWorkersBridge.places`, the same source), with the
  engines it declares. A planning turn, or a head started without `host`, gets no `places` key. They are **not** in the delegation prompt: a head restarts its session when its prompt hash changes
  (`desktop/src/core/bot/head.ts`, `promptHash`; `desktop/src/core/prompts/delegation.ts` says one changed character
  gives every bot a new session), so a places list there would reset every head whenever a satellite came, went or
  went offline. With the switch off the `places` field is absent and no sentence mentions it.
- The description says only what limits the choice (CS-20): the worker runs on that machine in that folder; it cannot see
  this machine's files; this chat and its head stay here; the worker cannot hand off to another machine. There is no
  "move this chat" wording anywhere.
- An unknown or stale place is refused with the reason (no such machine, not set up, not connected, no such folder);
  nothing is recorded. The valid places are what `app_list_models` lists now (the error does not repeat the list). The switch is
  checked again where the start is sent (CS-02): turned off in between, the handoff is refused. Turning the switch
  off refuses new `host` handoffs and every satellite command except remove; links stay up until the running satellite
  workers have reported.
- The receipt and `<app_task_result>` carry `host` so the head can tell local and satellite workers apart. The receipt
  names it `<machine>/<folder>` again from the model's words (each part trimmed, one clean line, at most 200).
- Workers never get `host`: a worker's `app_handoff` (where a worker has one) and every satellite worker's tool inventory
  omit it, and the primary refuses `host` from any caller that is not a head (no chaining).
- Satellite workers get no `app_browser_*` tools: the browser is on the Mac and a satellite must not drive it. Their
  prompt names no tool they lack (CS-18).
- The primary's satellite worker adapter reports the remote engine's capabilities from `ENGINE_CAPABILITIES`
  (`desktop/src/core/agent/capabilities.ts`) for the engine named in `start` (for example whether `app_send_message`
  steers a busy run), never a fixed value and never an engine-name branch (`docs/engine-contract.md`).

## Failure modes

| Failure | Behavior |
|---|---|
| Satellite drops mid-turn (network, Mac sleeps, lid) | The satellite `botlingd` is a service; the worker keeps running and its events stay in the `peer:` stream. An approval open at the drop is denied by the satellite (fail closed). The supervisor reconnects within the backoff rules, re-subscribes from the cursor, and the report reaches the head as usual. The worker row shows "satellite offline" meanwhile; the head is not blocked (it already ended its turn after the receipt). |
| Satellite reboots or `botlingd` crashes mid-turn | systemd restarts `botlingd`; the engine process is gone. On start the satellite marks every run whose process group is gone as `interrupted` (as `turn.interrupted` does today) and writes that to the `peer:` stream. **Nothing is re-run automatically.** The primary delivers an `<app_task_result>` with outcome `interrupted`; the head decides whether to `app_send_message` (same session, next run). |
| The `start` reply is lost | The task is already `pending` on the primary. On relink, `peer.worker.status { keys }` finds it; a known key is adopted, an unknown one is resent with the same key. One worker at most. |
| `app_cancel_task` while the satellite is offline | Recorded as cancelled on the primary at once; sent on relink; a pending start for it is never sent. |
| Mac sleeps / wakes | Masters die by `ServerAlive*`; satellite workers continue. On wake: unverified → `-O check` → reconnect only what failed. Reports that finished during sleep arrive after relink. |
| Primary off for days | Finished reports wait on the satellite until acked, however long that takes. When unacked entries fill the size cap, new starts are refused; nothing unacked is deleted. |
| Satellite reinstalled or its data lost | `peer.worker.status` answers `unknown` for keys the primary had seen created: those tasks end `interrupted` with that reason, nothing is re-run. A `reset` of the `peer:` stream makes the primary resubscribe from `null`. |
| Linger off | Setup refuses until linger is on (shows the command). If it is turned off later, logout stops the service: runs become `interrupted` on next start (row above) and the satellite row shows "linger is off". |
| Version mismatch | Upload and stage the new bundle; restart onto it only with no running worker. Old version keeps serving while protocol ranges and capabilities overlap; otherwise new `host` handoffs are refused with "needs update, waiting for N workers". |
| Host key changed | Refuse, show the new fingerprint, no retries until the user acts. |
| Auth fails / agent missing | No retries until the user acts; the row says which (`Permission denied`, no agent). |
| `peer.token` missing or unreadable | Fail closed: no `hello`; the row says to run setup again. |
| Engine CLI missing or not signed in on the satellite | The place is not offered for that engine; a forced start fails at once with the engine's message. |
| Satellite disk full / data folder locked | `botlingd` exits 75 when another process holds the data folder (`desktop/src/server/main.ts`); the row shows that text. |

## Security: what the user accepted

The user chose 「只要設定好那台就放行，不用批准」: once a satellite is set up, handoffs to it need no approval. **Accepted
risks, stated plainly:**

1. **No human in the loop per handoff.** Any head on the Mac, including one following an injected instruction from a web
   page, a file or a worker report, can start an engine worker on any set-up satellite, in any allowed folder, with the
   same worker permission mode the bot uses locally, without a card.
2. **The allowed-folder list limits where a worker starts and what `peer.content.read` serves, not what the worker's shell can
   touch.** A worker whose engine permissions allow shell commands can reach anything the satellite user can, including
   that user's other files, network and credentials (engine sign-ins, SSH keys, cloud tokens) on that machine.
3. **The SSH login is the boundary.** Any process running as the user on the Mac can use the app's master and forwarded
   socket; anyone who can log in to the satellite can read `botlingd.token`. Botling adds no cryptography of its own.
4. **A compromised satellite can write text that reaches a head** (reports, worker events). It cannot drive the Mac's
   browser or windows, cannot open a link to the primary, and its text is escaped as untrusted (L-004), but prompt
   injection through report text remains possible.

**Limits kept, none of which asks the user anything:**

- per-satellite **allowed-folder list** set at setup (real paths, checked again at start with dev:ino; never the
  satellite's data folder or `~/.ssh`; `peer.content.read` reads through one checked descriptor, CS-17);
- **no chaining:** satellites cannot have satellites, cannot open a link to the primary (no `-R`, the user's configured
  forwards cleared), and satellite workers never get `host`;
- the narrow **`peer` role** instead of a local admin session, bound to one primary's `serverId`, with `peer`-scope
  commands accepted from nothing else;
- **remote must not drive local `shell.*` or the browser** (`packages.md` §7, VS Code "Vibe Hacking"): no `shell.*` on the
  peer link, no `app_browser_*` for satellite workers, and the primary never turns satellite content into a `shell.*` ask;
- per-tool engine approvals still work and fail closed (see "Approvals").

The security review before general release covers: the SSH argv and alias handling, token reads, socket and folder
permissions, the `peer` role table and `peer` scope, `peer.content.read` containment, the idempotency ledger, and this
list of accepted risks.

## Out of scope (phase 1)

Mac satellites; heads on satellites; moving a chat to another machine; pushing a local folder to a satellite; attachments
from the composer to satellite workers (the head passes text; a later card may add upload); automatic port forwarding;
Tailscale, relays or hosted services; any listener on `0.0.0.0`; Windows; a window connecting to a satellite directly.

## Considered: design O (2026-12-01, not chosen)

Design O made the window attach a whole workspace to one remote `botlingd` (bots, chats and memory on the remote; the
Mac only a front end). It needed no wire change, but it split bots and memory across machines and gave the remote a full
local-admin session over the forward. P keeps one home for bots and memory and gives satellites a narrow role. From O, P
keeps the transport (own master, `-O forward`, 0600 socket), the installer and the systemd unit; it drops the window-side
SSH manager and the SSH-exec byte reader. Option S (several full servers side by side in one window) was also considered
and rejected: every renderer surface would need to tell servers apart (`packages.md` §5).

## Phase 2 (not designed here)

A phone or another computer's browser reaching a `botlingd` over public HTTPS needs its own security review before any
design is accepted; nothing above is shaped around it.

## Obsolete docs (kept, not deleted)

| Doc | Status |
|---|---|
| `docs/remote-workers.md` | **Obsolete.** Describes `botling-agent`, removed 2026-11-27. Carried over: `BatchMode=yes` and strict host keys. |
| `docs/mobile-relay.md` | **Obsolete.** The relay and phone pages were removed; phase 2 would be designed again. |

`docs/headless-run.md` (`botling run`) is unrelated, but its Linux limits (no Keychain, no terminal plugin) apply to
satellites.
