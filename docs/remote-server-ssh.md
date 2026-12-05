# SSH-managed remote `botlingd` (design, phase 1)

Status: **v5 pilot transport implemented**. For manual deployment and the Unix HTTP/SSE
forward see [the desktop SSH rehearsal](../desktop/README.md#ssh-rehearsal). The FeLink
port, installer, and settings described below remain design work. Written 2026-12-01 for Botling 4.0.0 (card D2). User decision the
same day: 「我想要的是真的跨機。就是我可以提供機器當作 remote server，我不想要過 Tailscale」 (real cross-machine use: the user
supplies a machine to act as the remote server, no Tailscale). Direction chosen: the way T3 Code's desktop app manages
an SSH remote, not a network-exposed server. Tier: Tier 1 for this surface only (`docs/plugin-tiers.md`).

Sources read: `.bot/artifacts/arch-review/work-remote-mobile/body.html` (T3 Code comparison, 2026-12-01), the files
named below in this tree, `docs/remote-workers.md` and `docs/mobile-relay.md` (both obsolete, see the last section).
Statements about the code say which file they come from; statements marked **(design)** are decisions in this document
and **(unverified)** means nobody has tried it yet.

## What it is

One machine the user owns (a Linux box, a Mac mini, a VM) runs the **same `botlingd`** the desktop app runs locally.
The Botling window on the user's computer does not start its own `botlingd` for that workspace; it connects to the
remote one. Bots, turns, engine CLIs (`claude`, `codex`, …), git, files and worktrees all stay on the remote machine.
The window is only a front end, exactly as it is for the local `botlingd` today.

```
 desktop app (user's computer)                     remote machine
 ─────────────────────────────                     ──────────────
 FeLink  ── frames ──▶ local Unix socket ═══ ssh ═══▶ botlingd.sock ◀── botlingd (systemd user service)
 (src/fe-link)         (forwarded by the app)        (same frame protocol, no new port)
```

- **Transport:** the app runs the user's `ssh` and forwards the remote Unix socket (`botlingd.sock`, see
  `desktop/src/server/session/paths.ts`) to a Unix socket on the local machine (OpenSSH `-L <local.sock>:<remote.sock>`),
  placed in a private (0700) folder under the app's data folder. **No TCP port is opened on either side.** **(design)**
- **Authentication:** SSH keys (agent or key file; `BatchMode=yes`, so a password prompt is never needed or shown). The
  user's `~/.ssh/config` is the host list. Host keys are checked strictly; the app never turns host-key checking off.
  Botling adds no account, no token exchange and no cryptography of its own. **(design)**
- **Protocol:** unchanged. The window's link (`desktop/src/fe-link`, dial in `desktop/src/server/unix-dial.ts`) already
  dials a Unix socket path and sends a `hello` with the local token (`session.ts`); pointing it at the forwarded socket
  is a different path string, not a different protocol. See "What `fe-link` needs".

## Install and version match on every connect

Over the SSH connection, on every connect, before the socket is forwarded **(design)**:

1. Read the remote's installed Botling version (a small `version` file next to the install, or `botlingd --version`).
2. If it is missing or differs from the app's own version: copy the matching `botlingd` bundle over (the app carries it,
   `out/server/` is built by `desktop/build.mjs`; the copy goes through the same SSH connection, as `scp`/`ssh … tar`),
   verify its SHA-256 against the value the app holds, and put it in place with a rename. A failed or partial upload
   leaves the previous install running.
3. Install and start the service: `botlingd service install` writes a **systemd user unit** on Linux
   (`desktop/src/server/service/systemd.ts`: `Restart=on-failure`, `WantedBy=default.target`); on a Mac remote it writes a
   LaunchAgent (same module). On Linux the user service must survive logout: `loginctl enable-linger <user>` (the app
   checks for it and tells the user the one command if it is not set; it never uses `sudo`).
4. Wait for `botlingd status --json` to say it is running and give the socket path, then forward.
5. If an older server is running and the version differs, restart it on the new bundle only when no turn is under way
   (`botlingd status` lists turns from `server.db`); otherwise tell the user and connect to the old one only if the
   protocol ranges in `welcome` (`protocol: { min, max }`, `minFeVersion`) still overlap. If they do not overlap the
   window shows "needs update", the state `minFeVersion` already drives.

Notes on what exists today and what the match needs:

- `BOTLINGD_VERSION` in `desktop/src/server/botlingd-setup.ts` is `"3.0.0-m1"`, the daemon's own constant, not
  `desktop/package.json`'s version (`4.0.0`); `FE_VERSION` in `main-v3/server-client.ts` is the same string. "Same version"
  must be defined by the app's package version, so the build must stamp it into the bundle. **(open question 3)**
