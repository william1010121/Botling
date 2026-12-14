# Protocol audit: what exists only for many machines

Card A1 of the Botling 4.0.0 cleanup. Written 2026-12-01. **Evidence only: nothing was deleted, nothing was decided.**
Base: `botling4/integration` @ `6789b0d99`. All paths are under `desktop/src/` unless they start with `docs/` or `test/`
(then `desktop/test/`). Feeds **DEC-5** (how far to slim the protocol layer).

How the numbers were measured (so a later worker can repeat them):

- **Lines**: `wc -l` over `*.ts` of each directory, tests excluded.
- **Importers**: a small node script (scratchpad, not committed) that resolves every relative `import`/`from` specifier
  in `src/`, `test/`, `builtin-plugins/`, `scripts/` and `Web/src/` to a path and counts importing files outside the
  module's own directory. Counts are *files*, not symbols. `where.mjs` was used for single symbols.
- **Concept counts**: `grep -rIE` over `src` (files / lines) and over `test` + `builtin-plugins` (files).
- **Command classes**: counted from `server/intents/commands.ts` (`COMMAND_ROUTES`) with a regex, then checked by hand
  against the file.

What the audit cannot show: whether a *runtime* path is hit on a given machine (no instrumentation was run); the
"reachable" columns are read from code, not measured.

## 1. Summary (read this first)

- The layer is **10,472 lines in 9 directories** (the plan said ~10,500; it matches). Everything in it is *used today by
  the single-machine path*: every directory has non-test callers in `botlingd*.ts`, `session/`, `main-v3/` or `intents/`
  (table in §3). None is dead as a whole.
- The product code that only made sense for peers / relay / phone **is already gone from these directories**: there is no
  `roster/`, `callin/`, `peer*` or `pairing/` directory left, and no module in this layer imports one. What remains of
  "many machines" is (a) **vocabulary** (comments and type names that mention phones, peers, rosters), (b) **three small
  pieces of dead-weight code** (§4), (c) **tables that nothing writes any more** (not in this layer's files; see
  `docs/decisions/unreferenced-tables.md`, card A3), and (d) **one policy table, `protocol/scopes.ts`, that nothing but tests
  calls** (§4, row P-3).
- Almost every *concept* in the card's list (`logId` generations, `originEpoch`, hash chain, tombstones, `deviceId`,
  `localOnly`, slots/receipts/cancels) **is reachable on one machine** and protects something that already happens on one
  machine: a reconnect, a restore, a crash between handler and receipt, a window whose profile folder was wiped. They are
  also exactly what an SSH-forwarded socket needs more of (connections drop more often over a network).
- The **60 "legacy" commands** (of 119) run their handler *before* the transaction that stores the receipt.
  If that transaction fails, a resend can run an unprotected handler again. The audit rates 7 commands as `high`
  risk and 7 as `medium` (§6). SSH adds another way for a client to lose a reply and resend.

## 2. Single-machine reading guide (one page)

A `chat.send` from the window, in order of the files you read:

1. **`fe-link/link.ts` + `outbox.ts`**: the window (`main-v3/server-client.ts` builds it) writes the command into a durable
   outbox *before* sending: `slot = {origin: deviceId, originEpoch, target: stream, n}` plus `floor` (the lowest slot it
   still cares about) and `inc` (the server incarnation it believes in). Storage: `fe-link/sqlite-storage.ts` (profile folder).
2. **`protocol/frame.ts`**: 4-byte length + JSON frame ≤ 256 KiB; `decodeFrame` checks the message against
   `MESSAGES` (`protocol/messages.ts` plus `rows`; 37 rows in the role table) and against **`protocol/roles.ts`** (who may send what; 14 rows are
   `localOnly`).
3. **`server/session/socket-server.ts` → `session.ts` → `session-core.ts` / `session-commands.ts`**: one `Session` per
   connection on the Unix socket (mode 0600). `hello` carries `deviceId` and the local token. `session.ts:cmdScope` insists
   that the command's `slot.origin` equals the session's own `hello.deviceId` and stamps scope `local`.
