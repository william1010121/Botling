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
                                                                      └─ content.read in allowed folders
```

- **The window connects only to the primary**, exactly as today. It never dials a satellite. Satellites appear in the
  window as entries of `welcome.servers` and as a host badge on a worker.
- **The SSH manager lives in the primary `botlingd`, not in Electron main** **(design)**. The primary keeps running turns
  when the window is closed; a satellite worker's report must reach the head then too.
- **Transport:** the user's own OpenSSH (`/usr/bin/ssh`) with Botling's own ControlPath, `-O forward` of the satellite's
  `botlingd.sock` to a 0600 Unix socket on the Mac. **No TCP port is opened on either side.** No new npm runtime
  dependency (`packages.md` §1).
- **Protocol:** the existing frame protocol (`desktop/src/protocol/`), plus a `peer` role, `peer.worker.*` requests,
  `content.read`, and a `peer:` stream (see "Protocol additions").

## Decisions (2026-12-15)

| # | Question (2026-12-01) | Decided 2026-12-15 |
|---|---|---|
| — | Architecture | **P.** The Mac is the primary `botlingd`; other machines are satellites running the same `botlingd`. Phase 1: only workers run on satellites, through `app_handoff` `host`; heads stay on the Mac. The SSH manager lives in the primary `botlingd`. |
| 1 | Which remotes | **Linux only.** The Mac remote is dropped for now (user decision); `launchd` `gui/<uid>`, TCC and Keychain over SSH (`packages.md` §4, T3 #17936) are not designed here. |
| 2 | Node on the remote | **The app provides a pinned Node** (official Node 24 LTS tarball, `linux-x64` / `linux-arm64`, SHA-256 pinned in the app) under `~/.botling/node-<version>/`. A Node the user installed is never used. |
| 3 | "Same version" | **`<package version>+<bundle sha256>`**, written as `version` in the install. Upload only when it differs. |
| 4 | Byte path | **Frames**, not SSH exec: `content.read` requests with the existing `res.part` chunking. |
| 5 | Dev-server ports | **Forward only when the user asks** (a card button; `ssh -O forward -L 127.0.0.1:<free>:localhost:<port>` on the same master). Never automatic. Not in the phase 1 core cards. |
| 6 | One remote or several | **Superseded by P.** The window has one link (the primary); any number of satellites are listed in `welcome.servers`. |
| 7 | Where project folders live | **Only on the satellite** (cloned or created there). Nothing is pushed from the Mac; the removed git-bundle path is not revived. |
| 8 | Release gating | **4.x behind an experimental switch**, security review before general release. |
| — | Approval per handoff | **None.** The user: 「只要設定好那台就放行，不用批准」 (once a machine is set up, let it through, no approval). See "Security: what the user accepted". |

## Where each thing lives

| Thing | Where |
|---|---|
| Bots, chats, heads, memory, Note, routines, plugin settings | Primary (Mac) |
| Head turns (all bots, including a project bot whose folder is on a satellite) | Primary. The head works on a satellite folder only through workers it hands off there and through `content.read` previews. |
| Worker started with `host` | Satellite `botlingd`, cwd = the chosen allowed folder, engine CLI run on the satellite |
| Worker transcript | Satellite keeps the original; the primary mirrors it read-only in the existing worker log format (T3 `PeerThreadRelay`) |
| Engine sign-in (`claude`, `codex login`, `agy`) | On the satellite, by the user. The app never copies credentials. |
| Git, worktrees, `isolated_git` | Satellite |
| File bytes for previews | Satellite `content.read`, relayed by the primary to the window |
| Satellite list, allowed folders, names | Primary `server.db` (written at setup) and a copy of that satellite's own allowed folders in the satellite's config |

## Setup and version match

All steps run over the app's own SSH master **(design; steps 2–6 measured in the spike with a transient unit)**:

1. **Platform check:** `uname -sm` and `getconf GNU_LIBC_VERSION` (glibc ≥ 2.28 for Node 24); refuse musl and other
   systems with a clear message.
2. **Node:** if `~/.botling/node-<pinned>/` is missing, download the pinned tarball on the satellite (`curl` or `wget`) or,
   when it cannot reach nodejs.org, download on the Mac and upload (about 31–35 MB). Verify against the SHA-256 **the app
   carries**, never against a `SHASUMS256.txt` fetched from the same site. The dev script that bumps the pin verifies
   `SHASUMS256.txt.asc` with `gpgv` and `nodejs/release-keys`.
3. **Bundle:** read `~/.botling/current/version`. If it differs from the app's `<package version>+<bundle sha256>`, send the
   satellite bundle (`out/{server,host,core,common-skills,builtin-plugins}` without `.map` files and without
   `botling.terminal`; 6.7 MB **(measured)**) over stdin of one exec on the master, verify with `sha256sum -c`, unpack into
   `~/.botling/app-<hash>/` under a no-clobber lock file, run `--version` from the new folder, then swap the `current`
   symlink with one `rename(2)` done by the pinned Node. A failed or cut upload leaves `current` untouched. The previous
   folder is deleted only after the new service reports healthy.
4. **Satellite config:** write the satellite mode flag, its display name, and its allowed-folder list (absolute real paths)
   into the satellite's config; mint `peer.token` (0600, separate from `botlingd.token`).
5. **Service:** `botlingd service install` writes the **systemd user unit** (`desktop/src/server/service/systemd.ts`,
   `Restart=on-failure`). The unit's environment is `PATH` read once from `"$SHELL" -lc 'printf %s "$PATH"'` (quoted by
   `quoteSystemdEnv`) and nothing else from the SSH session; no `SSH_AUTH_SOCK`, no `DISPLAY`, no session variables
   (T3 #11872).
6. **Linger:** `loginctl show-user "$USER" -p Linger`. If `no` (both spike hosts **(measured)**), setup stops and shows the
   one command the user must run (`sudo loginctl enable-linger <user>`). The app never runs `sudo`.
7. **Health:** wait for `botlingd status --json` to say it answers and give its socket path; then forward and link.
8. **Upgrade with workers running:** the new bundle may be uploaded and staged, but the service is restarted on it only
   when `peer.worker.status` lists no running worker. Until then the old service keeps serving if the protocol ranges and
   capabilities still overlap; otherwise the satellite shows "needs update, waiting for N workers" and new `host`
   handoffs to it are refused with that text.

Version notes: `BOTLINGD_VERSION` is already stamped from `package.json` by the build, but every dev build is `4.0.0`, so the
bundle hash is what tells builds apart. `MIN_FE_VERSION` (`desktop/src/server/botlingd-start.ts`) is still `"3.0.0-m1"`
and moves to the 4.x line with this work. Features are chosen by capability flags in the peer `welcome`, never by
comparing version strings (T3 `05_remote.md`).

## SSH handling

Fixed options on every `ssh` the app runs **(design)**:

```
-S <own ControlPath> -o ControlMaster=yes -o ControlPersist=no
-o BatchMode=yes -o StrictHostKeyChecking=yes -o ForwardAgent=no -o ForwardX11=no
-o PermitLocalCommand=no -o RemoteCommand=none -o RequestTTY=no -o ExitOnForwardFailure=yes
-o ServerAliveInterval=15 -o ServerAliveCountMax=3      … -- <alias>
```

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
  agent with `BatchMode`, or an unknown alias. These show as a state on the satellite row.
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

All additions are to `desktop/src/protocol/` and are tested there; each is a protocol boundary (CS-03 mutation batch at
review).

### Satellite mode and the `peer` role

- A satellite `botlingd` runs in **satellite mode** (a flag in its config, written at setup). In satellite mode it has no
  window session, no heads, no routines and no satellites of its own; a request to add a satellite is refused (no chaining).
- `hello` gains `as: "peer"`. A satellite accepts it only with `peer.token` (constant-time compare); a `peer.token` hello
  without `as: "peer"` is refused, and `as: "peer"` with `botlingd.token` is refused. **The primary refuses every
  `as: "peer"` hello**, so the peer link is one-way: the primary is always the client.
- `RoleRule` gains a `peer` column (`desktop/src/protocol/roles.ts`). A peer session may send `hello`, `ping`, `bye`, `sub`,
  `unsub`, `ack` (only for its `peer:` stream) and `req` (only the names below). It may never send `cmd`, `admin`,
  `content.find` / `content.open`, or receive any `shell.*`. A peer session is not `local` for `localOnly` rows.
- The SSH login is still the real boundary: whoever can log in can read `botlingd.token` too. The `peer` role limits what
  the **frame link** can do, so a bug or an injected instruction on the primary cannot use the link as an admin session.

### `peer.worker.*` requests (primary → satellite)

| Request | Body | Result |
|---|---|---|
| `peer.worker.start` | `key`, `folder` (one of the satellite's allowed folders, by id), `engine`, `model?`, `effort?`, `name`, `instructions`, `bot` (display name, one clean line), `task` (the primary's `task_id`), `run` | `{ worker, created: boolean }` |
| `peer.worker.send` | `worker`, `run`, `message` | accepted / busy / ended |
| `peer.worker.cancel` | `worker`, `run` | `cancel.noted` semantics: noted, idempotent |
| `peer.worker.status` | `keys[]` or `workers[]` | each: `unknown`, `running`, `ended` (with outcome), `interrupted` |
| `peer.worker.ack` | `worker`, `run`, through `seq` | the satellite may prune events and the report up to there |
| `content.read` | `folder`, `path`, `offset`, `length` (≤ 256 KiB) | bytes as base64 in `res` / `res.part` |

### Idempotent start keys (T3 #17051)

- `key = sha256(primary serverId, bot id, task_id, run)` as 64 hex digits.
- **The primary records the task as `pending` with its key in its own ledger before it sends `peer.worker.start`.** The
  receipt to the head is returned from that record. If the primary dies before the satellite answers, the record is still
  there on restart.
- The satellite stores `key → worker` in its `server.db` in the same transaction that admits the worker. A start with a
  known key returns the same worker with `created: false` and starts nothing (CS-11).
- On every (re)link the primary sends `peer.worker.status { keys }` for its pending and running records:
  `unknown` + still pending → resend `start` with the same key; known → adopt it; a record cancelled in the meantime is
  never started (the cancel is checked again after every `await`, CS-02).

### The `peer:` stream

- Stream id `peer:<primary serverId>` (the stream-id pattern in `desktop/src/protocol/stream-id-constraints.ts` gains the
  `peer` prefix; CS-04 applies to every test that pins the pattern). The satellite writes one entry per worker event,
  in the normalized worker event form (`desktop/src/core/worker-core/events.ts`), with the existing log cursor
  `(logId, seq)` so the primary catches up from its cursor after a drop.
- It carries worker events, approval requests (below), the final report and `interrupted` markers. It never carries
  `shell.*` or anything addressed to the window.
- Retention on the satellite: an entry stays until the primary acks it, or for 14 days, within a size cap (oldest acked
  entries go first; unacked entries are never dropped silently: hitting the cap stops new `start`s with a clear error).

### Approvals

A satellite worker whose engine asks for an approval sends it on the `peer:` stream; the primary shows it in the existing
approval flow of the bot that started the worker and answers with a `req`. **Fail closed:** a lost link, a timeout or an
unknown request id is a deny (Core Contract item 4, L-009). This is the engine's per-tool approval the bot already uses
locally, not a per-handoff approval.

### `welcome.servers` with several entries

The primary's `welcome` to the window lists itself and each satellite:
`{ id, name, state, since }` with `state` from the existing `ServerState` (`live`, `stale` = linked before but not now,
`gone` = removed or failing setup). The window only displays them; it never dials them. `SERVER_NAME = "This Mac"`
(`desktop/src/server/botlingd-config.ts`) becomes the machine's host name or the name the user gave, on the primary and
on satellites alike. Tests that assume one entry are found and fixed under CS-04. The array cap stays 64.

### Capabilities in the peer `welcome`

The satellite's `welcome` to a peer carries `peer: { bundle, capabilities }`: per engine `found` / `signedIn` (checked in the
**service's** environment, not the SSH shell), `contentRead`, `workerStart` version, approvals relay. The primary offers a
satellite as a `host` only for what it declares.

## `app_handoff` `host`, and how the model sees it (T3 #49749)

T3 Code had two tools for "do this on the other machine" (delegate a task, move the thread), and models picked the wrong one.
Botling adds **no new tool** **(design)**:

- One optional parameter, `host`, on the existing `app_handoff` in all three forms (`desktop/src/core/app-tools/registry.ts`).
  Its value is a **place**: `<satellite name>/<folder label>`, e.g. `buildbox/api`. Omitted means "here", today's behavior.
- The parameter and the places sentence appear only when the experimental switch is on **and** at least one satellite is
  set up (CS-18). The list of places with their absolute paths is in the delegation prompt section
  (`desktop/src/core/prompts/delegation.ts`), not in the JSON schema, so adding a satellite does not change a Codex
  thread's tool inventory (Codex keeps dynamic tools from `thread/start`; `toolInventoryKeepsSession` is false for it).
- The description says only what limits the choice (CS-20): the worker runs on that machine in that folder; it cannot see
  this machine's files; this chat and its head stay here; the worker cannot hand off to another machine. There is no
  "move this chat" wording anywhere.
- An unknown or stale place is refused with the list of valid places in the error; nothing is recorded.
- The receipt and `<app_task_result>` carry `host` so the head can tell local and satellite workers apart.
- Workers never get `host`: a worker's `app_handoff` (where a worker has one) and every satellite worker's tool inventory
  omit it, and the primary refuses `host` from any caller that is not a head (no chaining).
- Satellite workers get no `app_browser_*` tools: the browser is on the Mac and a satellite must not drive it.

## Failure modes

| Failure | Behavior |
|---|---|
| Satellite drops mid-turn (network, Mac sleeps, lid) | The satellite `botlingd` is a service; the worker keeps running and its events stay in the `peer:` stream. The supervisor reconnects within the backoff rules, re-subscribes from the cursor, and the report reaches the head as usual. The worker row shows "satellite offline" meanwhile; the head is not blocked (it already ended its turn after the receipt). |
| Satellite reboots or `botlingd` crashes mid-turn | systemd restarts `botlingd`; the engine process is gone. On start the satellite marks every run whose process group is gone as `interrupted` (as `turn.interrupted` does today) and writes that to the `peer:` stream. **Nothing is re-run automatically.** The primary delivers an `<app_task_result>` with outcome `interrupted`; the head decides whether to `app_send_message` (same session, next run). |
| The `start` reply is lost | The task is already `pending` on the primary. On relink, `peer.worker.status { keys }` finds it; a known key is adopted, an unknown one is resent with the same key. One worker at most. |
| `app_cancel_task` while the satellite is offline | Recorded as cancelled on the primary at once; sent on relink; a pending start for it is never sent. |
| Mac sleeps / wakes | Masters die by `ServerAlive*`; satellite workers continue. On wake: unverified → `-O check` → reconnect only what failed. Reports that finished during sleep arrive after relink. |
| Primary off for days | Finished reports wait on the satellite until acked (14 days, size cap). Past the cap new starts are refused, nothing unacked is deleted. |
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
2. **The allowed-folder list limits where a worker starts and what `content.read` serves, not what the worker's shell can
   touch.** A worker whose engine permissions allow shell commands can reach anything the satellite user can, including
   that user's other files, network and credentials (engine sign-ins, SSH keys, cloud tokens) on that machine.
3. **The SSH login is the boundary.** Any process running as the user on the Mac can use the app's master and forwarded
   socket; anyone who can log in to the satellite can read `botlingd.token`. Botling adds no cryptography of its own.
4. **A compromised satellite can write text that reaches a head** (reports, worker events). It cannot drive the Mac's
   browser or windows, cannot open a link to the primary, and its text is escaped as untrusted (L-004), but prompt
   injection through report text remains possible.

**Limits kept, none of which asks the user anything:**

- per-satellite **allowed-folder list** set at setup (real paths, checked again at start with dev:ino; `content.read` reads
  through one checked descriptor, CS-17);
- **no chaining:** satellites cannot have satellites, cannot open a link to the primary, and satellite workers never get
  `host`;
- the narrow **`peer` role** instead of a local admin session;
- **remote must not drive local `shell.*` or the browser** (`packages.md` §7, VS Code "Vibe Hacking"): no `shell.*` on the
  peer link, no `app_browser_*` for satellite workers, and the primary never turns satellite content into a `shell.*` ask;
- per-tool engine approvals still work and fail closed (see "Approvals").

The security review before general release covers: the SSH argv and alias handling, token reads, socket and folder
permissions, the `peer` role table, `content.read` containment, the idempotency ledger, and this list of accepted risks.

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