- `botlingd` runs under plain Node (`src/server/main.ts` header: "plain Node and under Electron as Node"). The remote needs
  Node 22+ (the headless pack's requirement, `desktop/scripts/pack-headless.sh`). **(open question 2)**
- `scripts/pack-headless.sh` packs `out/core`, `out/host`, `out/cli` and the built-in plugins but **not** `out/server`; the
  remote install needs its own packing step that includes `out/server/main.cjs`, `characters.json` and the built-in
  plugins (minus `botling.terminal`'s native PTY build, as `pack-headless.sh` already does). **(design)**

## Attachments and file preview go through the connection

Today the window and `botlingd` share a disk. Two places depend on that, found in this tree:

- `content.file` (`desktop/src/protocol/messages.ts`) returns a **file `path`** with a stat signature and chunk hashes;
  Electron main then streams that file itself (`desktop/src/main-v3/content-protocol.ts`, range requests, pdf.js,
  image previews). With a remote server that path is on the remote disk, so main cannot open it.
- Attachments the user adds in the composer are handled by `files.*` and `attachment.file` commands
  (`desktop/src/protocol/scopes.ts`). The `attachment.file`, `files.add`, `project.files`, `project.preview` rows are scope
  `machine`, i.e. they assume the caller is on the machine.

Design: a **byte path over the same SSH connection**, no new port **(design, unverified)**:

- **Preview (remote → window):** when the server is remote, main reads the file named by `content.file` through a short
  `ssh <host> -- <reader>` exec on the already-open (multiplexed) connection, restarts on `Range` requests, and applies the
  same stat/chunk-hash checks the local path applies (the server's `ContentFile` already carries them). The reader is a
  tiny script the install puts next to `botlingd`; it opens the path read-only, refuses symlinks that leave the allowed
  folders and prints nothing but bytes.
- **Attachments (window → remote):** the window uploads the chosen file through the same connection into the bot's
  attachment folder on the remote, then sends the remote path in the existing command. The size limit and the folder are the
  ones the local flow uses today.
- The alternative is two new frame types carrying bytes. It is simpler to reason about (one connection, existing
  reconnect) but it changes the wire and any protocol test that pins it. **(open question 4)**

## Built-in browser

The browser pane and the `app_browser_*` tools are Electron on the user's computer: the server's asks reach the window as
`shell.*` frames (local-only roles, `desktop/src/protocol/roles.ts`). That keeps working with a remote server, because the
window is still the one attached. What changes:

- A page the agent opens at `localhost:3000` on the **remote** (a dev server it started) is not reachable from the user's
  computer. Phase 1 behavior: the window says so. Option: forward that port over the same SSH connection on request
  (`-L`), asked for by the user in a card, never automatically. **(open question 5)**
- Screenshots and extraction see the user's network and cookies, not the remote's. This is stated in the UI copy for remote
  workspaces; it is not "fixed".
- `shell.*` requests fail fast when no window is attached (existing behavior); a remote server with no window connected
  returns the existing failure, not a hang.

## Engine CLI `PATH` on the remote

A systemd **user** service does not read the login shell's profile, so `claude`, `codex`, `node`, `git` installed by nvm,
Homebrew or `~/.local/bin` are not on its `PATH`. **(design)**

- At install time the app runs `ssh <host> -- "$SHELL" -lc 'printf %s "$PATH"'` and writes that `PATH` into the unit's
  `Environment=` (the unit already supports `Environment=` lines, `systemd.ts` `quoteSystemdEnv`). It is refreshed on every
  connect, so installing a CLI later needs only a reconnect.
- The user signs the engine CLIs in **on the remote** (`claude`, `codex login`, …). The app never copies credentials from the
  local machine. The settings page shows, per engine, whether the CLI is found and signed in on the remote.
- Linux has no macOS Keychain: plugin secrets that `safeStorage`/Keychain hold are not available there
  (`docs/headless-run.md`), and the terminal and browser plugins are unavailable. The remote workspace hides what the
  capability flags (`docs/engine-contract.md`) and the plugin list say is unavailable; it lists the unsupported items in
  the settings page.

## What the app's `fe-link` needs

**Nothing new on the wire.** The link already:

- dials by a socket path and re-dials with backoff when the dial fails (`desktop/src/server/unix-dial.ts` reports ENOENT/ECONNREFUSED);
- keeps a durable outbox with an origin epoch and per-stream cursors (`desktop/src/fe-link/outbox.ts`, `cursors.ts`), so
  commands sent while the connection was down are delivered once after reconnect, and streams catch up from their cursor;
- negotiates through `welcome` (`protocol` range, `minFeVersion`).

What the **app** (not the link) gets as new work: the SSH process manager (spawn, keep alive, restart the forward with
backoff, kill on quit), the remote-install steps above, the byte reader, a "Remote servers" settings page (host from
`~/.ssh/config`, status, install/refresh, remove), and a way to read the remote `botlingd.token` over SSH before `hello`
(the token file is `botlingd.token` in the remote data folder). Roles marked `localOnly` (`admin`, `content.*`, `shell.*`)
stay valid because botlingd sees an ordinary Unix-socket peer; **the security boundary is therefore the SSH login**, and the
forwarded local socket must be private to the user (0700 folder, 0600 socket). **(design)** The rule that the remote's
`~/.ssh/authorized_keys` decides who may use the server, and Botling adds nothing, is deliberate.

## Failure modes

| Failure | Behavior |
|---|---|
| SSH drops (network, sleep, lid) | The remote `botlingd` keeps running (it is a service), so turns continue. The app restarts the forward with backoff; `FeLink` re-dials, the outbox delivers once, streams resume from cursors. The window shows a connection state in the existing way; nothing is cleared and redrawn. |
| Host key changed | Refuse and show the new fingerprint; never auto-accept. |
| Remote `botlingd` crashed | systemd restarts it (`Restart=on-failure`, 5 s); the link reconnects. |
| Version differs and a turn is under way | Do not restart the server under a running turn; tell the user (see install step 5). |
| Upload of a new bundle cut off | Previous install untouched (rename only after checksum). |
| Linger not enabled | Service stops at logout; the app tells the user the exact command. |
| Disk full / data dir locked | `botlingd` exits 75 when another process holds the data folder (`main.ts`); the app shows that text. |
| Token file missing/unreadable | Fail closed: no `hello` is sent; the page says to reinstall. |
| Engine CLI not found/not signed in | The bot's turn fails with the engine's own message; the settings page flags it before. |

## Out of scope

Tailscale (neither required nor managed), any relay or hosted service, own cryptography or a new handshake, a
`botling-agent` on the remote (the remote runs `botlingd`, not an agent), clusters or several remotes serving one bot,
native mobile apps, reviving the stack removed on 2026-11-27 (the relay, HTTPS/Cloudflare bridge, `botling-agent`,
cluster sync, peer file fetch), a server listening on `0.0.0.0`, and Windows remotes.

## Phase 2 (not designed here)

A phone or another computer's browser connecting over public HTTPS to a `botlingd` with a device-pairing flow (pairing code
in the URL fragment, per-device scopes through the existing `read`/`reply`/`approve`/`manage` levels, Web Push) is a
possible later step. It exposes a server that can run commands for whoever can answer in a chat, so it **needs a separate
security review before any design is accepted**, and nothing in phase 1 should be shaped around it.

## Open questions for the user

1. **Remotes this phase supports:** Linux only, or also a Mac remote? (The service code covers both; the install and PATH
   steps above are written for both, but only Linux is verified-by-reading.)
2. **Node on the remote:** require Node 22+ installed by the user, or have the installer provide one under `~/.botling`?
   (Providing one means shipping or downloading a runtime; requiring one is a prerequisite the settings page must check.)
3. **What "same version" means:** the app's package version (`4.0.0`) stamped into the server bundle, replacing the
   `3.0.0-m1` constants? This touches core files and is not part of this docs card.
4. **Byte path:** SSH exec reader (no wire change, described above) or two new frame types (one connection, but a wire
   change)?
5. **Dev-server ports and the built-in browser:** forward a remote `localhost` port on request, or leave it unsupported in
   phase 1?
6. **One remote per workspace, or several at once** in one window (the local `botlingd` and a remote side by side)? The
   design above assumes a window attaches to one server at a time per workspace.
7. **Where project folders live:** only on the remote, or may a local folder be pushed (a git bundle, as the removed
   remote-workers feature did)? Phase 1 assumes remote-only folders.
8. **Release gating:** this is Tier 1 but still needs a release line decision; see "Open for 4.x" in
   `docs/release-v3.md`.

## Obsolete docs (kept, not deleted)

| Doc | Status |
|---|---|
| `docs/remote-workers.md` | **Obsolete.** Describes `botling-agent` (ssh and relay machines, `desktop/src/remote/`), removed on 2026-11-27; `desktop/src/remote/` is not in the tree. Kept for history. The only idea carried over is the `BatchMode=yes` SSH rule and strict host-key checking. |
| `docs/mobile-relay.md` | **Obsolete.** Describes the relay, `desktop/src/mobile-relay/`, the HTTPS bridge and the 2.x/3.x phone pages; `relay/`, `desktop/mobile/`, `desktop/web-v3/` and `desktop/src/mobile-bridge/` are not in the tree. Kept for history; phase 2 above would be designed again, not revived from it. |

`docs/headless-run.md` (`botling run`) is current and unrelated to this design, but its Linux limits (no Keychain, no
terminal) apply to the remote.