4. **`server/intents/commands.ts`** (`COMMAND_ROUTES`) says which of four routes the command takes:
   `intent` (11) → `read` (31, answered as `req`, never a slot) → `app` (17, main process only) → `legacy` (60).
5. **`server/slots/slot-engine.ts`**: exactly-once, FIFO per `(origin, originEpoch, target)`. One writer transaction reads
   `slots.next` and the receipt table and decides: apply / `cmd.retry` (wrong `inc`) / `cmd.skipped` (floor jumped) / stored
   outcome again (same hash) / `slot conflict` (other hash) / hold (≤ 64 per queue, memory only).
6. **`server/intents/handlers.ts`** (intent) or **`legacy.ts`** (legacy) does the work. Intent handlers run **inside** the
   command's transaction: entries, effect rows, `cmd.applied`, receipt commit together. Legacy runs the core handler first,
   then one transaction stores events + receipt.
7. **`server/log/log-store.ts`**: appends entries (`entries` table, hash chain `chain.ts`, snapshot kinds stored as JSON
   patches `diff.ts`) and updates **`read-model.ts`** (`messages`, `cards`) in the same transaction. `hub.ts` pushes
   `batch`/`snap`/`reset` to subscribers.
8. **`server/effects/`**: the effect row is `queued`; after commit `worker.ts` starts the engine turn; `tap.ts` turns engine
   events into log entries; `server/live/` carries `turn.delta` as unpersisted `live` frames and a 5 s checkpoint;
   `recovery.ts` turns a crash-interrupted turn into exactly one `turn.interrupted` at start.
9. Back in the window: `fe-link/cursors.ts` (apply a batch only within `(logId, seq+1)`; gap → re-`sub`; `prevHash`
   mismatch → drop cache), `link-streams.ts`, `own-rows.ts` (`plugin:` rows).

Words you will meet, in plain terms: **logId** = one incarnation of a stream (new one after a restore or an unnoticed
rewind); **originEpoch** = one incarnation of the *window's* outbox counters; **slot** = (origin, epoch, target, n);
**floor** = "slots below this are no longer wanted"; **inc** = the server logId the window thinks is current;
**tombstone** = a deleted row in the server's own table, kept 30 days so a catch-up by `rev` can say "deleted";
**`srv:<serverId>`** = the server's own stream (settings, plugins, bots).

## 3. Per-module table

Lines = non-test lines. "Src importers" = files outside the directory that import it (non-test). Verdict vocabulary:
**keep** (needed on one machine), **keep for remote** (single machine could live without it; an SSH remote or a second
front end needs it), **delete candidate**, **needs a test first** (behavior exists but no test pins it).

