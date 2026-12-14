# Remote v1: a phone or second computer on the user's own relay

Status: first version, **off by default**, verified only locally (loopback relay, temporary folders, test botlingd).
A separate review is required before any real deployment (public relay, real host, real data).

## What it is

A responsive web page (phone 390×844 and desktop 1280) that operates the bots of one or more running `botlingd`
hosts through a relay the user runs themselves:

```
phone / 2nd computer ──wss──▶ user's relay ◀──wss── host agent ──unix socket──▶ botlingd (unchanged)
   (page from the relay)      (relay/src)          (desktop/src/remote)          (botlingd.sock, token 0600)
```

- **Host agent** (`desktop/src/remote/agent-main.ts`, built to `out/remote/agent.cjs`): runs beside `botlingd`, joins
  its local socket as an ordinary local front end with device id `remote-v1`, and connects **out** to the relay. It
  opens no port.
- **Relay** (`relay/src`, built to `out/relay/main.cjs`): forwards opaque frames between a host and its paired
  devices, and serves the page's four static files. It knows no bots and no commands.
- **Page** (`desktop/web-remote`, built to `out/web-remote/`): Waiting (home), Chat and Progress tabs; a host list to
  switch hosts; on wide screens the host and bot list sits left of the chat and shows the source host and connection
  state.

### New boundary vs the old scope

`docs/remote-server-ssh.md` ("Out of scope", "Phase 2") excluded any relay or hosted service and left a phone page
for a later phase. The user has since chosen **a self-owned relay** for this phase. What changes and what does not:

| | `remote-server-ssh.md` (SSH-managed remote) | Remote v1 |
|---|---|---|
| Who connects | the desktop app, over SSH | a paired phone/browser, over the user's relay |
| What it reaches | the full front-end protocol | 7 whitelisted ops (below), nothing else |
| Relay | none | user-run `relay/src`, room allowlist, no default address |
| botlingd | unchanged | unchanged (the agent is just another local front end) |
| Old `wss://relay.driseam.com/ws` (`docs/mobile-relay.md`) | not used | **not used, never a default**; the agent needs an explicit `--relay` |

No change to bot tool permissions, prompt rules or settings files. No restart of v5, no old E2EE stack.

## Security model

### What a device can do

The gateway (`desktop/src/remote/gateway.ts`) is a separate whitelist, not the general session dispatch:

| op | does | notes |
|---|---|---|
| `host.info` | host id/name, device expiry | |
| `bots.list` | bots in the device's scope: name, state, progress, workers, waiting | no folders, no paths |
| `chat.read` | the last ≤ 80 lines of one bot | trimmed to fit one frame (≤ 192 KiB serialized) |
| `chat.send` | send text (≤ 8000 chars) | journaled by `(device, key)` |
| `chat.choose` | pick one ordinary choice | not approvals, not action choices; once per line |
| `chat.answer` | answer a single-choice question group | multi-select → "answer elsewhere"; once per line |
| `receipt` | result of an earlier action by its key | `done` / `pending` / `failed` / `unknown` |

Anything else (`turn.stop`, `component.approve`, `shell.*`, `shell.done`, install, settings, plugins, raw RPC, files)
is refused before parsing. Approvals and sensitive cards show as "answer on the computer". No stop or approve rights
are added.

The agent never presents itself as `desktop`, so it never gets `shell.attach`, and the global `localOnly` default in
`server/slots/basis.ts` is not relaxed; botlingd's own checks apply to everything it forwards.

### Pairing, scope and revocation

- `agent pair [--bots id,id] [--project <folder>]` prints a one-time link `https://<relay>/#pair=<…>` valid 5 minutes.
  The secret is in the URL fragment (never sent to the relay as a path or query); the relay sees only its SHA-256 on
  the allow list. Use spends the offer.
- The device gets its own random token (stored hashed on the host, 30-day expiry), scoped to listed bots or one
  project folder. Scope is checked per call, per bot.
- `agent revoke <device>` takes effect at once: the device record is re-read (file stamp) and re-checked **right
  before** every dispatch, at the relay's allow list (peer closed 4403), and a revoked token stays out after host or
  relay reconnects.
- Per host: each host has its own room, device store and journal. Two hosts with the same bot id are fully isolated
  (tested in `desktop/test/unit/remote-hosts.test.ts`).

### Threat model and limits of v1

- **The relay operator can read traffic.** Frames carry plaintext JSON inside TLS (`wss://`); there is no end-to-end
  layer in v1. This is acceptable only because the relay is the user's own; it must not be a shared or third-party
  relay. E2E is a candidate for a later version.
- Rooms not listed in the relay's config are refused (`room_not_listed`, 4403), so a relay cannot be used by
  strangers' hosts. With no rooms configured the relay serves nobody.
