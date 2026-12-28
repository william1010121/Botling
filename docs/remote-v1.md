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
  devices, and serves the page's static files. It knows no bots and no commands.
- **Page** (`desktop/web-remote`, built to `out/web-remote/`): the bot list (home) or one bot's chat, no tab bar;
  one host button (name, state, ▾) whose menu lists the hosts (state, bots, waiting count, removal) and adds one
  by a pasted pairing link; on wide screens the bot list sits left of the chat. Look: the 2026-12-16 redesign,
  `.bot/artifacts/phone-redesign/`.

### New boundary vs the old scope

`docs/remote-server-ssh.md` ("Out of scope", "Phase 2") excluded any relay or hosted service and left a phone page
for a later phase. The user has since chosen **a self-owned relay** for this phase. What changes and what does not:

| | `remote-server-ssh.md` (SSH-managed remote) | Remote v1 |
|---|---|---|
| Who connects | the desktop app, over SSH | a paired phone/browser, over the user's relay |
| What it reaches | the full front-end protocol | the whitelisted ops below, nothing else |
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
| `bots.list` | bots in the device's scope: name, state, progress, pinned, `idle` and `rank` (the desktop's Idle group and the order within it or within Pinned; settings `pinnedBots`/`idleBots`, ids compared case-insensitively; Main bot, Maintainer and sub bots are never idle), colour (the one the desktop settled, same shape only), Maintainer, last activity; workers (every running one, then the newest finished, ≤ 30) with engine and, for the 12 newest running, the last step (≤ 200 chars); waiting items with, when answerable here, the question (its last paragraph, ≤ 400 chars) and options (≤ 200-char labels) or a single-choice group (a line with `questions` is a group whatever `choices` holds: the core copies the first question's options there) | no folders, no paths; read with `chat.snapshot`, `waiting.list`, `settings.get` (pins, the Idle group and colours only are copied), `subagent.view` (running workers' last steps) and `chat.open` (the lines of new waiting questions, ≤ 12 bots a list, cached per question, never followed; `replied: true` on an item when the user's own words in that chat are newer than the question (not a plugin's, queued or failed words), read again only when the bot's last activity moved and at most once per 10 s, absent when not known; and for `last`, an idle bot's last sentence as plain words, ≤ 80 chars, ≤ 12 bots read a list, newest first, read again only when the bot's last activity moved, only bots in scope); an approval, an action choice, a multi-select or a too large group is `answerable: false`; a bot with tool approvals a device can answer also has `ask` (how many, and the oldest one's line, tool and command, ≤ 200 chars), and its `approvals` count includes the open cards that never expire (see below); fitted to one frame by its serialized size: finished workers go first (newest 3 kept per idle bot, then 10, 3, 0 per bot) and then the `last` sentences (neither marks the list cut), then options' details, then the question and options of waiting items after the first ones (halving), then running workers, then waiting items (halved), then the last bots; marked `cut` and said under the bot list |
| `chat.markRead` | `botId`, `through` (the newest line the page showed): the bot's unread count goes to 0, on the computer too (botlingd's own `chat.read`) | a bot in the device's scope only; `changed` and nothing marked when the chat has a newer line than `through`; the device checked again after the reads (`mark-read.ts`); `ready` says `reads: true` (an older agent: never sent) |
| `chat.read` | the last ≤ 80 lines of one bot | trimmed to fit one frame (≤ 192 KiB serialized); `running.since`: when the reply under way began; `peek: true` (only to an agent whose `bots.list` says `peek: true`): the same read under the same checks, without following the bot; `progress`: running workers' progress (see "Steps of a reply and of a worker") |
| `chat.older` | `botId`, `before` (a line id), `limit` ≤ 80: the lines just before that one, back to the chat's start | a bot in the device's scope only, the device and its scope checked again after the read (`older.ts`); botlingd's own `chat.history`; dividers left out, trimmed to one frame, `more` while older lines remain; for reading only (nothing in them is `answerable`); `ready` says `history: true` (an older agent: never sent); see "Older lines, copy and quote" |
| `chat.search` | `query` (1–100) | only the bots in the device's scope are named to botlingd, and the device and its scope are read again after the search (`search.ts`); a read-only scan of the chats botlingd holds (`core/chat-search.ts`), dividers left out, the newest 40 matching lines with a short excerpt, one frame; the words and excerpts are never logged; `ready` says `search: true` (an older agent or botlingd: never sent); see "Searching the chats" |
| `work.read` | the steps of one reply (`messageId`) or of one of the bot's own workers (`workerId`), newest 40 first, `step` for those before one | a bot in scope; a line the device can read (or `before`, as `render.get`); a worker only of that bot's rows; kind, short line and state of each step, never a tool's input or output; a worker's task and report with the newest page; the device checked again after the reads (`worklog.ts`); `ready` says `work: true` (an older agent: never sent) |
| `render.get` | one chart (html_render) a line of that bot's chat names | only an id a line among the last 80 names, or, with `before`, one among those just before that line (`renders`), read through botlingd's `chat.htmlRender` by that line; over one frame, or a chart botlingd gives only in parts (over 128 KiB) or one that reads data files, `too_large`; device re-checked after the reads |
| `file.read` | a piece (≤ 128 KiB) of a file a bot's own line links | the device names bot, line and link hash (and `before` for an older line), never a path; see "Files a bot linked" |
| `widgets.read` | the components one bot has pinned (≤ 20): id, name, chip, state, the computer's own time text, and a hash of the template and of the data | a bot in scope; never a command, folder, detail or error; see "Pinned widgets" |
| `widgets.part` | one template or data of a listed pin, gzipped, in pieces ≤ 96 KiB (≤ 1 MiB before gzip) | by bot, pin id and hash, never a component name or path; changed content is `changed` |
| `widgets.refresh` | run again what the computer already allowed: one pin (its ↻), or the bot's "when shown" pins | no command in the request; 30 s per pin, one at a time per device, nothing queued |
| `card.read` | one component card a line shows: its name, state, sizes, the hashes of its template and data, and whether and how it can be pinned | by bot, line and place (and `before` for an older line), never a component name; never a command, folder, detail, error or picture; see "Component cards" |
| `card.part` | the template or data of that card, gzipped, in pieces ≤ 96 KiB (≤ 1 MiB before gzip) | by the same and a hash; changed content is `changed` |
| `card.pin` | pin that card's component to its bot, or take the pin off: `{botId, messageId, card, on, key}` | the computer's own `pin` / `unpin` of botling.board; no component, pin id or command in the request; runs nothing the computer has not allowed; see "Component cards" |
| `allow.read` | what one waiting component would run: `{botId, pin}` or `{botId, messageId, card, before?}` → component name, folder, the whole command, the Detail command, and a hash | a bot in scope; only a component that waits for its command (`already_answered` otherwise), and only when all of it can be shown; see "Allowing a component's command from the phone" |
| `allow.run` | allow that: the same ids with `{hash, key}` | no command in the request; everything read again from botlingd and refused (`changed`) when it differs; one answer at a time, once per key; given up unless botlingd takes it within 5 s, never sent later |
| `chat.send` | send text (≤ 50,000 characters and ≤ 240 KiB as JSON; see "Long messages"); `to`: the engine it goes to | journaled by `(device, key)`, `to` included; an engine no longer on for the bot: `engine_off`, nothing sent; see "Choosing the engine" |
| `bot.answer` | who the bot's new messages go to: `{botId, engine, was}` | the computer's `heads.answerWith`; a bot in scope, an engine on for it; `changed` when the computer no longer holds `was` |
| `chat.choose` | pick one ordinary choice | not approvals, not action choices, never a question group (botlingd would answer its first question and skip the rest); once per line |
| `chat.answer` | answer a single-choice question group (`picks`: an option's index or `{other}`, the user's own words ≤ 1000 chars, per question, every question answered), or an ordinary choice in words (`text` ≤ 8000 chars, recorded as that question's answer) | exactly one of `picks`/`text`; never an approval or an action choice; a group takes `picks` only; multi-select → "answer elsewhere"; once per line, the same lock as `chat.choose` |
| `approval.answer` | pick one button of a tool approval card: `{botId, messageId, index, action, hash, key}` (`action`: allowOnce, alwaysAllow or deny) | only a tool approval whose card was shown whole, still open, its text and buttons still those the page showed (`hash`), the button still doing what the page said; once per line, the computer's answer and the device's: the first wins; given up unless botlingd takes it within 5 s, never sent later |
| `turn.stop` | stop one reply of a bot in scope: `{botId, turnId, key}` | only while that turn is the one running (else `finished`); botlingd refuses an ended turn as well, so an old tap never stops a newer reply; journaled by `(device, key)` |
| `bot.settings` | one bot's choices: per engine on for it (the primary first) the model, thinking effort, worker model and worker effort, the models that engine offers (id and name only), and its pin and Idle | a bot in the device's scope; no paths, routes, commands or permissions; see "One bot's settings" |
| `bot.configure` | set one of `model`, `effort`, `workerModel`, `workerEffort` of one engine: `{botId, engine, field, value, was}` | a value offered for the bot now, or null (the default); else `bad_request`; `changed` when the computer no longer holds `was` |
| `bot.graphic` | set one of `graphicMode`, `polishedMode`, `slidesMode`: `{botId, field, value, was}`, both booleans | a bot in the device's scope; `changed` when the computer no longer holds `was`; only what the Mac's composer offers; see "Visual replies" |
| `bot.pin` | pin or unpin one bot: `{botId, value, was}` | only that bot's id is added to or taken out of `pinnedBots`; none for the Main bot, Maintainer, sub bots or (to pin) an idle bot |
| `bot.idle` | move one bot into or out of Idle: `{botId, value, was}` | the same, for `idleBots` |
| `receipt` | result of an earlier action by its key | `done` / `pending` / `failed` / `unknown` |

Anything else (`turn.start`, `component.approve`, `shell.*`, `shell.done`, install, raw `settings.set`/`bot.configure`, plugin
calls, raw RPC, any other file) is refused before parsing. Component question, plugin, install and remove cards are
answered only on the computer. A device can pin and unpin a component card a chat shows (`card.pin`) and allow the command
a component waits for (`allow.run`); a command is changed only on the computer, and no command comes from a device.

### Tool approvals from the phone

A paired device may answer a tool approval in its scope (user decision 2026-12-23; it replaces "no approve right").
**The risk this adds:** whoever holds an unlocked paired phone, or controls the relay, can allow calls, "always allow"
included (taken back only on the computer).

- The card (`approval.ts`) shows who asks (the bot, or its worker or subagent), the tool, the whole command or path and
  the reason it was stopped, with control and format characters written as `U+XXXX`. Buttons only for a card that holds
  all that would run: Bash, Read, WebFetch, Codex's monitored command and Antigravity's `execute`, nothing cut from it
  (the tool's own summary, the page's frame limits, over 8000 characters). Any other card (Edit and Write, whose card
  names the file only; MCP tools; Codex's permission requests) says to use the computer.
- Buttons are the card's own: once or not side by side, "always allow" apart below with what it covers. No
  confirmation step. `chat.choose` and `chat.answer` still refuse approvals.
- An answer is never late: offline it is not sent and not kept; the host gives it 5 s in botlingd's outbox and gives up
  what still waits when it restarts; the page never resends it (an unknown outcome is only asked by receipt).
- botlingd and Core take it as the `chat.choose` they already take from the agent; nothing on the computer changed.
- **A call auto mode blocked** has a card that never expires, and the app's own count of a bot's approvals leaves it
  out. The agent finds it in the chat (`chat.open`, nothing followed) and adds it to `approvals` and `ask`: it reads a
  chat again only when it has something newer (a working bot's at most once per 10 s) or had a card open, at most 12 a
  list; a chat quiet for 7 days is not read. Answered on the computer, it is gone from the next list. A new one shows at
  once when the bot is among the followed chats and idle; otherwise on the page's next list read (30 s), up to about
  40 s for a working bot. Like a question, it is no longer counted once the user wrote in that chat after it or after 7
  days (`lasts` on its line lets the page's pill apply the same rule); it can still be answered in the chat. A restart
  of Botling closes such a card ("No longer needed"): no count, no buttons.
- An older host agent sends no card (the page says "answer on the computer"); an older page ignores the new fields.

### Allowing a component's command from the phone

A component whose command (or Detail command) is not allowed in its folder waits: a pinned widget, and a card in a chat.
A paired device may allow it for a bot in its scope (the same user decision as tool approvals).
**The risk this adds:** whoever holds an unlocked paired phone, or controls the relay, can allow a component's command.
It is remembered for that folder, so it runs again without asking; it is taken back only on the computer.

- **What is shown** (`allow.ts`, `web-remote/src/allow.ts`): component, bot, folder, the whole command and the Detail
  command, control and format characters written as `U+XXXX`, in the tool approval's card; 允許 / 取消. Allow turns on a
  moment after the command appears, so the tap that opened it cannot press it. A command that was cut, or too long to
  show whole (over 8000 characters with folder and Detail), cannot be allowed here.
- **What is sent:** ids and the hash of what was shown. The agent reads the component, command and folder again and
  refuses when anything differs, when the component, pin or line is gone, when nothing waits any more, or when the device
  no longer has that bot (checked again after every await). One answer at a time; a key sent again does nothing again.
- **Who approves:** the computer's own commands. A chat card: `component.approve` (allows and runs). A pin:
  `plugins.approvalAsk` for what the computer's sheet would show, `plugins.approve`, then the pin's `pinCommand`, so the
  data appears without a second tap. The record is the computer's `approved-commands.json`, written by the app: allowed
  on the phone is allowed on the computer, and the reverse. No new store or setting.
- **Never late:** offline the button is off and nothing is kept; an answer with no reply says it may have been allowed
  and is not sent again.
- Needs the new agent (`allow: true` in `ready`) and the page the relay serves; an older agent: the page says to allow
  it on the computer. botlingd, botling.board and the Mac app are unchanged.

### Choosing the engine

A bot with two or more engines on shows the current one's mark at the left of the composer; a tap lists them (user
decision 2026-12-24). It does what the computer's composer pick does:

- A pick changes the bot's recipient from now on (`bot.answer` → `heads.answerWith`), so an open computer window moves
  its pick too, and a pick made there shows on the phone (`chat.read`'s `answer`).
- Every message also carries the engine shown when it was written (`chat.send`'s `to`), queued and offline ones
  included, and a retry keeps it (same key: never sent twice). An engine turned off for the bot meanwhile is refused
  (`engine_off`), not sent to another.
- Offline the mark shows but cannot be tapped. Choice cards and approvals go where they went.
- Needs an agent that says `answerWith: true` in `ready`; an older one: no mark, no `to`, and a message still waiting
  with an engine is held (it can be taken back). botlingd and the Mac app are unchanged.

`turn.stop` stops the bot's current reply only, as the desktop's Stop button does. App workers in their own process
(Claude) keep running; a native subagent inside the reply stops with it. Codex's and Antigravity's workers run inside
the bot's process: the interrupt leaves them, but if the engine does not answer it within the grace time the app ends
that process, and those workers end with it.

The agent never presents itself as `desktop`, so it never gets `shell.attach`, and the global `localOnly` default in
`server/slots/basis.ts` is not relaxed; botlingd's own checks apply to everything it forwards.

### Pairing, scope and revocation

- `agent pair [--bots id,id] [--project <folder>]` prints a one-time link `https://<relay>/#pair=<…>` valid 5 minutes.
  The secret is in the URL fragment (never sent to the relay as a path or query); the relay sees only its SHA-256 on
  the allow list. Use spends the offer.
- The page also takes the link pasted by hand (the whole link or its `#pair=` part): with no host paired it shows the
  paste field, and the `+` in the host list opens it for another host. An iOS Home Screen web app keeps its own storage,
  apart from Safari's, and has no address bar, so a device added to the Home Screen after pairing in Safari pairs again
  there by pasting a new link. A failed pairing keeps its link in the field, so it can be tried again.
- The device gets its own random token (stored hashed on the host, 180-day expiry), scoped to listed bots or one
  project folder. Scope is checked per call, per bot.
- `agent revoke <device>` takes effect at once: the device record is re-read (file stamp) and re-checked **right
  before** every dispatch, at the relay's allow list (peer closed 4403), and a revoked token stays out after host or
  relay reconnects.
- Per host: each host has its own room, device store and journal. Two hosts with the same bot id are fully isolated
  (tested in `desktop/test/unit/remote-hosts.test.ts`). A token is valid only in its own host's room.
- Two agents with the same room key: the newer one has the room; the older one is closed with 4401 and stops serving
  (it logs why) instead of taking the room back, until it is started again.
- Host agent bounds: at most 4 calls per device at the gateway at once (more are answered `busy` and never reach it;
  the page keeps an action answered `busy` unconfirmed and checks its receipt); at most 1 MiB queued for one device (over
  it the device is kicked and its frames dropped) and 8 MiB / 4 000 frames of devices' frames in all (over it the device
  with the most waiting is kicked). Room frames (allow list, kicks, `revoked` notices, pings) are never charged to a
  device and never get a device kicked: a kick or ping already waiting is not queued again, a newer allow list replaces
  one still waiting, and past their own bound (1 000 frames / 2 MiB) the agent drops the relay connection and connects
  again (every device joins again) instead of closing devices one by one. A revocation goes ahead of everything queued
  and drops the device's waiting frames. The agent pings the relay every 20 s and reconnects (jittered backoff) when the
  relay is silent for 60 s or no `ready` comes; the page pings every 20 s, gives up after 45 s of silence or 15 s without
  the host's `ready`, and probes its connection when it comes back to the foreground (see "A bad line").
- **What a newer agent and page add (features 1).** The agent says `features: 1` in `ready`; only then does the page use
  the three additions, so either side may be updated first (an old page ignores `features`; an old agent is sent nothing
  new). None gives the device a new right: each is the same data as `chat.read`/`bots.list`, under the same scope and
  revocation checks.
  - `{t:"watch", botId|null}`: the chat on screen. While its reply is being written the agent sends
    `{t:"live", botId, messageId, at, text}` (the line's text from `at` on), at most every 150 ms per device and slower
    when more devices watch (150 ms × watchers), never while a frame still waits in that device's queue, and only after
    checking again that the device is valid and sees the bot. A watched chat gets no `changed` notice for text alone.
  - `have` (in `chat.read` and `bots.list`): hashes of the lines or entries the page holds; one that is unchanged comes
    back as `{h, same:true}`, a new or changed one in full with its `h`, and one that is gone does not come. It is
    stateless (an agent restart changes nothing); a hash the page cannot resolve makes it read in full.
  - The page asks a chat it never had for its newest 15 lines first, then for all of them.
- **Stop and words (features 2).** The agent says `features: 2`: it takes `turn.stop` and `chat.answer` with words.
  The page shows the stop button and "Other…" only then (remembered from the last live connection); an old page is
  unaffected, and a new page with an old agent offers neither.
- **A bad line.** A second connection is opened beside the first when a probe (on coming back to the front) is not
  answered within 300 ms (at once, without that wait, when the page was hidden 5 s or more, the network came back or the
  page came out of the browser's keep; not within 1 s of the last one opened so), or a call waits 8 s with nothing heard (doubling to 32 s while second connections keep winning).
  The first to say something is kept: any frame on the old one drops the new one; the new one's `ready` first replaces
  the old one (actions that were out become unconfirmed, reads are asked again). 45 s of silence still closes. A
  connection state other than live is shown only after 400 ms. While a long `chat.send` goes up (a frame over 16 KiB of
  characters) nothing is heard: the silence (and the call's 30 s) counts from when it should have arrived at 8 KB/s.
- **Change notices and how fresh the page is.** The agent follows `srv:`, which carries every bot's new view
  (`bot.updated`, `bot.removed`) and the server's own news, and at most 8 bot streams for all devices together (newest
  first; following every bot's chat would grow without bound): a bot whose chat a device read, or that an action went
  to once the gateway's checks passed (a resend of a key still pending follows it again; a refused or settled key
  follows nothing). Their changes reach devices as `changed` notices, gathered for 0.5 s; the page reads the bot list
  (waiting questions, progress) and, if open, that chat (at most once a second; after a message is taken, at most every
  250 ms until its reply shows or comes as running text, for 3 s at most, so a short reply does not wait a second). A bot's new view names that bot (to a device that may see it); other news, or a new session, names none. A bot
  outside those 8 gets no notice for what only its chat says, so while the page is visible two deadlines run apart: each live host's
  bot list is read again 30 s after its last successful list read (a notice's read counts; 10 s while the list is on
  screen: no chat open, or a wide window), and the open chat 30 s
  after its own last successful read, whatever the list does (another bot's notices, however frequent, and a list that
  keeps failing never put the open chat off). A failed read is tried again after 5, 10, 20 s, then every 30 s (no busy
  loop); a deadline never asks again a read still out, and a late answer for a chat left or a host removed sets
  nothing. So a followed bot shows up in about 0.5–1.5 s, any other bot's waiting questions and progress and the open
  chat in at most about 30 s (the list on screen: 10 s) while the page is in front (longer only while reads fail); hidden, nothing is read on a
  timer, and coming back to the front reads each live host and the open chat at once (once, however many events
  fire). Timers stop on hiding, on leaving the chat or switching host, and for a host removed or not live; a reconnect
  catches up by its own notice.
- **Pushed changes.** An agent that says `push: true` in `ready` sends a following page what changes, so the page does
  not ask again. Only to such an agent does the page send any of this; an older page never does and gets the notices and
  reads above.
  - A following is one bot list and one chat per connection. It starts with a read that carries `follow: f` (a number the
    page makes; `peek` never follows) or, with nothing to read, with `{t:"follow", part, f, …}` naming the hashes the page
    holds (`bots` and `waiting`, or a chat's `lines`): after a reconnect, on coming back to the front, on opening a chat
    it already holds. The second is how a page that was away is sent only what it missed; the agent keeps nothing for a
    connection that ended, so an agent restart is the same case. `{t:"unfollow", part}` ends one (chat left, page hidden).
  - `{t:"push", part, f, n, head, bots?, waiting? | lines?}`: `head` is the read's result without its lists, which come
    as runs `[start, length]` of the sequence the page holds and whole items for the rest (`delta.ts`). `n` counts the
    following's pushes; the page answers each with `got`. A missing `n`, a run that does not fit or `resync: true` makes
    the page read in full (after two in a row it only reads until the next connection).
  - A followed read's answer is the following's first: the agent computes again only for news that came while it was
    read, so starting to follow costs no second list and no further chat reads.
  - Every push is the gateway's own `bots.list` or `chat.read` for that device: the device record read fresh, its scope,
    the same fitting and approval rules, and the device checked again right before it goes. A read that fails (the bot
    left the scope, botlingd away) is `resync`, and the page's read says why. Revocation drops the following and every
    frame waiting.
  - When: as botlingd's news arrives (not after the 0.5 s gathering), a burst taken together for 20 ms, at least 150 ms
    apart for a chat and 500 ms for the list; also a look every 10 s (list) or 30 s (chat) for what changes with no news.
    Nothing is sent when nothing differs. Running text stays in `live` frames. At most two pushes wait for `got`, and none
    is made while a frame still waits for the device: a slow phone gets the newest state when it drains, not a queue.
  - The page's own safety check is `{t:"check", part, f, n}` once a minute, answered `{…, same: true}`, with what
    differs, or with `resync`. It replaces the 10 s and 30 s reads for what is followed; `changed` notices are still sent
    and lead to no read of it.
- **Kept reads (agent ↔ botlingd).** What the agent has read it does not read again until botlingd says it changed:
  the bot list (a `bot.updated` puts that bot's new view in its place; a removal, an unknown bot, a view this build
  cannot read or new component templates drop it), the waiting list and the settings (dropped on their own events), and
  a followed bot's chat (dropped by anything on its stream, running text included). Everything is dropped on a new
  session, and no kept answer is used past 60 s (what botlingd changes without saying). Kept answers serve what only
  shows or notifies: `bots.list`, `chat.read`, the bot a `chat.older`, search, work log, chart or widget read is asked
  for, notices and running text, keep-awake. Read at that moment: the bot list, and the chat when one is acted on, for
  an action, a settings change, an upload, a file read, a widget refresh or a mark; a pin or Idle change also reads
  the settings, since it writes the whole list back. The device record (paired, scope) is read from disk for every call
  as before and is never kept; a bot's folder, which scope goes by, never changes. A kept list is normally behind by
  as long as botlingd takes to write the change (about 0.2 s), and at worst by the 60 s above (a stream that says
  nothing while the session stands). A notice whose visibility check fails tells the device to read again, naming no
  bot. To a botlingd whose welcome says `views.heldLines`, a followed chat read again sends `have`
  (the keys of the lines held, at most the newest 5000) and gets `lineKeys` for the page with only the other lines; an older botlingd is asked
  the old way, and an older agent gets the old answer.
- **Reading ahead.** With the list read and no other read out, the page reads the chats waiting for the user and then
  the unread ones, at most 5, one at a time, with `chat.read` `peek`: it takes none of the 8 followed places and marks
  nothing read, and a chat is read ahead again only when the list says something new of it, and at most once a minute
  (a running bot's chat changes at every list read; a tap reads it afresh anyway). The capability is on the
  `bots.list` result (`peek: true`), not in `ready`: an older agent never says it and is never sent the argument.
- **The chat gone back to.** The page's address names the chat shown (`#chat=<hostId>/<botId>`, so two windows each
  keep their own). Opened with no chat in the address, the chat on screen less than 30 minutes ago comes back, with
  Back leading to the list: a window reloaded goes by what it itself showed (`sessionStorage`), a new one (a phone's
  app swiped away and opened again) by the chat last on screen in any window. Revoking or removing a computer forgets
  that. A computer not paired, a bot not listed for the device, or `not_found`: the list. A pairing link always comes
  first.
- **A second computer** (a window ≥ 900 px with a mouse): Enter sends, Shift+Enter breaks the line, and Enter while
  words are being composed (Zhuyin and other IMEs, `isComposing` or key code 229) never sends; the composer is focused
  as a chat opens unless a field, a card or selected text has the user's attention; Cmd/Ctrl+K searches, Alt+Up/Down
  steps to the bot above or below (not from a field with words in it, where it moves by paragraph, nor under a file
  preview), Cmd/Ctrl+, opens settings; a dropped picture goes the upload path, any other drop
  is refused with a short note and never leaves the page.
- **A phone.** A chat slides in from the list (200 ms; not with reduced motion). Drawing the chat down a little puts
  the keyboard away; scrolling the other way leaves the keyboard and composer where they are.
  While botlingd is away the agent stays up: a change notice it cannot scope to a device is dropped (logged), and the
  link attaching again sends every device `changed` with no bots, so the page reads again what it missed.

### Threat model and limits of v1

- **The whole of a chat in scope can be read.** Whoever holds an unlocked paired phone, or controls the relay, can
  read every line, chart and linked file of the chats that device could already read the end of, back to their start
  (`chat.older`). No other chat, and nothing more in an older line than in a new one.
- **Steps can be read.** Step lines name files and commands the bot ran (not what they printed), for replies and
  workers of the chats in that device's scope, and a worker's task and report. They are not logged or kept on the phone.
- **Linked files can be read.** Whoever holds an unlocked paired phone, or controls the relay (or its TLS proxy), can
  read the files bots linked in the chats in that device's scope (see "Files a bot linked"). The relay sees their bytes
  in clear, and with a copied token can ask for them itself.
- **A device can change what a bot costs.** Whoever holds an unlocked paired phone, or controls the relay, can pick a
  costlier model or effort for a bot in that device's scope, or its workers, and move it in the Mac's bot list (pin,
  Idle). Nothing else of a bot or of the app's settings can be changed, and `agent revoke` ends it.
- **Pinned widgets can be read and re-run.** Whoever holds an unlocked paired phone, or controls the relay, can read
  the templates and data of the widgets pinned on bots in that device's scope, and can make the computer run again a
  pin's command that was already allowed there (at most once in 30 s per pin), never another command.
- **Component commands can be allowed.** The same person can allow the command a component of a bot in the device's scope
  waits for (the command the computer holds, never one of their own).
- **Component cards can be read and pinned.** Whoever holds an unlocked paired phone, or controls the relay, can read
  the templates and data of the cards shown in the chats in that device's scope, and can pin or unpin components on
  those bots. A new pin of a command already allowed on the computer runs as any pin of it does; one not yet allowed
  waits until it is allowed, on the computer or by `allow.run`.
- **The relay sees everything in clear.** TLS (`wss://`) ends at the relay (or at its TLS proxy), and there is no
  end-to-end layer in v1, so whoever runs the relay or the proxy, or can read its memory, sees: the room key a host
  opens its room with (which is the room's credential), every device's **raw access token** at `join` (the relay
  keeps only its hash, but receives it in clear), the pairing flow (`paired` carries the new token in clear inside
  `d`), and all content: chats, messages, choices, bot names. A copied token works until it is revoked or expires.
  This is acceptable only because the relay is the user's own; it must not be a shared or third-party relay, and its
  logs must not record frames. E2E is a candidate for a later version.
- **Chat content is kept on the phone** (see "Opening without a network"). The page writes each paired host's bot list
  and waiting questions, and the last lines of recently viewed chats, **in clear** in this browser's IndexedDB; there is
  no encryption layer of its own, so whoever can unlock the phone and open the page reads them, **with no network and
  without the host**. Removing the pairing on the phone deletes them at once. A revocation or expiry deletes them only
  when the phone next reaches a relay that has the host's allow list (or the host itself says so): a lost phone kept
  offline, or one never opened again, keeps them until the browser drops the site's data. `agent revoke` stops new
  content; it cannot reach into an offline phone. The pairing token in `localStorage` is beside them, as before.
- **Behind a TLS proxy.** The relay listens on loopback by default; to expose it, put a TLS proxy in front and list
  the proxy's address with `--trust-proxy <ip>[,<ip>]` (`RELAY_TRUST_PROXY`; literal IP addresses only, anything else
  is refused at start). Only a connection from a listed proxy has its `X-Forwarded-For` read, and then only the
  right-most entry that is not a listed proxy (entries to its left are whatever the client wrote); every other
  connection is limited by its own address. Without `--trust-proxy` the header is never read, so behind a proxy all
  clients would share one address's limits. The proxy must: be the only way to reach the relay port (firewall the
  port, or keep the relay on loopback with the proxy on the same machine); append (not pass through) the client address
  in `X-Forwarded-For`; keep WebSocket connections open for at least the relay's idle time (70 s); not buffer or log
  frame bodies.
- **Connection limits.** Per client address: connects per minute (60) and refused joins per minute (10; a join
  refused because the host is offline does not count, so a device waiting for its host does not lock itself out).
  Per connection: 20 messages/s, burst 60; frames up to 2 MiB; text frames only (a binary frame closes with 1003,
  oversize 1009, bad UTF-8 1007). A connection silent for 70 s (no frame, no pong to the pings sent after 25 s;
  `--idle-seconds`, `--ping-seconds`, idle at least twice ping) is dropped, so a half-open socket does not hold a room or a device slot; one that does not read while more than 8 MiB
  wait for it is dropped (backpressure).
- **Compression.** The relay takes `permessage-deflate` (RFC 7692) from any client that offers it, always with no context
  takeover in both directions, and compresses messages of 1 KiB or more. A compressed message inflates to at most the
  frame limit (2 MiB; over it 1009, bad data 1007). Each message is compressed on its own, so one never changes the size
  of another, and the relay's token-bearing `paired` frame is under 1 KiB. A secret and attacker-chosen words inside one
  chat frame could in theory be told apart by its length, by someone who watches the network and can vary those words
  many times; accepted for a personal relay. A client without the extension is served as before.
- Rooms not listed in the relay's config are refused (`room_not_listed`, 4403), so a relay cannot be used by
  strangers' hosts. With no rooms configured the relay serves nobody.
- The page runs under `default-src 'none'; script-src 'self'; …; frame-src 'self'; frame-ancestors 'none'`; it has no
  third-party code. A bot's chart runs only in `card.html`, served under its own policy (`sandbox allow-scripts`, an
  opaque origin even opened on its own, so no storage or token of the page's origin; nothing fetched; inline styles and
  scripts; framed only by the page), see "The page's charts".
- State files (`host.json`, `devices.json`, `journal.json`) are 0600 in a 0700 folder, written by tmp + rename.

## Pictures from the phone (features 3)

The composer's `+` (the photo library or the camera, through a file input) and paste add up to 4 pictures to a message;
the text may then be empty. Only pictures: no other files, no new right to approve.

### Protocol

| frame | fields | answer |
|---|---|---|
| `upload.begin` | `botId`, `uploadId` (`^[A-Za-z0-9_-]{8,64}$`, made by the page), `size` (1 to 2 MiB), `sha256` (hex), `mime` (`image/jpeg`, `image/png`) | `{received, done}`: how much the host already has |
| `upload.chunk` | `uploadId`, `offset`, `data` (base64, at most 96 KiB of picture) | `{received, done}` |
| `chat.send` | adds `uploads?: [{uploadId, name}]` (1 to 4); `text` may be empty with them | as before |

- A chunk sent again changes nothing; one past what is there is not written and the answer says where to go on. The
  last one checks size, sha256 and the first bytes of the type, then renames `.part-<owner>` to
  `<botlingd data>/remote-uploads/<file id>` (folder 0700, file 0600). A wrong whole is deleted.
- `owner` is a hash of the device and its `uploadId`, so a device reaches only its own. The file id is the content's
  hash and the owner; `chat.send` gives botlingd that id, so the action print covers the bytes.
- What is coming is kept in `<agent state>/uploads/`, so a partial upload goes on after an agent restart. botlingd's
  daily sweep removes pictures 24 h after their last change; they are not removed when sent.
- Errors: `upload_missing` (not on the host any more; the page uploads again and sends under the same key, at most 3
  times), `uploads_unsupported`, `quota`, `bad_request` (not the picture that was announced).
- Limits: 2 MiB a picture; 20 MiB and 40 pictures not yet sent per device; nothing new with less than 500 MiB free.
- Checks: the device (revocation, expiry) and its scope at `upload.begin`, at every chunk and at the send. The bot list
  a chunk's scope is checked against is reused for up to 10 s; the device record is read every time.
- A chat line carries `attachments?: [{name, kind}]` (no paths, no right to read a file). A turn that fails to start
  with pictures (one was lost) puts an error line in the chat.

### When the phone offers pictures

botlingd says `views: {"uploads": 1}` in its `welcome`. The agent says `features: 3` only while the botlingd attached
says so (while none is attached, what the last one said), and sends `ready` again when that changes. The page shows `+`
only with features 3 from a live connection. An agent newer than the app therefore offers nothing, and a message with
pictures already in its outbox is set aside as failed rather than sent to an old botlingd, which would refuse it as a
malformed frame for ever. An older page ignores the number; an older agent never gets these frames.

### On the phone

- Before upload a picture is redrawn: longest side 2000 px, JPEG quality 0.85 aiming at 1.5 MiB at most, PNG kept only
  where there is transparency, upright, with no EXIF or GPS. What the browser cannot decode (HEIC outside Safari) is
  refused in words.
- One piece is out at a time and aims at about 2.4 s of sending (4 to 96 KiB; the line's latency, read from the shortest
  answer, is not counted), at most 10 a second, so pings, running text and other calls are never behind more than one
  piece and the relay's 20 messages a second are kept.
- A message whose pictures cannot go (an upload refused, or the computer takes none) keeps its bubble with the reason
  and does not hold up the messages written after it. While the computer takes none, sending takes the words only.
- A message waits in the chat's ordered queue until its pictures are up, then goes once under its key. After a drop or a
  reload the upload goes on from what the host has.
- Pictures not yet sent are kept in their own IndexedDB database (`botling-remote-pictures`), deleted when sent, removed
  or when the pairing is removed; a revoked or expired device keeps them as it keeps unsent text. Where storage fails
  they stay in memory, and `app.unsaved` then holds back the page's automatic reload (also while one is being prepared).
- Known limit: a second tab may keep showing, in its tray, a picture the first tab has sent, until it reloads.

### Measured

`node web-remote/measure/pictures.mjs [shots,times,live|live-upload] [folder]` (real botlingd with a fake engine, agent,
relay, headless Chrome at 390×844; a 1099 KiB photo shrunk to 293 KiB in about 150 ms). "Bad" is 400±100 ms and
12.5 KB/s. Two runs each, 2026-12-22.

| case | on the host after choosing | sent | copies |
|---|---|---|---|
| good network | 0.6 s | 393 KiB | 1 |
| bad network | 45–46 s | 396 KiB | 1 |
| bad, with a 20 s drop at 45% | 70–74 s (resumed) | 428 KiB | 1 |

A reply's running text on the bad network arrived median/p95 542–557/688–690 ms without an upload and 555–565/704–710 ms
during one; no connection was opened again because of an upload.

## A long paste

A paste over the computer's limits (1000 characters or 15 lines) waits beside the draft as one chip, and a chip in a
sent message opens it in a window over the chat (`web-remote/src/paste-view.ts`). It travels in the computer's
`<pasted-text>` tag (`botling.chat-extras/src/paste-text.ts`), so either side shows the other's as a chip. Words and
paste over the send limit are said so and stay; neither is cut. Page files only: no new op or right.

## Long messages

- **The limit** (`src/remote/limits.ts`): `chat.send` takes 50,000 characters (UTF-16 units, as a text box counts) whose
  JSON form is at most 240 KiB. The bytes are those of the frame that takes it from the agent to botlingd (256 KiB).
  Chinese is 3 bytes a character, so any ordinary text of 50,000 fits; only one full of control characters (6 bytes
  each, terminal color codes for one) does not, and the page says so before sending and keeps it. One message is one
  frame: there is no chunked upload. `chat.answer` words stay at 8,000.
- **Which computer:** an agent says `longSend: true` in `ready` (a flag of its own: `features` 3 is said only while
  botlingd takes pictures). Without it the page keeps to 8,000. The page remembers it per computer, for writing while
  away; a waiting long message is held (with the reason, and a way to take it back) from a computer that no longer says
  it, never sent to be refused.
- **In history** a line is still cut at 16,000 characters (`MAX_LINE_CHARS`), for one's own as for a bot's: the words,
  the paste's chip and "cut here", and the chip's window says so too. The computer has it whole, and so does the bot.
  A line that long would take most of a 192 KiB frame on every read of the chat.

## Files a bot linked (`file.read`)

A link or picture in a bot's reply to a file on the host (`file://` or an absolute path) can be previewed and
downloaded on the phone: PDF (`pdf`), video (`mp4`, `m4v`, `mov`, `webm`), picture (`png`, `jpg`, `gif`, `webp`), and
`svg`/`heic` as a download only (never shown). Every other link stays its name. The host says `files: true` in `ready`;
with an older agent the links stay names.

**What may be read** (`desktop/src/remote/files.ts`): the device names `{botId, messageId, link}`, `link` being the hash
of the link as written (`file-links.ts`, which both sides use); the path comes from that line's text on the host.
All of these hold, or nothing is given:

- the bot is in the device's scope, the device is not revoked (read again on every piece), the line is one of the last
  80 `chat.read` would show and is the **bot's own** (not the user's, not a relay note or notice: a device can write a
  user line itself, and a relayed line is another bot's or a worker's text), and the link is outside fenced and backtick code;
- the real path (every symlink followed, `/System/Volumes/Data` folded) is a regular file, and neither it nor the path
  as written is on the desktop's protected list (`server/content/files.ts`: keys, keychains, `.ssh`, browser profiles,
  botlingd's data folder except `imported/`);
- the real file's extension is one above **and** its first bytes are that type's;
- it is at most 100 MB.

The answer is `{name, kind, type, size, version, offset, data}`; `length: 0` asks only what the file is. `version`
(device, inode, size and time, hashed) is sent with every later piece: a file changed meanwhile answers `changed` and
nothing is mixed. One read per device at a time (`busy`). The relay's protocol is unchanged.

**On the phone** (`web-remote/src/files.ts`): a chip (type, the link's words, size once known); a picture is read by
itself when it comes near (up to 6 MB), into a place 240 px high that it keeps, so no words move when it arrives; one
that cannot be shown says why under its caption (also with an older agent); a PDF or video only on a tap. One piece is asked at a time, of one file, at
least 90 ms apart and sized to take about a second (8–128 KiB), so chat traffic waits for at most one piece; a lost
connection goes on from the last piece. The full screen preview closes by its button, Escape, the system's back (its own
history entry) or a Home Screen app's edge swipe, which leaves the chat open. Download is the system's share sheet on a
touch device (Save to Files, Photos), else a download link. Bytes are held in memory only while shown (the preview's
until it closes, an inline picture's until the chat is left), never written to the offline store. Offline, a chip says it
needs a connection.

- **PDF**: pdf.js (`pdfjs-dist` 5.4.624, Apache-2.0, its build for older browsers) as `pdfview.js` + `pdf.worker.js`,
  loaded only when a PDF is opened; pages are drawn as they come near and dropped as they leave. No scripting, forms or
  WebAssembly (the CSP has no `unsafe-eval`), links only http(s) in a new tab. 5.4.624 is outside the range of
  GHSA-hq66-cqwq-w95j (5.6.83 to 6.2.108); 6.x builds need Safari 18. The relay also serves pdf.js's character maps
  (`cmaps/`, 169 files, 1.2 MB) and standard fonts (`standard_fonts/`, 0.8 MB); a PDF fetches only what it does not
  embed (a Chinese one two maps, about 0.1 MB). `useSystemFonts: false`: the page's policy takes no font address. Not
  served: the WASM decoders (JBIG2 and JPEG 2000 pictures in a PDF, common in scans, do not show).
- **Video** plays once the whole file has arrived (from a `blob:` address). Playing while it arrives would need
  fragmented MP4 through Media Source (ManagedMediaSource on iOS) or a service worker answering range requests; neither
  is built.

**Measured** (`node web-remote/measure/files.mjs [shots,times] [folder]`, headless Chrome at 390×844, local relay,
2026-12-23; "slow" is 80±20 ms and 500 KB/s):

| file | fast | slow | a message to its reply during it (idle) |
|---|---|---|---|
| 0.9 MB PDF | 2.1 s | 5.2 s | slow: 598 ms (425) |
| 5.8 MB PDF | 4.4 s | 25 s | slow: 1092 ms (515) |
| 30 MB video | 22 s | 123 s | slow: 619 ms (477) |

On a fast network the pace (90 ms × 128 KiB, about 1.4 MB/s) is the limit; it leaves the host's 15 messages a second to
the chat.

## Older lines, copy and quote

- **Protocol.** `chat.read` adds `from`: the first line of its run without a gap to the chat's end (open approvals
  pulled from further back stand before it). The page pages back from there with `chat.older`. An old page ignores
  `from` and `history`; an old agent says neither, and the page keeps "older lines are on the computer".
- **Loading** (`web-remote/src/history.ts`). Within 800 px of the first drawn line the next 40 are asked; they are put
  in only when the chat is at rest (no finger on it, 150 ms after the last scroll), with the first line in view held
  where it is (the browser's scroll anchoring is not relied on: Safari has none). A spinner while loading, nothing at
  the start, a retry row on failure, a line of words when offline; a failure never moves what is shown.
- **Bounds.** At most 300 lines are in the page; up to 20,000 older lines of the one open chat are held in memory
  (past that: on the computer), cut to 200 when the chat is read at its end again. Older lines are not stored for
  offline use (the limits under "Opening without a network" are unchanged). Lines that arrived while the page was away
  are read back (≤ 10 pages) to join what is held, or what is held is let go.
- **Copy and quote** (`web-remote/src/actions.ts`). A tap on a message shows icon buttons under it (copy; quote on a
  reply); a code block has its own copy button; selecting words of one reply shows a quote button in the composer. A
  quote is written into the composer as the computer's chat does (`> ` lines), at most 2,000 characters.
- **Measured** (`node web-remote/measure/history.mjs [folder]`, made-up chat of 1,200 lines, headless Chrome at
  390×844 with scroll anchoring off, not WebKit or an iPhone): 29 loads to the start, the line in view moved 0.00 px
  after every load and in every frame; at most 300 lines and 2,106 elements in the page.

## Searching the chats

The list's search field finds bots by name as before, and under them the lines that say the words.

- **Asking.** 350 ms after the last keystroke, from 2 characters; an answer to words no longer typed is dropped. Only
  the computer shown is searched.
- **botlingd** (`welcome.views.chatSearch`). No index: the chats are already in memory. The scan gives the event loop
  back every 8 ms, stops once 40 newer lines are found, and stops when the same device searches again or the agent's
  connection closes. Words are taken literally, whatever their case; the first 16,000 characters of a line are searched.
  A phone that disconnects does not by itself stop a scan under way.
- **Jumping.** A row opens the chat and reads older lines (80 at a time) until the line is held; the jump button spins
  meanwhile, and a tap on it (or on it afterwards) goes back to the newest.

## Steps of a reply and of a worker

- A reply with steps has a line above it ("Worked · 5 steps"; the running one shows its newest step) that opens in place
  into the list, and closes again; the work pill's words do the same for the running reply, or open the bot's workers
  when no reply is running. Under the chat, the bot's running workers (one that waits on something is running) each open
  into their steps and report. An ended one, failed and cancelled too, is not listed (one waiting for its job is, below), and with
  none running or waiting there is no workers part; one whose list is open when it ends stays until that list or the part is closed, or the chat left. An
  ended worker's steps and report stay reachable through the list of the reply that started it.
  Read only: no stop or message to a worker.
- **A worker's progress.** A running or waiting worker in that list whose progress is known has a bar under its line,
  its label and figure (`1/146`, else `40%`), shown without opening its steps; one without looks as before. While the
  list is closed (as it starts) its head line carries one such bar: the newest running worker that has progress, else the
  newest waiting one (label, else the worker's name; the label is left out where the line has no room). The figures are
  the desktop pane's (`waits.view`: `app_progress`, else the `app_wait` check or the command's output file), sent in
  `chat.read` as `progress: [{id, percent, current?, total?, label?}]`: a worker's id, its `app_progress` or `app_wait`
  label and numbers, never a command, path or output (`remote/progress.ts`). Read only for a chat read (not `peek`) of a
  bot in scope with a worker running or waiting, at most once in 5 s a bot. A chat waits at most 1 s for it: a later
  answer leaves the chat with the last numbers under 60 s old, or none, and serves the next read. A failed read sends
  none, and nothing is asked again for 1 minute (an older botlingd ends the session at `waits.view`). No poll of its
  own: it moves with the chat's reads and pushes (a quiet chat: about 30 s); new numbers are written into the drawn bars.
  An older agent sends none; an older page ignores it.
- **A worker waiting for its job** (`app_wait`: its run ended and a check will resume it) is listed with the running
  ones, with a clock instead of the spinner and its wait's label. `bots.list` marks it `held: <label>` and leaves
  `status` as the run ended (the desktop's rule: not running, with a wait), so an older page lists it nowhere. It is in
  no running count (the pill, the bot's row); the list's head says `2 running · 1 waiting` or `1 worker waiting`. A long
  list drops finished workers before it, and it is kept past the 30.
- One drawing for both (`web-remote/src/worklog.ts`): a box of at most 40% of the screen that scrolls by itself and
  follows new steps while at its foot, so steps coming in move neither the composer nor the chat once it is full. Nothing
  is read before a list is opened; an open list of running work is read again every 3 s while the page is visible.
- `node web-remote/measure/worklog.mjs [folder]` (made-up data, headless Chrome at 390×844, not WebKit): with a full
  list open and four steps arriving, the composer and the message above moved 0.00 px.

## Delivery and resend rules

- Every action carries a random per-action key made by the tab. The host journals `deviceId:key`; a repeat (same
  tab retry or a second tab with the same pending action) returns the stored result, and concurrent duplicates share
  one in-flight promise. Same text sent twice with two keys gives two messages.
- Decisions (`choose`/`answer`) are locked per line: the second different decision gets `already_answered`.
- **A stop** is kept until the host has it, also when tapped offline. It names its turn, so the page may send it again
  under its key (after a `receipt` of `unknown`) without ever stopping a later reply. "Already finished" is said as a
  plain note, not an error. After 24 h it is dropped.
- **A message shows at once and is kept until the host has it** (`localStorage`, with the drafts). Messages of one chat
  go one at a time, in the order written, also those written while offline (they wait, and can be taken back into the
  draft until they leave). **A message is sent again by the page, always under its own key:** when its outcome is unknown
  (timeout, dropped line, `busy`) the page asks `receipt` first and sends again only if the host answers `unknown`;
  retries are 1 s, doubling to 16 s, and at once on reconnect. After 24 h it is no longer sent by itself (the journal
  keeps outcomes 7 days / 500 entries): it is shown unconfirmed and the user may send it again or stop tracking it. A
  refusal stops it: the bubble says why and offers to send it as a new message; its words are back in the draft.
- **A decision (`choose`/`answer`) is never sent again by the page.** Offline it is not sent. One unanswered is **unconfirmed**; the page asks
  `receipt` on each reconnect or on the check button: `done` clears it, `pending` and `unknown` keep it unconfirmed,
  `failed` drops it and the line shows its current state.
- On the host, an action is journaled (with its print, a hash of what it does) before it goes into botlingd's durable
  outbox, and its outbox slot is journaled the moment the outbox holds it, before botlingd can answer. A late outcome
  is `pending` by slot and settles from the outbox later. A restarted agent ties its pending entries to the outbox again
  before it reconnects (`RemoteGateway.reconcile`): by slot (also a slot botlingd moved), else by print, taking only an
  item written after the entry began and never one another entry names; an outcome the outbox kept is applied once;
  an entry that never reached the outbox is failed (nothing went out); one whose item is gone, or whose only match is
  older (a clock that went back), stays `pending` (unknown) and no longer holds its line. Nothing is resent and no
  line is unlocked by a timeout. An outbox item whose outcome the journal has is released.
  Known limit: if the wall clock goes back between an entry's journaling and its outbox write and the agent stops in
  between, that entry ends up unknown rather than tied to its item (never wrongly "not sent").
- Two tabs settle an action once under a Web Locks lock; in a browser without Web Locks both tabs may show the outcome,
  but a failed message's words go back once. Two tabs may both retry one message: the key makes the host do it once.
- Replies: `chat.send`'s done result gives `replyId` = botlingd's `applied.result.messageId` (the AI reply line);
  turns are told apart by `running.turnId`, not by `MessageView.queued`.
- Reads after reconnect are a `chat.read`/`bots.list` (catch-up only reads), with `have` when the agent takes it. The
  page keeps the lines of the chats it showed in memory (30 chats) and shows them at once when a chat is opened again or
  while offline, and keeps part of them on the phone (next section).

## Opening without a network

### What is kept (`web-remote/src/offline.ts`)

- IndexedDB `botling-remote`: per paired host its bot list with the waiting questions, and the chats viewed lately:
  **at most 20 chats, the last 40 lines of each, 256 KiB a chat and 2 MiB in all** (UTF-8 bytes; lists count toward the
  total and are never evicted, each being at most one frame). The chat looked at longest ago goes first.
- Writes are gathered for 2 s (and written when the page is hidden), one transaction a batch: never one per streamed
  piece. Not kept: chart documents (a kept chat shows a placeholder until connected), the running reply's state, and
  what a bot or worker is doing. Drafts and unsent messages stay in `localStorage` (`store.ts`), as before.
- On opening, the kept list shows at once, and a kept chat as soon as it is opened, under the thin status row with the
  time of the content; the host's answers replace them (`have` with the kept hashes), and kept content never replaces
  anything the host has said since the page opened. Until then nothing kept can be acted on: no stop button, waiting
  cards and choices disabled, no own-words field. Writing a message still works (it waits for the connection).
- **Deleted:** removing the pairing on the phone; the host saying `revoked`, or the relay refusing the token (the rule
  above: at least three refusals over at least 10 s, each on a connection that was answered; a lost network or an offline
  host never counts, and a relay that has a host's room but not yet its allow list, as right after a redeployment or
  while a host reconnects, answers `desk_offline`, not `denied`); for one bot, the next whole bot list without it (a list marked `cut` deletes nothing). Each record
  carries its pairing's device id and a removal leaves a tombstone checked in the transaction that writes, so a write on
  its way, or another tab, cannot bring it back; opening also drops whatever belongs to no current pairing.
- Storage missing, full, evicted or unreadable: the page works as without it; a record of the wrong shape is deleted.

### The page's own files (`web-remote/sw.js`)

- `pdfview.js` and `pdf.worker.js` are not among them: they are fetched when a PDF is first opened (ETag).
- A service worker keeps `index.html`, `app.js`, `remote.css`, `manifest.webmanifest` and `card.html`, and answers only
  `GET`s for those on the page's origin: never `/ws`, chat data or another origin. A kept response keeps its headers,
  so `card.html` stays under its sandbox policy and the page under its CSP (`worker-src` falls back to `script-src 'self'`).
- One version's files stay together: `sw.js` carries each file's SHA-256 and a version made from them; a new worker
  takes all of them or none (a half-finished deployment is tried again later), in a cache of its own, then takes over and
  drops the old one. The page asks for a new version at each start and return to the front; once a new one has taken
  over it loads again the next time it is hidden, or at its next start.
- The formula files (`katex.js`, `katex.css`, `fonts/`) are listed apart (`LAZY`): each is kept the first time the page
  asks for it, and a new version takes along those already kept. On a phone's very first visit the worker may not yet
  control the page when they are asked for; they are then kept at the next formula.
- A relay put back to a version without `sw.js` (404): the page unregisters the worker and drops its cache.
- The relay serves the page files with `Cache-Control: no-cache`, a weak `ETag` (304 when unchanged) and gzip.
- **First deployment: the relay must be redeployed** (it serves the page). A phone with the old page gets the new one at
  its next load with a network (the old files were `no-store`); a Home Screen app still running from before must be
  closed and opened once. It opens without a network from then on. Safari may drop a site's storage after 7 days
  unused; a Home Screen app is not subject to that.

## Old relay compatibility (`a3b968bbb^:relay/src/relay.ts`)

Kept: the wire v1 frames `desk{v,key}`, `allow{tokens:[{h,exp}]}`, `to`, `kick`, `open`/`from`/`close` for the host;
`join{v,room,token}` and `d` for devices; close codes; the token bucket limiter (`relay/src/limits.ts`, ported).

This comparison is read from the old relay's source only: v1 was never run against an old relay, and no page for an
old relay is made.

Differences (an old relay cannot serve v1 unchanged; a v1 relay is needed):

| | old | v1 |
|---|---|---|
| rooms | any | only `--rooms` / `RELAY_ROOMS` listed (43-char room ids) |
| payload `d` | E2E ciphertext | plaintext JSON inside TLS (user's own relay) |
| per-peer rate | host pacer 45/s, burst 150 | relay 20/s, burst 60; host agent paces at 15/s, burst 40, FIFO, leaving room for control frames |
| frame size | 4 MiB | relay 2 MiB; host answers ≤ 192 KiB measured as the whole serialized UTF-8 frame, chat pages trimmed to fit |
| WebSocket | `ws` package | `relay/src/ws-server.ts` (text only, `permessage-deflate`, masked client frames; 1003 binary, 1009 oversize, 1007 bad UTF-8; pings, idle drop, backpressure drop) |
| client address | socket address | socket address, or `X-Forwarded-For` only from `--trust-proxy` addresses |
| allow after reconnect | sent once | re-sent on every host `ready` |
| static page | separate | the relay serves exactly `index.html`, `app.js`, `remote.css`, `manifest.webmanifest`, `card.html` (the chart frame, its own policy), `sw.js`, `pdfview.js`, `pdf.worker.js`, `cmaps/*.bcmap`, `standard_fonts/*.{pfb,ttf}`; the page's policy adds `media-src blob:` for the video preview |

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

### Start the agent on its own (macOS, launchd)

`desktop/scripts/remote-agent.sh` keeps `agent.cjs run` going as a launchd user agent (`com.botling.remote-agent`,
`~/Library/LaunchAgents/com.botling.remote-agent.plist`, `gui/$UID`, `RunAtLoad` + `KeepAlive`, restarts at most
every 10 s). The app is not involved: it does not start, stop or watch the agent.

```sh
cd desktop && npm run build                       # out/remote/agent.cjs (the app's copy is inside app.asar; node can't read it)
D="$HOME/Library/Application Support/Botling 3/server"   # the packaged app's botlingd folder
node out/remote/agent.cjs init --server-data "$D" --name "Studio Mac" --relay wss://<relay>/ws   # once
scripts/remote-agent.sh install                   # writes the plist and loads it (replaces an installed copy)
scripts/remote-agent.sh status [--lines 50]       # loaded / running (pid, last exit) and the log's tail
scripts/remote-agent.sh uninstall                 # unloads it and removes the plist; log and devices stay
```

`install` takes `--server-data <dir>` (`$BOTLING_SERVER_DATA_DIR`), `--agent <agent.cjs>` (`$BOTLING_REMOTE_AGENT`,
default this checkout's `out/remote/agent.cjs`) and `--node <node>` (`$BOTLING_REMOTE_NODE`, default `node` on PATH;
Node ≥ 22.13 for `node:sqlite`), writes them as absolute paths, and refuses until `init` has written
`<server data>/remote-v1/host.json`. Output goes to `~/Library/Logs/Botling/remote-agent.log` (0600, folder 0700).
After a rebuild, `launchctl kickstart -k gui/$UID/com.botling.remote-agent` restarts the agent on the new file.

The agent is this checkout's build and botlingd is the installed app's, so the two can differ. A `batch` whose only
fault is a contract event body this build does not know (fields or values of another build) is taken anyway
(`tolerateBatch` in `src/remote/daemon-port.ts`; the agent never reads those bodies) and logged once; the envelope,
the batch's order and every protocol entry (command outcomes, skips) are still checked in full, and any other refused
frame ends the session as before (also logged once). Before this, such a batch ended the session and came back from
the same cursor once a second, so every bot list read failed ("botlingd is not connected", 2026-12-16).

### Keep awake

While a bot or one of its workers is working, or a paired device is connected, and for 3 minutes after, the agent runs
`/usr/bin/caffeinate -i -w <agent pid>` (macOS only, one at a time, gone with the agent). It only holds off idle sleep:
the display still turns off, **closing the lid still sleeps the Mac**, and no power setting is changed. A page left open
on a second computer counts as a connected device, also on battery.

### Deploy the relay

The v1 relay replaces the old image at `relay.driseam.com` (the old notes in `docs/mobile-relay.md` are outdated).
`relay/Dockerfile` is a generic container (Node 24 slim, no npm packages, user `node`, port 8787) that copies in build
output, so build first:

```sh
cd desktop && npm run build                                   # out/relay/main.cjs and out/web-remote/
docker build -f ../relay/Dockerfile -t botling-relay out      # context = desktop/out
docker run -e RELAY_ROOMS=<room id>[,<room id>] -e RELAY_TRUST_PROXY=<proxy ip> -p 127.0.0.1:8787:8787 botling-relay
```

It runs `node out/relay/main.cjs` with `RELAY_HOST=0.0.0.0`, `RELAY_STATIC=out/web-remote`; rooms and the proxy come
from `RELAY_ROOMS` / `RELAY_TRUST_PROXY` (the same as `--rooms` / `--trust-proxy`). `GET /healthz` answers `{"ok":true}`.

- **TLS proxy in front.** The container speaks plain HTTP/WebSocket; only the proxy is reachable from outside (publish
  the port to loopback or a private network, never to the internet). The proxy forwards `/` and `/ws` (WebSocket
  upgrade), keeps the `Host` header (the page's WebSocket is accepted only from the relay's own origin, or list it in
  `RELAY_ORIGINS`), appends the client address to `X-Forwarded-For`, and its IP goes in `RELAY_TRUST_PROXY`.
- **WebSocket idle timeout ≥ 70 s** on the proxy (and any load balancer in between); the relay pings after 25 s quiet
  and drops a connection silent for 70 s, so a shorter proxy timeout cuts working connections.
- **Logs must not record frame contents.** Frames carry tokens, the room key and all chat text in clear (see the
  threat model). The relay itself logs only its start line and errors; keep the proxy at access-log level (no request
  or WebSocket body logging, no buffering of frames).
- **Add a room:** on the host, `node out/remote/agent.cjs room --server-data <botlingd data>` prints its room id; add it
  to `RELAY_ROOMS` (comma-separated, no spaces needed) and restart the container. Removing an id and restarting shuts
  that host out.

## The page's chat text and faces

- A chat line's role is the class `role-<role>` (`role-bot`, `role-user`, `role-relay`, `role-notice`, `role-error`): a bare `bot` or
  `notice` is the bot list row's and the page notice's class (the first real iPhone showed every bot line held to the
  list row's 40 px, its text piled over the next lines). The chat pane and its lines never shrink. The composer (with the work
  pill, the jump button and the picture tray) is not in the scroll box: it sits below it, above the keyboard (through the
  visual viewport), so a chat pulled past its end bounces behind it and it stays put (inside, even as a sticky child, iOS
  moved it with the content). A finger moving up or down on it moves nothing, except on a button (a tap that slips stays a tap), with two fingers (a pinch), and in the field while its words are being edited or are taller than it (caret, loupe, selection and scrolling are the browser's). The page keeps room for the home indicator, except with the keyboard up (the visual viewport more than 150 px
  shorter than the page). The page takes the visual viewport's offset only with the
  keyboard up (without one it is the browser's rubber band, and following it moves the page against the finger); a
  viewport change pulls only an open chat, read at its end with no finger on it, to its end, never the bot list.
- Updates are made in place (`web-remote/src/dom.ts`): a line whose text or state changed is changed, not rebuilt (its
  chart frames are left alone), and other rows that look the same are kept. Further back in a chat a button jumps to the
  newest line, with the count of new lines (a dot when only the reply grew).
- Bot faces: `web-remote/src/face.ts` draws the bot's `avatar` shape (circle, square, diamond, …, as
  `desktop/src/renderer/avatars.ts` does) as an SVG built with `createElementNS`, in the colour the desktop settled for
  the bot (sent by the host; a held colour counts only while the bot keeps the shape it was held for), else the shape's
  own; open eyes at work, closed when idle (bot list, chat head); an unknown or empty shape is the circle.
- A bot line has no bubble and no face: its text runs the pane's width from 20 px in on the phone (16 px gutter and 4 px); a user line is a `--user-bubble` bubble on the right. Error lines keep their frame. A relay line (a worker's note,
  work handed over) comes from the host as role `relay` and is drawn as on the desktop (`Web/src/messages.ts`): a
  centred, faint frame, not a bubble; only a `Note from worker "…"` longer than 240 characters or 3 lines is folded to
  its title and first line (160 characters), the whole note behind a show/hide toggle kept across redraws; a `Question
  from worker` and short notes are shown whole.
- Read on the phone: with the page in front, the host live and saying `reads`, the lines read from the host (not a kept
  copy, and no older than the list that brought the count) and no file preview or settings over them, a bot with an
  unread count is marked read (`chat.markRead`) when the chat's newest line either was there when the chat was opened
  (the first read asked since; wherever the chat is scrolled, as the computer marks a chat it shows; a reply still being
  written then no longer counts as that line once it finishes) or is on screen (within 48 px of the end). A line that arrives later while the chat is read further up stays unread until its end is
  reached; the mark clears the whole count, so what waited at the opening stays counted with it if the first read did
  not get there before. The count goes at once and comes back if the
  host refuses (asked again once a newer line shows, the chat is reopened or the page resumes); offline nothing is
  queued. Lines that arrive while the chat is read at its end are marked the same way.
- A chart that grows above the lines in view does not push them where the browser has no scroll anchoring (iOS).
- The bot list and the chat share one scroll box: going back puts the list where it was.
- Scrolling: the chat is pulled to its end only on its first draw, or when its lines changed while it was within 48 px
  of its end and no finger is on it; a redraw that changes nothing never sets the scroll, and reading older lines keeps
  the first line in view where it was (on the iPhone a slow drag up from the end was pulled back by every redraw, and
  any bot's notice redraws the page, so the chat could not be scrolled). A touch's end is heard where it started, even
  if a redraw took that line away; leaving the page clears it. Known limits: the keyboard's viewport change still pulls a
  chat near its end during a touch, and a fling after the finger lifts is not told apart from rest.
- **The phone's screens** (2026-12-22, mock `.bot/artifacts/phone-t3/mock.html`). Dark or light as the phone is set
  (see Colours; a chart gets the same palette as its theme variables). Type and layout follow T3 Code's phone app (the
  header of `web-remote/remote.css`): the system font (Chinese in PingFang TC), 16/23 text (a reply 16/24), 13 px
  second lines; no web font is loaded.
  - Bot rows have two lines, edge to edge with an inset hairline between them: a 20 px face, name and time; then the
    waiting question, else what it is doing (and its running workers' count), else what stopped it, else its last
    sentence, with the marks, the waiting count (else unread) and the workers' unfold button at its right.
  - Chat head: a round back button, face, name over the computer's name, one state dot; a "≡ N" pill when questions
    wait. Above the composer the work pill, centred and only as wide as its words, and the only busy sign: three moving
    dots, the current step, the time so far and, for a reply under way, stop; with only workers running, no stop.
  - A question's card is a rounded card with its options as one grouped list (no numbers), the "Other…" field and a
    full-width send; a tool approval is the same card, amber. The composer is one rounded pill: plus, words, a round send
    (dim while there is nothing to send).
  - A question is answered on its card under the message: the options, then, where the host takes words, an "Other…" row
    for the user's own words (one per question of a group). A pick sends nothing until Send; typing takes the pick's
    place. The words stay until the question is answered; answered elsewhere first, they go back to the composer's draft.
    A card is changed in place, so an update never takes the field's focus or breaks an IME composition; with the keyboard
    up the field and Send are kept above the composer.
  - The "≡ N" pill counts the open chat's current questions (not earlier ones); a tap scrolls to one and marks it, the
    next tap to the next. Nothing opens over the chat by itself.
  - With the keyboard up the composer sits on the keyboard (4 px under it, 8 px otherwise).
  - Back: the system's own (one history entry per open chat, `back.ts`); in a Home Screen app, a swipe from the left
    edge (within 32 px; dropped as soon as the finger moves more down than across).
  - Not connected: what was read stays, under a thin row saying how old it is; a message says it goes once connected.
- **The bot list** (home on a phone, the side on a wide window) is the desktop's left column
  (`renderer/rail-idle.ts`): Main bot and Maintainer; Pinned in the order pinned; the rest, newest activity first; then
  a folded Idle row with the number of bots and the indigo total of what waits on the user in them, holding exactly the
  bots in the Idle group (it wins over pinned; a question, unread lines or running workers move nobody out). A change
  on the computer arrives as a pin change does (the next `bots.list`). Sub bots are not rows: their questions count on
  their parent's, whose unfolding lists them, and a search finds every bot. An older host agent says no `idle`: the
  page then groups as before (Main bot, Maintainer, Pinned, bots with questions or work, the rest under an open Idle;
  sub bots are rows). An older page ignores the two new fields.
- A tap on a row opens the chat at its newest line; only a current question among the newest 3 lines is gone to (a long
  message is shown at its end, with the card). An older one is reached with the pill at the top of the chat. A question
  further back than the lines read is put at the top of the chat from the list's own copy, so it can still be answered.
- A row's count (running workers; else sub bots that need a look) unfolds sub bots, running workers (title, step or
  what it waits on in indigo, engine mark, time). Ended workers are not listed.
- A tool approval counts in the row's waiting number and in the chat head's pill, which steps through its card; the row's second line says what it wants to run, and a tap opens
  its card. Marks on a row: a lock for approvals and questions not answerable here (the chat says which, under its lines,
  with what stopped the bot); a clock for earlier questions.
- Earlier questions (`isEarlier`): the user wrote in that chat after it was asked, or it is more than 7 days old; not
  known → current. The chat head's pill applies the same rule to the chat's older questions, which the list does not
  carry. No badge or "waiting on you" pill counts them. A host's badge counts the current ones answerable here; the host
  button shows the other hosts' total. A row's waiting count adds tool approvals and computer-only items, as the desktop
  does. Waiting counts are indigo (amber with "!" where an approval waits), unread green.
- Choices are picked, then sent once (one pick per question of a group).
- An older host agent (no question, options, pins, colours, engines or steps) still shows each part: the item's text,
  the shape's own colour, no engine mark, no step.
- Chat text, the notes for the computer and a bot's "doing" show `` `code` `` and `**bold**` (code first, one line each), built as
  text nodes and elements, never parsed as HTML; other Markdown (lists, tables, images) stays as written.

## Formulas

- Which parts are formulas is one rule set with the Mac (`builtin-plugins/ccb-latex/src/delimiters.ts`): `$…$`,
  `\(…\)`, `$$…$$`, `\[…\]`, in replies, question texts, steps of work and the user's own words. Code stays code, a
  price or a shell variable stays as it is, a formula not closed yet stays text, and so does one on lines of its own
  with words after its closing mark. A bot list preview shows formulas as their source.
- The page draws each as its source in a span (`web-remote/src/math.ts`) and typesets it in place once `katex.js`,
  `katex.css` and the woff2 fonts have come: asked for only when the first formula appears, from the page's own origin
  (CSP: `font-src 'self'` is the one addition). A formula KaTeX cannot read, or one with no KaTeX, stays as its source;
  so does one over 5,000 characters, one that defines macros (`\def`, `\newcommand`, `\let` …: what they expand to has
  no bound) or one nested too deep to lay out safely (`katex-view.ts`).
- KaTeX writes its sizes through the DOM, which `style-src 'self'` allows. It also writes a `style` attribute on a few
  drawings (`\vec`, `\oiint`, `\pmb`'s MathML): the browser refuses it and reports a violation; `katex-view.ts` sets
  the drawing's width again.
- A display formula, or an inline one with a piece wider than its line, scrolls sideways in its own box. A copied or
  quoted selection holds the TeX.
- Check: `npm run build && node web-remote/measure/math.mjs <folder>` (headless Chrome through a real relay).

## The settings page (this phone only)

The host menu ends with a gear row (設定) that opens a full page over the phone's screen (on a wide window, over the chat
area), with the round back button; the system's back and the edge swipe close one level (`web-remote/src/settings.ts`,
`back.ts`). Nothing on it asks or tells a host anything: no new op, no new right for the device, and it works with no
network and with no computer paired.

- **Computers:** each paired one with its connection state, opening a sub page (state, pairing expiry date, removal in
  red with the same confirmation as the menu's); adding one (the same pairing card).
- **Appearance:** theme (System, Light, Dark) and chat text size (Small, Standard, Large: chat words and the chat's own
  fields, never under 16 px in a field so iOS does not zoom). Both apply at once and are kept in `localStorage`
  (`botling-remote.v1.prefs`; an unknown value is the default). `app.js` is loaded in the head, so the theme is set
  (`data-theme` on `<html>`, both `theme-color` tags) before anything is painted; charts get the chosen theme in their
  documents, and their frames are replaced when it changes (setting a frame's `src` again would add a history entry
  that the system's back comes to first).
- **This phone:** the size of the saved chats (below) and clearing them (asked first; pairings, drafts, messages not
  sent and their pictures stay); the page's version (a hash of its files, put into `app.js` by `build.mjs`) and a check
  for a newer one, which reloads into it (later, if that would lose words held in memory). It says "up to date" only
  after the relay itself answered for `sw.js` (a browser's `update()` can resolve with no network); not reached, or a
  worker still not settled after 30 s, is "could not check".

## One bot's settings

The agent says `prefs: true` in `ready` (an older agent says nothing: the chat header stays as it was and nothing is
sent). With it, tapping the bot's name at the top of its chat opens a page over the chat (`web-remote/src/bot-settings.ts`,
a gear replaces the chevron; the round back button, the system's back and the edge swipe close it; the back button of the
chat still goes to the list, where computers are switched):

- **Model:** per engine that is on for the bot, the primary first and marked when there are several: Bot model, thinking
  effort, worker model, and worker effort where the Mac's panel has one. A worker model picked by the computer's worker
  routing is shown, not changed. A change applies from the bot's next reply.
- **List:** Pin and Move to Idle, by the Mac's rules.

The page opens with what it last showed for that bot, every control locked until the answer (held in the page's memory
only; dropped when the computer is removed, the device revoked, or the host says the bot is not this device's). It never
changes a value of its own. One change is out at a time; after each answer, also a refused or unclear one, it reads
again. `changed` is said as "just changed on the computer". While the computer is not live every control is disabled and
nothing is queued. On the host (`src/remote/prefs.ts`) the device and its scope are checked again right before the write,
writes go one at a time, and botlingd's `settings.set`/`bot.configure` go through the agent's outbox with a life of 5 s:
submitted only while connected, then given up; one left by a stopped agent is given up before it connects. Right before
it is sent (also again after a reconnect) the link asks once more that it is the change being written, inside its life and
the device still allowed. One given up after it went out is answered `unconfirmed` (botlingd may still apply it), and
botlingd's own words never go to the device.

**Model lists.** An app whose core keeps no lists starts an engine's program for every `engine.models` (1–3 s each),
so the agent holds the last `ready` list per bot and engine (model names only, in memory). A held list is answered at
once; after 10 minutes it is also read again behind the answer. A failure never replaces a list, a sign-out drops it.
`bot.settings` waits 300 ms at most for a list it does not hold: the engine is then marked `loading` (with `noModels`,
so an older page greys its menu), and the page reads again every 0.7 s until it is there. The device and scope checks
are the same for held lists as for read ones. A Refresh on the Mac reaches the phone when the agent next reads.

There is no compare-and-set in Core, so `was` is checked by the agent, not where the value is written:

- A model or effort changed on the Mac between the agent's read and botlingd applying the write is overwritten (only that
  field; a Codex worker change writes its model, effort and Fast mode together).
- Pin and Idle are written as a whole list. A pin or Idle change the Mac makes in that window, **to any bot**, is lost
  (also the Core taking a bot out of Idle because it got a message). Changes by paired devices do not lose each other:
  the agent writes one at a time.
- The window is normally milliseconds; with a botlingd that is slow to answer it is as long as botlingd takes.

## Visual replies (圖文模式)

The Mac's composer switch (`Web/src/composer-submit.ts`) at the upper left of the phone's composer: a button with the
Mac's chart icon, small switch, colours and on state (the two refinements' icons join it while on), floating like the
jump button so the text field keeps its width; the chat keeps 44 px under its last line for it, the work pill's row.
A tap opens a small menu: the switch, and, only while it is on and usable (as on the Mac), 精美 (`polishedMode`) and
簡報圖 (`slidesMode`), with the Mac's words.

- **Stored per bot** on the computer (`graphicMode`, `polishedMode`, `slidesMode` in the bot's settings). Nothing goes with
  a message: botlingd adds the visual note to a turn from the bot's own setting (`core/bot/delivery.ts`), so a message
  sent from the phone follows it. While a change is out, Send waits: a tap on it is held and the
  message goes by itself, once, when the change is answered (also refused), unless the words or pictures changed or the
  chat was left.
- **State** comes in `bots.list` (`bot.graphic`: `on`, `blocked`, `polished`, `slides`), so it follows changes made on
  the computer by the same change notices and catch-up reads as the rest.
- **Changing** is `bot.graphic` only (`remote/graphic.ts`): the agent builds `bot.configure` with that one boolean.
  Checks: the bot in the device's scope; `was` (else `changed`); read-only refused; turning on refused while blocked;
  refinements refused while the mode is off or blocked; turning off always allowed; the device and scope asked again
  after the reads and as the write goes out; the same 5 s outbox life as the other settings writes, never sent late.
  `bot.configure` from a device takes no more than before. No permission, tool or path is involved.
- **Capability:** `ready` says `graphic: true`. Without it (an older agent) there is no button. Offline, or while what
  shows is a kept list, the button shows the last state and cannot be tapped.
- It needs a new agent and page only: the app's `bot.configure` and bot views already carry the three fields.

## Colours

The page uses T3 Code's phone colours (the user's pick, 2026-12-23; github.com/pingdotgg/t3code, MIT,
`apps/mobile/generated-uniwind-themes.css` at 05541bb): neutral near-black or near-white with a blue accent. Its status
colours are T3's too (`apps/mobile/src/features/threads/thread-list-items.tsx`): indigo for a question waiting on the
user (T3 "Input"), sky for a bot at work, emerald for unread (T3 "Done"), amber for a tool approval waiting (T3 "Approval": its
card's head, the row's second line and count, the pill) and for trouble (offline, unconfirmed). It
knowingly departs from UI-02 ("copy `Web/src/tokens.css`") for this page only; the Mac app keeps its colours.

The variables are the two blocks at the top of `web-remote/remote.css` (dark, and `data-theme="light"`);
`src/render-card.ts` repeats them as the charts' theme variables, and `index.html`'s `theme-color` and the manifest repeat the ground (the manifest holds one colour, the
dark one). A change goes to all of them. Body text is at least 7:1 on its surfaces; muted, faint and status text and the
words on filled buttons and badges at least 4.5:1. Where T3's own value is below that on a surface of this page, the
nearest passing value is used (dark `--faint` #838383 for #818181; light `--faint` #6F6F79 for #71717B), and a picked
option's second line takes `--soft-text`. T3's surfaces and borders are close to the ground (about 1.1:1) and are kept
so: a state never rests on a border alone. Bot faces and engine marks keep their own colours.

## The page's charts

- A bot line names the charts the bot drew for it (`renders`: id, title, the height it asked for). The page puts each
  at its `<render id="…"/>` line (outside a ``` fence), the rest above the text, as the desktop does.
- A chart is read (`render.get`) only when its card comes within 600 px of the chat's visible part (an
  IntersectionObserver on the chat's scroll box), at most 2 at once per computer (the rest wait, the nearest to the
  screen first; a chart answered `busy` is asked again 500 ms later, 20 times in all), once: the page keeps the newest 24, so a redraw or the chat opened
  again reads nothing; a new line leaves the lines in place (and their frames) where they are.
- It is shown in an `<iframe sandbox="allow-scripts" src="/card.html">` (never `allow-same-origin`, never written into the
  page). A `srcdoc` frame would take the page's own policy (`style-src 'self'`, `script-src 'self'`) and drop the chart's
  inline styles and scripts, so the relay serves `card.html` under its own policy (`sandbox allow-scripts;
  default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; …;
  frame-ancestors 'self'`). The frame says it is ready, the page sends that frame's window the chart's document
  (with the page's theme variables right after the chart's base style: dark and light by the phone's setting, or the theme chosen on the settings page), and card.html writes it in, once, only
  from its parent. As on the desktop the chart's own script reports its height (from an opaque origin, from that
  frame only; at most 4096 px); until then the frame is the height the bot asked for (240 px when it asked none).
  A chat at its end stays at its end when a chart grows (iOS has no scroll anchoring), unless a finger is on it.
- Charts stored on the host are 7.5 KiB at the median and 40 KiB at most (448 on the first host, 2026-12-16), well under
  a frame; one over a frame (or no longer on the host) reads "only on the computer"; any other failure offers to try
  again (an icon).
- A relay still serving the old four files (no `card.html`, no `frame-src`) shows no chart: the relay must be redeployed
  with this page.

## Pinned widgets

The head of an open chat has a button at the right when the bot has pinned widgets (botling.board); it shows them in
place of the chat and composer, and back. Version 1 is look and refresh: buttons inside a widget do nothing.

- **Agent** (`desktop/src/remote/widgets.ts`): `chat.read` adds `widgets: {count, tone}` when at least one pin's
  component exists. Everything a device gets is copied field by field from the plugin's `chat.pluginData` and the
  component library. `ready` says `widgets: true`; a page on an older agent shows no button.
- **Refresh:** opening the page sends `widgets.refresh` without an id (the plugin's `pinShown` for the pins set to
  refresh when shown); ↻ sends one id (`pinCommand`, `force`). The plugin's approval request is dropped. A pin that
  waits for its command is not part of the "when shown" refresh (so it does not take its 30 s), and shows Allow instead of
  ↻ (with an older agent: "allow it on the computer", and ↻ as before). A refresh is checked again (still asked for, within 5 s, the device still allowed)
  as it is written to botlingd; one written with no answer keeps the 30 s limit and the page says it may have run.
  `pinsVisible` is never sent. The new data is read again after 2, 5 and 10 s as well
  as on the chat's change notice (a notice over botlingd's size limit does not arrive).
- **Page** (`web-remote/src/widgets.ts`): each widget is drawn in `card.html`'s frame (`sandbox allow-scripts`, its own
  policy, nothing fetched) with the computer's component page and the data escaped into it. From the frame only
  "ready", a height and "live" are taken. A forced theme rewrites the component's `prefers-color-scheme` queries.
  A frame is as tall as its component says, up to 4096 px; past that it scrolls inside (cards in a chat too).
- **Not kept offline:** templates and data are held in memory only. Offline, what is on screen stays, ↻ is disabled
  and nothing is queued. A pin whose component is gone shows one line; a bot with only such pins shows no button.
- Needs the new agent and the page the relay serves; the relay's code and botlingd are unchanged.

## Component cards

A component card a reply shows (`<show>`) is drawn on the phone in its place in the text.

- **Agent** (`desktop/src/remote/chat-cards.ts`): a line names its cards (`cards`: place, name, position in the text, a
  revision of data and state). `card.read` and `card.part` copy out the template, data and sizes of one of them, found in
  that line by the agent. A card shown with no data and no command, and `choices` (the line's buttons), are not listed.
- **Page** (`web-remote/src/chat-card.ts`): the card stands where the computer puts it, drawn as a pinned widget is (the
  same frame and messages; buttons inside do nothing), read only when it comes within 600 px of the visible part, one at
  a time per computer. A card that cannot be drawn keeps its name and says why: the component is gone, too large, only
  for the computer (web preview and report cards), its command not allowed or not run yet. Pictures a card holds are not
  sent; it says so.
- **Pin:** the computer's own pin, through botling.board. A card with a command is pinned from its line. A card that is a
  snapshot (data, no command) has no pin of its own on the computer either: when the computer's pin picker offers the
  component, the button says it pins the **live** version, which updates itself and may differ from the snapshot; it is
  pinned by name, as the picker does. A component without a command gets no pin button, and its ⋯ says why. A component
  already pinned on the bot shows as pinned (a tap opens the widgets; ⋯ unpins) and is not pinned twice. Pins refresh
  when shown.
- **Commands:** none is sent by the phone. A pin whose command is not allowed yet is made; card and widget say the
  command has to be allowed and offer Allow (see "Allowing a component's command from the phone"), which also covers a
  card in the chat that is not pinned. Only that sheet carries a command to the phone.
- **Charts** (`html_render`) cannot be pinned, on the phone or on the computer.
- Needs the new agent and the page the relay serves; botlingd, botling.board and the Mac app are unchanged.

## Tests

| file | covers |
|---|---|
| `desktop/test/unit/remote-offline.test.ts` | kept list and chat shown with no network (marked, nothing actionable), caught up by hash, never over newer content; batched writes; chart placeholder; deletion on removal and revocation, none when merely offline (the real connection too); two tabs; scope loss; bounds; corrupt, broken and missing storage; `sw.js` answers only its files with their headers, replaces a version as a whole; the build's version; reload once hidden. A real browser (IndexedDB, the worker): `web-remote/measure/measure.mjs cold` |
| `desktop/test/unit/remote-settings.test.ts` | the settings page (jsdom): stored choices, defaults and bad values; theme and text size on the document and in chart cards; no chat field under 16 px; no computer paired; computer sub page and removal; clearing keeps pairings, drafts and unsent messages; back one level at a time; clearing against a flush, a load, another tab and storage that refuses; the version and update check |
| `desktop/test/unit/remote-prefs.test.ts` | one bot's settings: the narrow copy, values only from the engine's list, strict shapes, scope, revoked and expired (also between check and write), `changed`, other pins kept, the Mac's rules, repeated taps, a port without these reads; the daemon link gives up an unanswered change and never sends one left by a stopped agent |
| `desktop/test/unit/remote-web-bot-settings.test.ts` | the page (jsdom): an older agent's header unchanged; rows per engine; what a change sends; `changed` and unclear results; one change at a time; offline; back |
| `desktop/test/unit/remote-approval.test.ts` | what a card view holds for each shape of card, none for a cut or unknown one; `ask` on the list; a blocked call's card that never expires (counted, cleared once answered, earlier or closed not counted, never twice, which chats are read and how many); `approval.answer`: each button reaches botlingd as its own pick once, changed text, wrong button, message or bot, answered or expired, other cards, scope, revocation (also between check and dispatch), a pending one given up on restart; `chat.choose`/`chat.answer` still refuse |
| `desktop/test/unit/remote-relay.test.ts` | page files revalidated (ETag, 304) and gzipped with their policies, `sw.js` served; the chart frame's own policy (`sandbox allow-scripts`, no fetches, framed only by the page) and the page's `frame-src 'self'`; forward, revoke, unlisted room refused, revoked token not revived after host reconnect, near-limit vs oversize frame, static files + CSP, config (`--trust-proxy` literal IPs); token only in its own room, hello first and one join, late/duplicate frames to a gone device, half-open dropped and room freed (raw socket), binary → 1003, backpressure (stalled stream), per-client limits behind a listed proxy and header ignored otherwise, `desk_offline` free of failed-join credit |
| `desktop/test/unit/remote-relay-deflate.test.ts` | `permessage-deflate`: offers taken and passed over, what goes out compressed, compressed and fragmented messages taken in, a client without it unchanged, reserved bits, the inflate cap, bad data, large messages over real sockets |
| `desktop/test/unit/remote-keep-awake.test.ts` | caffeinate started, stopped after the grace time, never doubled or left behind, failed starts, off macOS; which connections count as a paired device |
| `desktop/test/unit/remote-gateway.test.ts` | `render.get`: only a chart a shown line of a bot in scope names (out of scope, another bot's, further back, unknown, bad id or extra arguments refused with nothing read), the largest that fits a frame given and one byte more `too_large` (escaped bytes counted), a device revoked while it was read gets nothing; the bot list's newer fields (pins and their order, the Idle group, colour held for the same shape only, Maintainer, last activity, engines, running workers' last steps; waiting questions' question and options read once per question with no follow, approvals and others not answerable here; defaults when a read fails) and the largest such list fitted to one frame; a bot list too large for one frame (90 bots × 41 workers, 200 waiting items) fitted to it with every bot kept, running workers kept before finished ones; whitelist (incl. `shell.done`, `turn.start`, `component.approve`), approvals/multi-select refused, two tabs same key → one dispatch, two keys race → one wins, same text two keys → two messages, last-moment revoke, scope, receipts across restart, pending by slot, 0600 files, paging and line cut; a relay line sent as `relay`; the bot of an action followed only after every check (not out of scope, not an approval, not revoked at the last moment), again for a pending key sent again, never for a refused or settled key |
| `desktop/test/unit/remote-questions.test.ts` | a card with several questions, the line made by a real Core from the bot's reply: every question on a read, a push, the waiting list and an older page; both picks (and a pick with own words) reach the bot as given; `chat.choose` and words refused on a group; skipped shown as not picked; one named question, an ordinary choice, a multi-select group; a card settled without picks takes no answer |
| `desktop/test/unit/remote-phone.test.ts` | `turn.stop` once per key, `finished` for an ended or other turn (never stops a newer reply), scope, revocation, a missing turn; `running.since`; words as an answer under the line's lock, a group's own words, approvals and malformed answers refused; `last`: plain words ≤ 80, idle bots in scope only, read again only after newer activity, dropped first at the frame limit |
| `desktop/test/unit/remote-hosts.test.ts` | two hosts with the same bot id over a real relay: isolated reads, sends, notices; spent pairing code; revoke on A while B works; A restart keeps the revoke; unconfirmed on drop then receipt, no resend; 4401 without a fight; `busy` over 4 calls and revoke ending calls out; per-device and whole-queue bounds (small bounds, slow pacing, waits on the queue and the relay's allow list, no fixed delays) close only the flooding device; a revocation goes ahead of queued answers and leaves nothing queued for that device; room frames piling up (a stand-in relay opening strangers) never kick a device, kicks are queued once each, and past their bound the agent reconnects; revoke kept across a relay restart on the same port; agent and page give up on a silent relay or no `ready`, page probe on resume; a second connection beside a silent one takes over (a read asked again there), a slow one that still answers is kept |
| `desktop/test/unit/remote-daemon.test.ts` | a real botlingd (fake engine): a chart the bot drew named by its line and given by `render.get` as stored (one `chat.htmlRender` read), an unknown id refused with nothing read, refused after the revocation; bots list, a real message and reply (the chat read first and its subscription notice waited out until quiet; after the send, a read only on a notice naming the bot, never polled, one deadline), a message to a bot nothing followed (a fresh agent, no read before) still brings the reply's notice, a choice taken once, revoke; a real tool approval allowed from a device, one botlingd never got not sent later (also across an agent restart), the computer's answer first winning; the agent's hello is device `remote-v1`; a bot asked from the device to read the window's browser gets "no window is attached" and botlingd sends the agent no `shell.*`/`content.*` frame; forbidden ops, and other ops riding in a read's or action's arguments, are refused with nothing sent; the agent's commands are only the nine reads, four botlingd actions and two bot setting writes; one bot's pin, Idle and effort changed and read back; a stop for another turn refused and the running turn stopped; an action in flight across an agent restart applied once; a watched chat's running reply arrives as `live` frames, `have` returns unchanged lines as hashes and a read without it is unchanged; an item the journal has done but never released is released on restart before any dial, its receipt done, the same key sending nothing again |
| `desktop/test/unit/remote-uploads.test.ts` | upload begin and chunk: resume after a restart, repeats and gaps, size, hash and type checked, quotas, scope and revocation, no support from an old botlingd |
| `desktop/test/unit/remote-web-paste.test.ts` | the page (jsdom): the chip, its window and the ways it closes, kept per chat over a reload, the tag sent and read back, too long, refused, queued, cancelled, storage full |
| `desktop/test/unit/remote-web-long-send.test.ts` | the page (jsdom) over a real relay, host agent and botlingd: 50,000 characters read whole (ASCII, Chinese, quotes and newlines), one more or too many bytes said and kept, an agent without `longSend`, several written offline with a browser short of room; the client waiting for a long frame to go up |
| `desktop/test/unit/remote-web-pictures.test.ts` | the page's `+`, a picture-only message sent once, kept across a reload, failed and retried, uploaded again when lost, hidden without support, `app.unsaved` |
| `desktop/test/unit/server-phone-uploads.test.ts` | botlingd takes `uploads` through its engine wrapper, refuses a bad one, shows the error of a turn whose picture is gone |
| `desktop/test/unit/remote-web-smooth.test.ts` | the page (jsdom): reading ahead (order, 5, one at a time, `peek`, older agent), the chat from the address or last time, desktop keys (IME Enter) and drops, the 300 ms probe and the second connection opened at once after being away |
| `desktop/test/unit/remote-web.test.ts` | the page over a scripted host (jsdom): charts placed at their marker line in the bot's bubble, read only when near (a fake IntersectionObserver) and once, in a frame sandboxed `allow-scripts` alone loading `card.html` (the chart never in the page), sent only to that frame's window from an opaque origin with the dark variables first, its height from it (bounded), the frame sandboxed before it is inserted, a chat at its end kept there when a chart grows (not under a finger, not read further back), `card.html`'s own script (only its parent's first `botling-card` message written, nothing opened on its own), a new line leaving its frame in place, too large → "on the computer", other failures → try again; the bot list (the desktop's left column: pin order, newest first, the folded Idle group and its count, sub bots, search, an Idle change reaching an open page, an older host's grouping; marks, running count and unfolding, finished workers; no tab bar); the host button and its menu; answering in the chat (also a question further back than the lines read, once; own words on the card, handed back when answered elsewhere), what is for the computer under the lines; no face on a chat line, `--user-bubble`, head with state and waiting pill, a chat option picked then sent); a bot's chat line laid out as a bubble with `remote.css` loaded (not the bot list row's 40 px), the composer below the scroll box, not in it (its growth keeps a chat at its end there; a finger on it holds the chat and moves no page), every face an SVG of its shape (never its name as text; unknown → circle), `code` and **bold** as elements (HTML in the text stays text); a relay line centred and faint, a long worker note folded with its toggle kept open across redraws (short notes and questions whole); a redraw with nothing new, or a new line while a finger is on the chat, leaves the scroll where it is, and a chat read further back gets no scroll set at all; a bot list that never loaded says why, a cut list says so under it, a pasted pairing link pairs (a non-link is refused, nothing asked), the paste field behind `+` with a host paired, a failed pairing from the opened link retried from the field; messages written offline wait as bubbles and go out in order, once; an unanswered one is asked by receipt and sent again under its key after 1 s only when unknown, a refusal stops; the watched reply grows in its own line, later reads send `have`, a chat seen before shows at once; unknown decisions stay unconfirmed, no receipt asked for a call still out, one decision per double tap, two tabs (with and without Web Locks); phone UI: the composer and pairing field kept through updates, one composer per chat (a retired one's late events write and send nothing, returned words go to their own chat, a removed host's never come back), no sending while composing (said, IME Enter kept), background reads at most once a second with notices merged and a left chat's read dropped (fake clock), unchanged lines not rebuilt, a line in view kept in place when lines above go (100 px rows: 230 → 130), a missing jump target said and the chat at its end, the visual viewport followed at scale 1 per frame, the composer up to 160 px, Ctrl/Cmd+Enter; without notices (fake clock): a bot never opened is read again 30 s after the host's last list read (a notice's read counts), an open chat no longer followed 30 s after its own last read; with another bot's notices every 5 s for 120 s the open chat still shows its new reply within about 30 s and is read every 30 s, also while the list keeps failing; failing reads back off 5/10/20/30 s; no two reads of a chat or a list out at once; only while visible and live, per host, once at once when back in front, no stray timer after a removal or a reconnect; relay refusals (fake socket, fake clock): the phone's screens (stop by turn, kept offline for that turn only, "already finished" quiet; neither stop nor "Other…" for an older host; a card's pick-then-Send, own words, group, IME Enter and the pill's stepping; the system's back; the bot rows' second line); the page treats itself as revoked only after ≥ 3 denials lasting ≥ 10 s (quick ones from a restarting relay only reconnect; a join in between starts the run over) |

| `desktop/test/unit/remote-widgets.test.ts` | `widgets.*`: scope and revocation (also during an await), a pin not in the list, no command, folder, detail or error leaves the agent, hashes and pieces, size caps, refresh limits, nothing sent while offline |
| `desktop/test/unit/remote-web-widgets.test.ts` | the page (jsdom): the button, an older agent, the frame and its messages, refresh and its notes, offline |
| `desktop/test/unit/remote-widgets-daemon.test.ts` | a real botlingd: a pin read, its command unapproved and then allowed on the computer, run again from a device |
| `desktop/test/unit/remote-cards.test.ts` | `card.*`: only what a card is drawn from leaves, each state, scope and revocation (also during an await), no component or command from the device, the pin it asks of the plugin, one pin per component, a key once, not done / unconfirmed / offline |
| `desktop/test/unit/remote-web-cards.test.ts` | the page (jsdom): a card in its place and in the frame, pin and unpin, waiting, the reasons, offline |
| `desktop/test/unit/remote-cards-daemon.test.ts` | a real botlingd: a reply's `<show>` cards read, pinned to the widgets and unpinned; a device without the bot refused |
| `desktop/test/unit/remote-allow.test.ts` | `allow.*`: the whole command shown and approved once, no command taken, changed / cut / too long / gone refused, scope and revocation (also during an await), unconfirmed and offline |
| `desktop/test/unit/remote-allow-daemon.test.ts` | a real botlingd: a pin and a chat card waiting, allowed from a device, data shown, `approved-commands.json` as the app writes it; other bot, changed, too long and twice refused |
| `desktop/test/unit/remote-web-allow.test.ts` | the page (jsdom): Allow on a widget and a card, the sheet, ids and hash only, once, cancel, offline, older agent |
| `desktop/test/unit/remote-worklog.test.ts` | `work.read`: no input or output, own workers only, scope and revocation (also during the read), paging, one frame, running and older lines |
| `desktop/test/unit/chat-search.test.ts` | `chat.search` in the Core: newest first, the limit, markers, excerpts, the loop given back, superseded |
| `desktop/test/unit/remote-older.test.ts` | `chat.older`: scope, revoked or out of scope during the read, every line once back to the start, divider pages, one frame, read only, `from`, an older line's chart |
| `desktop/test/unit/remote-files.test.ts` | `file.read` on real files: only a link of a shown bot line in scope, path tricks, type by name and bytes, size cap, changed file, revoked midway, one at a time |
| `desktop/test/unit/remote-web-files.test.ts` | the page (jsdom): chips and pictures, older agent, pieces one at a time and resumed, preview closed by back, nothing asked after close, changed file, offline. A real browser: `web-remote/measure/files.mjs resume` |

## Not in v1 / next

E2E encryption between page and host; multi-select answers; push notifications; approving components, plugins or installs from the phone; buttons inside widgets and cards, pinning from the widget list or choosing a pin's size or interval on the phone, pinning charts, widgets or cards kept offline; other files from the phone, or reading host files a bot did not link; the page in the desktop app's
settings; deployment guide. Each needs its own review. Deployment needs a security review first.