| Module | Lines | Src importers (outside dir) | Test files importing | Reachable: one machine / 2nd front end over forwarded socket / remote browser | Verdict |
|---|---:|---|---:|---|---|
| `protocol/` | 1,343 (15 files) | 64 (everything: `fe-link` 8, `main-v3` 8, `server/*` ~40, `core/plugins` 2, `renderer/shell` 1) | 85 | yes / yes / yes | **keep** (the wire contract; `scopes.ts` see row P-3) |
| `fe-link/` | 2,124 (11) | 7 (`main-v3` 5, `renderer/shell` 1, `server/admin-client.ts` 1) | 28 | yes (the window's link) / yes / a browser client would reuse it (`sha256.ts`, `storage.ts` are written "so the phone page can use them") | **keep** |
| `server/slots/` | 864 (8) | 8 (`intents` 4, `session`, `replica`, `plugin-admin`, `botlingd-config`; `report-approval` was removed with the report plugin on 2026-12-15) | 17 | yes (receipt per command) / yes / yes | **keep** |
| `server/log/` | 1,339 (7) | 14 (`botlingd*` 3, `effects` 2, `intents` 3, `session` 2, `restore`, `store`, `content`, `replica`) | 29 | yes / yes / yes | **keep** (the chat truth, see card A2) |
| `server/effects/` | 1,243 (10) | 8 (`botlingd-engine`, `botlingd-start`, `intents` 5, `session`) | 15 | yes (turn outbox, crash recovery) / yes / yes | **keep** |
| `server/live/` | 602 (6) | 14 (`fe-link` 2, `botlingd*` 4, `effects` 3, `session` 3, `exports`, `intents`) | 11 | yes (streamed reply) / yes / yes | **keep**; `receiver.ts` (57) is the pure client-side rule set used by `fe-link/link.ts` and by tests |
| `server/session/` | 1,008 (9) | 6 (`botlingd*` 4, `main.ts`, `service/`) | 8 | yes / yes (one `Session` per connection) / **no**: a browser needs a different transport (HTTP/WebSocket) | **keep**; `live-gate.ts` (170) caps live frames at 10/s per connection: useful on a slow link |
| `server/intents/` | 913 (7) | 7 (`botlingd*` 3, `plugin-admin`, `session` 3) | 16 | yes / yes / yes | **keep**; the 60 legacy rows are the debt (§6) |
| `server/replica/` | 1,036 (4) | 9 (`botlingd*` 4, `content`, `intents`, `slots`, `plugin-admin`, `plugin-capability`; `report-approval` removed 2026-12-15) | 16 | yes (only for `plugin:` and `audit:` rows of the *own* server table) / yes / yes | **keep**, but name is stale (§4, row P-5): no replication left |

### Concept by concept

Counts: `src` files/lines · test+plugin files.

| Concept | Where defined | Count | One machine? | 2nd front end / remote? | Verdict |
|---|---|---|---|---|---|
| `logId` generations (retired ids, `reset`) | `server/log/log-store.ts` (`retireStream`), `hub.ts` (reset rules), `fe-link/cursors.ts` | 32 files / 234 lines · 53 | **yes**: `server/restore.ts` retires every stream; an "unnoticed rewind" (database restored from an old backup) gives new ids (`hub.ts` header) | more likely over a network | **keep** |
| `originEpoch` | `fe-link/storage.ts`, `outbox.ts`; `server/slots/tables.ts` (`slots.next` key) | 23 / 79 · 41 | **yes**: new epoch when the window's own storage is lost; slot counters restart from 1 under it | yes | **keep** |
| "reserved slots" | (no identifier of that name in `slots/`, `log/`, `intents/`, `protocol/`, `fe-link/`: `grep -i reserv` finds nothing there) | 0 | — | — | the card's term does not exist; the nearest concepts are `floor` + `cmd.skipped` (`slot-engine.ts`, `tables.ts` skip rows) and the held-ahead buffer (`HELD_LIMIT` 64) |
| tombstones | `server/replica/tables.ts` (`deleteRow`, purge after 30 days), `protocol/table-rows.ts` | 7 / 21 · 9 | yes: removing a plugin writes one | yes | **keep** (small); the purge is the part worth a test (`meta.rowsPurged`) |
| hash chain | `server/log/chain.ts` (29), `log-store.ts` `rowToEntry` re-hash, `fe-link/cursors.ts` `prevHash` check, `protocol/entries.ts` canonical form | 12 / 36 · 6 | yes: it is also the "this row decodes and hashes right, else `unreadable`" corruption check of the log | yes | **keep**; cheap |
| replica rows and grants | `replica/plugin-rows.ts` (464), `plugin-grant-carry.ts` (212), `slots/grant-check.ts` (111) | 10 / 19 · 10 | yes: they store the installed-plugin record and the user's one approval card | yes | **needs a test first / clarify**: `grant-check.ts:1-8` says (2026-11-16) grants are read **by plugin name, never by code hash**; `plugin-grant-carry.ts:1-4` still describes grants "bound to one code hash (D52)" and carries them across updates. Both are live code (`plugin-rows.ts:415`, `plugin-admin.ts:70`). One of the two descriptions is stale; nobody has to guess: read both files before cutting anything here. |
| `deviceId` / origin | `protocol/messages.ts` (`hello.deviceId`), `session.ts:cmdScope`, `fe-link/link.ts` | 12 / 23 · 25 | yes: `desktop` vs `botlingd-cli` (`session.ts:100-110`) | yes: a second window would need its own id | **keep** (small) |
| `localOnly` roles | `protocol/roles.ts` (13 rows) | 16 / 34 (most hits are the unrelated prompt-arch `localOnly`) · 8 | yes: `content.*`, `shell.*`, `admin`, `sub.error` only on the local socket | an SSH-forwarded socket is still a local socket for the server, so these still work; the paths they return are remote-disk paths (`docs/remote-server-ssh.md`, "Attachments and file preview") | **keep** |
| scopes `read/reply/approve/manage/machine` | `protocol/scopes.ts` (190): `COMMAND_SCOPES`, `REMOTE_READS`, `commandScope` | no `src` caller; test callers only (`skills-settings`, `plugin-row-schema`, `plugin-grant-command`) | **no**: `slots/basis.ts:34` `localOnly` authorize accepts only scope `local` or `admin` | not for an SSH-forwarded socket (it is `local`); only a remote *browser* client (phase 2) would need it | **delete candidate for 4.0.0, keep for phase 2** (see row P-3) |
| `messages-m3.ts` | `protocol/messages-m3.ts` (17) | `WIRE_MESSAGES`/`decodeWireFrame` | yes: it is the registry for the `rows` message | yes | **keep**; only the file name is stale (rename is a pure mechanical card; S7 forbids `m3` in a new name) |
| 119 commands' classes | `server/intents/commands.ts` | 11 intent · 31 read · 17 app · **60 legacy** (30 risk none · 16 low · 7 medium · 7 high) | yes | yes | **keep**; fix the 14 medium/high (§6) |

## 4. Delete candidates and stale vocabulary (each row cut-ready)

Nothing below was deleted. "Cost of keeping" is what a reader pays today.

| Id | What | Files (lines) | Callers today | Tests | Why it is a candidate | Needs first |
|---|---|---|---|---|---|---|
| P-1 | `fe-link/sha256.ts` incremental SHA-256 "for a phone's 500 MB upload" | `fe-link/sha256.ts` (88) | `renderer/shell/row-loader.ts:28` only | check `test/` for `Sha256` before cutting (two files mention the word, `test/unit/orchestration-plugin.test.ts` and `test/packaged/delivery.spec.ts`; not checked whether either is this class) | the header says it exists for the phone; but `row-loader.ts` does use it on the desktop. **Not dead.** Listed so nobody deletes it by its header. | a reader's decision whether `row-loader` may use WebCrypto instead |
| P-2 | `fe-link/connection-state.ts` states `machine stale`, `gone`, `needs pairing` | `protocol/ids.ts:136` (state names), `fe-link/connection-state.ts:1-4` | the state machine runs; the three states never occur (its own header says so) | `connection-state` tests | three enum members and their UI copy are unreachable on one machine | `docs/decisions` DEC-5; a remote server may reuse `gone`/`machine stale` for "host unreachable", so decide before removing |
| P-3 | `protocol/scopes.ts` scope policy (`COMMAND_SCOPES`, `REMOTE_READS`, `MACHINE_SETTINGS`, `commandScope`) | `protocol/scopes.ts` (190) | **none in `src`** (until 2026-12-15: R01's `protocol/roles.ts` `peerRefusal` calls `commandScope` for the `peer` scope, so the table is in use again); `slots/basis.ts:34` accepts only `local`/`admin`; `Scope` enum in `protocol/ids.ts:80` carries the device scopes | 3 test files import it | it is the table for "what may a paired phone or remote window send". The SSH remote does not use it (the client is the local window). It also forces every new command into a scope (a `Record<CommandType, …>` type error), a recurring tax. | decision: does a phase-2 browser client get its own protocol path (then keep, wire `authorize` to it) or is it a later design (then delete now, the git history keeps it)? |
| P-4 | Stale comments naming files that no longer exist | see list below | — | — | misleading to the next reader | nothing; a doc-only commit |
| P-5 | Names that say replication, now only the server's own table | `server/replica/` (directory name), `server/replica/tables.ts` header | 10 importers | 16 test files | the directory holds the own `srv:` table, `plugin:` rows and grant carry; nothing replicates | a rename card (many imports) |

Stale comments (file:line, all verified to point to files that do not exist in this tree):

- `server/replica/tables.ts:5` — `roster/store.ts` `writeAudits`
- `server/effects/worker.ts:8` — `server/callin/guest.ts`
- `server/plugin-cli.ts:2` — `pairing/admin-client.ts` (the file is now `server/admin-client.ts`)
- `server/session/session.ts:101-104` — `remote-session.ts` `cmdScope`
- `server/store/schema.ts:178` — `src/server/replica/peer-log-cache.ts`; `:189` — `src/server/content/peer-content.ts`, `chunk-cache.ts`
- `core/server/watch.ts:1` — `CorePeerInbox (peer-inbox.ts)`; `core/bot/delivery.ts:301` — `peer-inbox briefAwakeMainBot` (outside this layer, same family)
- `protocol/scopes.ts:2,7`, `protocol/ids.ts:3`, `fe-link/connection-state.ts:2`, `server/session/session.ts:103` talk about paired phones; those are descriptions of P-3/P-2, not wrong file references.

## 5. Do not delete: needed by the SSH remote server (Note §6)

The remote is the same `botlingd` behind a forwarded Unix socket (`docs/remote-server-ssh.md`). The window still speaks
this protocol unchanged. So the following **stay**, even where one machine alone would not need them:

1. **`server/slots/` and the outbox** (`fe-link/outbox.ts`, `storage.ts`): a dropped SSH connection is the main reason for
   a re-send; exactly-once per slot is what makes the re-send safe.
2. **`logId` / `originEpoch` / `floor` / `inc` / `cmd.retry` / `cmd.skipped`**: reconnecting to a remote that was restarted or
   restored is the same case as the local one, only more frequent.
3. **`server/log/` hub windowing** (`pageEntries`/`pageBytes`, ack), **`snap`/`history`**: sized for a slow link.
4. **`server/live/` + `session/live-gate.ts`**: 10 frames/s/connection cap; it matters more over a network.
5. **`protocol/roles.ts` `localOnly`** rows: the forwarded socket is still local for the server; `content.file` /
   `shell.*` need design work for a remote disk (see the remote doc), not removal.
6. **`server/session/` token check** (`hello.token`, `session.ts` header): the remote doc relies on SSH for auth, but the
   token file still gates local users on the remote machine; do not remove it in the cleanup.
7. **`fe-link/connection-state.ts`**: "offline / catching up / connecting" are the states a flaky link shows.
8. **`server/effects/recovery.ts`**: crash recovery is how a remote `botlingd` restarted by systemd shows `turn.interrupted`.
9. **`server/replica/` tables** (`srv:` rows, tombstones): carry the plugin list the window follows.

## 6. Legacy replay audit (7 high, 7 medium, 1 read-only)

Why unprotected writes are at risk, with code: `server/intents/legacy.ts:1-22` (header) and `commands.ts:1-8`: the handler runs first,
the receipt is stored afterwards; "A crash after the handler ran and before the receipt committed loses the receipt: the
re-send runs the handler again." In-process duplicates are already collapsed (`legacy.ts` `running` map, key =
queue + n + command hash), and `SlotEngine.begin` marks the slot begun in memory (`slot-engine.ts:277`) so a *cancel* is
too late; that `begun` map is **not persisted**, so after a restart nothing remembers the handler began.

General fix options (a card can pick one per command):

- **G1, persist "begun"**: write `(slot, cmdHash)` into the admission transaction (`legacy.ts` already opens one). On re-send
  after a crash, a begun-without-receipt slot answers an error "outcome unknown, not re-run" (at-most-once). Cost: one
  table or a column on `slots`, a migration (boundary card ⛨, needs the mutation batch).
- **G2, idempotency key**: the handler dedupes on a key the sender already has (slot, or an id in the command). No
  schema change; each command needs its own check.
- **G3, upgrade to intent**: only possible when the handler is synchronous; the `ASYNC` commands below cannot run in the
  writer transaction (`commands.ts:24`).

| Command | Risk | What a second run does (`commands.ts`) | Proposed fix |
|---|---|---|---|
| `plugins.command` | high | the plugin's command runs twice | G1 (at-most-once; a plugin command is an action, not a setting) |
| `plugins.linkCommand` | high | link command twice | G1 |
| `plugins.tabCommand` | high | tab command twice | G1 |
| `plugins.call` | high | plugin method twice | G1 |
| `agent.message` | high | agent gets the message twice | G1; or G2 keyed by slot in the agent's inbox (the receiving side already has message ids to check) |
| `card.redo` | high | refused when already redone, or redo is being started | G2: key = card id + the card's revision at the time; the core already refuses the second one, so this may only need a test |
| `component.command` | high | the component's command runs twice | G1 |
| `plugins.revert` | medium | may revert one more change | G2: carry the expected head commit in the command (`revert only if HEAD is X`) |
| `component.revert` | medium | may revert one more change | G2 as above |
| `plugins.approvalAsk` | none | recomputes ApprovalSheet data without creating a card or writing a grant (`core/plugins/host-events.ts`, `core/bot/cards.ts`) | keep the legacy route without a durable reservation |
| `bot.restart` | medium | head restarts twice; a turn begun in between is cut | G2: carry the head's start counter/incarnation and restart only if unchanged |
| `agent.group` | medium | a second sub bot may be made, or refused | G2 keyed by slot (the sub bot's id comes from the slot) |
| `subbot.discuss` | medium | a second room "Discuss 2" is made | G2: derive the room id from the slot |
| `component.report` | medium | the report is sent twice | G2: report id from slot; or G1 |
| `chat.feedback` | medium | the feedback is sent twice | G2: feedback id from slot |

Note on the plan's wording: "upgrade to intent" is G3 and is **not** possible for the 14 replay-risk commands (all are `ASYNC` or act on
processes/git/plugin code). Their options are G1 (one mechanism, one boundary card) and G2 (per-command changes).

## 7. Decision options (DEC-5: how far to slim the protocol layer)

Not chosen here.

| Option | What it does | Removes | Risk | Fits the SSH remote? |
|---|---|---|---|---|
| **A. Comments and names only** | Fix the stale references in §4 (P-4), rename `replica/` and `messages-m3.ts` (P-5) | ~0 lines | none | yes |
| **B. A + drop the dead policy** | A plus delete `protocol/scopes.ts` and its three test imports (P-3) and the three unreachable connection states (P-2) | ~250 lines + enum members | a phase-2 browser client has to rebuild the scope table (history keeps it) | yes for SSH; a browser client later pays |
| **C. B + close the replay window** | B plus G1 (persist begun) or G2 for the 14 replay-risk commands (§6) | same as B | G1 is a boundary change (migration, mutation batch) | **helps** (re-sends over SSH are the case that triggers it) |
| **D. Slim the layer itself** | Merge `server/slots` + `server/intents` + `effects` (3,020 lines) into fewer files, drop the diff/patch storage format | uncertain; no evidence in this audit that it is needed | high: this is the correctness core (exactly-once, recovery); the audit found nothing in it that single machine does not use | would have to be redone for the remote |

What this audit's evidence supports without deciding: A has no downside; the open question for B is only whether phase 2's
browser client reuses this wire protocol or not.

## 8. Not covered

- Runtime reachability was read from code, not measured; there was no instrumented run.
- `server/store/`, `server/content/`, `server/exports/` are outside this layer and only appear where they import it.
- Test files were counted, not read; "needs a test first" in the grant row is a reading of the two headers, not a failing test.