- The page runs under `default-src 'none'; script-src 'self'; …; frame-ancestors 'none'`; it has no third-party code.
- State files (`host.json`, `devices.json`, `journal.json`) are 0600 in a 0700 folder, written by tmp + rename.

## Delivery and resend rules

- Every action carries a random per-action key made by the tab. The host journals `deviceId:key`; a repeat (same
  tab retry or a second tab with the same pending action) returns the stored result, and concurrent duplicates share
  one in-flight promise. Same text sent twice with two keys gives two messages.
- Decisions (`choose`/`answer`) are locked per line: the second different decision gets `already_answered`.
- **Offline only keeps drafts.** Nothing is queued for later sending.
- An action sent but unanswered when the connection dropped is marked **unconfirmed**, not failed. After reconnect
  the page asks `receipt` by the original key (again on each reconnect, or by the item's check button): `done` clears
  it, `pending` keeps it unconfirmed, `unknown` means it never arrived and `failed` that it was refused (a message's
  text goes back to the draft; a decision is just dropped and the line shows its current state). **Nothing is
  resent automatically, decisions least of all.**
- On the host, an action whose botlingd outcome is late is `pending` by its FeLink slot, and settles from the
  durable outbox later (`journal.pendingBySlot`).
- Replies: `chat.send`'s done result gives `replyId` = botlingd's `applied.result.messageId` (the AI reply line);
  turns are told apart by `running.turnId`, not by `MessageView.queued`.
- Reads after reconnect are a fresh `chat.read`/`bots.list` (catch-up only reads).

## Old relay compatibility (`a3b968bbb^:relay/src/relay.ts`)

Kept: the wire v1 frames `desk{v,key}`, `allow{list:[{h,exp}]}`, `to`, `kick`, `open`/`from`/`close` for the host;
`join{v,room,token}` and `d` for devices; close codes; the token bucket limiter (`relay/src/limits.ts`, ported).

Differences (an old relay cannot serve v1 unchanged; a v1 relay is needed):

| | old | v1 |
|---|---|---|
| rooms | any | only `--rooms` / `RELAY_ROOMS` listed (43-char room ids) |
| payload `d` | E2E ciphertext | plaintext JSON inside TLS (user's own relay) |
| per-peer rate | host pacer 45/s, burst 150 | relay 20/s, burst 60; host agent paces at 15/s, burst 40, FIFO, leaving room for control frames |
| frame size | 4 MiB | relay 2 MiB; host answers ≤ 192 KiB measured as the whole serialized UTF-8 frame, chat pages trimmed to fit |
| WebSocket | `ws` package | `relay/src/ws-server.ts` (text only, masked client frames, 1009 on oversize) |
| allow after reconnect | sent once | re-sent on every host `ready` |
| static page | separate | the relay serves exactly `index.html`, `app.js`, `remote.css`, `manifest.webmanifest` |

## Use (local only until reviewed)

```sh
# relay, loopback only
node out/relay/main.cjs --host 127.0.0.1 --port 8787 --static out/web-remote --rooms <room id>
# host agent, beside a running botlingd
node out/remote/agent.cjs init  --server-data <botlingd data> --name "Studio Mac" --relay ws://127.0.0.1:8787/ws
node out/remote/agent.cjs room  --server-data <botlingd data>        # the room id for --rooms
node out/remote/agent.cjs pair  --server-data <botlingd data> [--bots a,b] [--project <folder>]
node out/remote/agent.cjs run   --server-data <botlingd data>
node out/remote/agent.cjs devices | revoke <device id>
```

`init` accepts only `wss://` or `ws://` to loopback. Nothing starts the agent or the relay automatically; no
setting enables them.

## Tests

| file | covers |
|---|---|
| `desktop/test/unit/remote-relay.test.ts` | forward, revoke, unlisted room refused, revoked token not revived after host reconnect, near-limit vs oversize frame, static files + CSP, config |
| `desktop/test/unit/remote-gateway.test.ts` | whitelist (incl. `shell.done`, `turn.stop`, `component.approve`), approvals/multi-select refused, two tabs same key → one dispatch, two keys race → one wins, same text two keys → two messages, last-moment revoke, scope, receipts across restart, pending by slot, 0600 files, paging and line cut |
| `desktop/test/unit/remote-hosts.test.ts` | two hosts with the same bot id over a real relay: isolated reads, sends, notices; spent pairing code; revoke on A while B works; A restart keeps the revoke; unconfirmed on drop then receipt, no resend |
| `desktop/test/unit/remote-daemon.test.ts` | a real botlingd (fake engine): bots list, a real message and reply, a choice taken once, revoke |

## Not in v1 / next

E2E encryption between page and host; multi-select answers; push notifications; the page in the desktop app's
settings; deployment guide. Each needs its own review. Deployment needs a security review first.
