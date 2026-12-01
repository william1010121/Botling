# Chat data: evidence for the single-source decision (DEC-1)

Card A2 of the Botling 4.0.0 cleanup. Written 2026-12-01. **Evidence only: nothing was changed, no option is chosen.**
Base: branch `b4c/A`, cut from `botling4/integration` at `6789b0d99`. Paths are under `desktop/src/`; a bare `botstore/`, `log/`, `effects/`, `exports/`,
`intents/`, `slots/`, `store/`, `protocol/` means `desktop/src/server/<dir>/`; `core/`, `contract/` are `desktop/src/core/`, `desktop/src/contract/`. Old data must stay readable under every option; no option below deletes user data.

## 1. Summary

- One chat line is written to **four places** plus two helpers, by **three independent write paths** that run in
  **different transactions**:
  `rows` (the Core's own chat, 2.x-shaped `ChatRecord`), `entries` (the log, `message.added`/`message.updated` bodies as `MessageView`),
  `messages` (+ `cards`; the log's read model, `MessageView` again), `chat.json` (a derived export of `rows`);
  helpers: `fulltext` (whole text of a cut entry) and `cards` (a copy of `messages.body` for lines with buttons).
- **Two shapes**, not one: `ChatRecord` (35 declared fields, `core/store/records.ts:82`) in `rows` and `chat.json`;
  `MessageView` (`contract/views.ts:339`) in `entries` and `messages`. `messageView(record, approval, subagents, displays)`
  (`core/bot/view-functions.ts:213`) turns the first into the second, with caps (text 400,000 chars, choices 20, answer 4,000) and
  inputs from outside the record (approvals, subagent lookups). **No function goes back from view to record** (`grep fromView|recordFromView|viewToRecord`: none).
- **They do not hold the same amount of history**: `rows` and `chat.json` keep the newest `HISTORY_LIMIT` = **500** lines per bot
  (`core/store/records.ts:188`, `botstore/index.ts:236` "Keeps the newest HISTORY_LIMIT lines"); `entries` are evicted down to
  500 entries / 8 MiB per stream by compaction (`store/compaction.ts:12-13`); **`messages` keeps the whole history**
  (`log/read-model.ts:1-2`, "whole history" in the header of `messages` use). So for lines older than the newest 500, `messages` is the only
  complete copy of the text a window can show.
- The "gap" that `effects/recovery.ts` repairs is **one case**: a user line whose log entry committed but whose `rows`
  write had not (`recovery.ts:29-45`, `restoreUserLine`; the cause is written in `intents/handlers.ts:6-9`: the core's rows commit in
  the next transaction). Other gaps (a reply streaming at the crash) are repaired **twice, independently**: `turn.interrupted` entry
  + `messages` update (`recovery.ts:62-66`, `log/read-model.ts:42-53`, `protocol/interrupted.ts`) and Core's own load-time rewrite
  (`core/bot/records.ts:128-133`, state `failed`, text "Interrupted: the core restarted ...").
- `fulltext` is **write-only today**: `readFullText` (`effects/log-ops.ts:65`) is only re-exported (`effects/index.ts:7`), with no caller in `src/`; three test files mention it.
  The text it keeps is also in `rows` (Core keeps the whole line; the cut note says so, `effects/fit.ts:23-24`).
- Measured (synthetic, section 5): reading every bot's `rows` at start is the cost that exists today; a consistency check over `messages` ids adds about 10% to it.

## 2. How this was measured

- Writers/readers: `grep -rn` plus `node scripts/where.mjs` over `src/`; every function named below was read at the quoted line.
- Counts: `grep -rlE <name>` over `src` and `test` (files, not symbols): `ChatRecord` 36 src files / 18 test files; `MessageView` 27 / 21; `message.added` 17 / 42; `message.updated` 23 / 23; `fulltext` 3 / 3.
- Restart cost: a node script (scratchpad, not committed) on **synthetic data** (section 5). The user's real `server.db` was **not** opened.
- Not done: no test run; no trace of whether every bot loads its `rows` at start or lazily (`core/bot/records.ts:105` calls `loadMessages`; the call site that triggers it per bot was not followed).

## 3. The copies

| Copy | Shape | Writer (file:line) | Readers (file:line) | Transaction it is written in | What breaks if it is missing | Can it be derived from another copy? |
|---|---|---|---|---|---|---|
| **`rows`** (stream `chat:<botId>`, key = line id, body `{"seq":n,"record":<ChatRecord>}`) | `ChatRecord`, newest 500 per bot | `botstore/index.ts:237-272` `saveMessages` ← `core/bot/records.ts:154` `persist` (called debounced 500 ms: `records.ts:147-151`; at once on some changes) | `botstore/index.ts:223` `loadMessages` ← `records.ts:105`; `readCommittedBot` `botstore/index.ts:535-553` ← `exports/index.ts:136`; Core's `chat.history` req (`core/server/commands.ts:280`) | **Its own writer command** (`this.host.write(...)`, `botstore/index.ts:266-270`; group commit batches saves of one event-loop turn). Not the transaction that appends the entry. | Core starts with an **empty chat**: reactions, decisions, `chat.history`, anything that reads `records` sees nothing; windows still show lines from `messages` | **No complete way**: `messages`/`entries` hold `MessageView`, a lossy projection (caps; presentation fields; approvals and subagents come from outside); no inverse exists. Newest 500 only. |
| **`entries`** (log, per stream `bot:<id>`) | `Entry{kind, body}` with `body.message: MessageView`; snapshot kinds stored as JSON patches (`log/diff.ts`) | `log/log-store.ts:312` `appendEntries`, via `effects/log-ops.ts:~50` `appendFitted` from: `intents/handlers.ts:104-107` (the user's line), `effects/tap.ts` (engine events), `effects/recovery.ts`, `effects/worker.ts` | `log/hub.ts` (push `batch` to windows), `log/log-store.ts:375` `readEntries` (hash check), `store/compaction.ts`, `SummaryRows.reconcile` (reads `srv:` bodies; the one reader of entry bodies per `compaction.ts` header), content hook `lineStored` | **The command's writer transaction**, with `messages`/`cards`, the receipt, `slots.next` and the effect row (intent path: `handlers.ts:93-128`); or the event tap's own command | windows can no longer catch up by `batch` (they get `snap`, `hub.ts` header: "behind the evicted tail -> snap"); the hash chain breaks (rows that do not hash right are never handed out, `log-store.ts` header "unreadable"); receipts name entry seqs | `messages` from `entries`: **yes**, that is how it is built (`applyReadModel` per entry, `read-model.ts:24`), but only for the entries still kept (compaction evicts). `entries` from `messages`: no (entries include `turn.*`, `cmd.*`, `bot.updated`, ...). |
| **`messages`** (+ **`cards`**: copy of the body of a line with buttons) | `MessageView` (canonical JSON), **whole history** | `log/read-model.ts:24-62` `applyReadModel` ← `log-store.ts:21,312` | `log/snap.ts:97` `readSnap`, `:161` `readHistory` (what a window shows); `slots/basis.ts` (card open/rev check, §11.5); `effects/recovery.ts:32-35` (`restoreUserLine` reads the original `time`) | **Same transaction as the entry** (header of `read-model.ts`: "kept in the same transaction as the entry") | window snap/history empty; answers to cards refused with `changed` (the `cards` row is the basis); the original time of a restored user line is lost | From `entries`: yes for kept entries (replay); not for evicted history. From `rows`: only newest 500, and only through `messageView()` plus the inputs of its callers. |
| **`chat.json`** (+ `pins.json`, `subagents.json`, `specs.json`, `tasks.json`) | `ChatRecord` list, newest 500 (`core/store/bot-store.ts:100`) | `exports/index.ts` (debounced 500 ms after a commit; at once at turn end; at start for every file that differs) through `FileBotStore` | bots and plugin authors read the files by the bot guides (`exports/index.ts:1-3`); **Botling itself never reads them back** (`exports/index.ts:17-18`) | none (a file write after the commit) | nothing in Botling; rewritten at the next start | **Yes, from `rows`** (it is generated by `readCommittedBot`) |
| **`fulltext`** | whole text of a line/turn whose entry was cut to fit one frame (~252 KiB) | `effects/log-ops.ts:55-58` (only when `fitted.full !== null`) | `effects/log-ops.ts:65` `readFullText`: **no caller in `src/`** | the entry's transaction | nothing today | yes: the same text is in `rows` (Core keeps the whole line) |

Cutoffs worth knowing: oversized lines are cut at ~252 KiB per entry (`effects/fit.ts:1-6`) while a line may be 400,000 characters; `message.updated`
that repeat the stored state are skipped by the tap (about 65% of them in the D0 measurement, `effects/tap.ts:8-9`).

## 4. Write order

### 4.1 One user line (`chat.send`)

```
window            outbox (durable, fe-link) ── cmd frame ──▶ server
server  ── ONE writer transaction (slot engine, intents/handlers.ts:93-128) ───────────────────────────
   1  entries  += message.added {user line, slot}        (appendFitted, handlers.ts:104)   ─┐ read-model.ts:
   1' messages += user line (MessageView); cards if buttons  (same entry)                    ─┘ same tx
   2  fulltext += whole text, only if the entry had to be cut
   3  engine.userLine(botId, line)  ──▶ Core records.add ─▶ persist()      (handlers.ts:111)
        └─ rows write is only SUBMITTED here: a later writer command (DbBotStore cache is updated at once)
   4  entries  += turn.queued ;  effects += queued turn row ;  receipts += cmd.applied ; slots.next
   COMMIT  ──▶ readers told (LogHub.committed) ──▶ effect worker starts the turn
server  ── later writer command ──▶ rows (chat:<bot>, user line)                          ← crash before this = the one gap `restoreUserLine` repairs
server  ── +≤500 ms (debounce) after a commit touching the bot ──▶ chat.json
Core's own `message.added` for the same line: stored in `entries` only if it differs (as message.updated, tap.ts:11-12, `sameAsStored`)
```

### 4.2 One streamed reply

```
engine delta ──▶ LiveChannel ──▶ `live` frames (never persisted; 5 s checkpoint into bots.liveText, live/checkpoint.ts)
Core records  : record text grows in memory; persist(soon) → rows write, debounced 500 ms   (core/bot/records.ts:147-151)
Core emit     : message.updated events ──▶ EventTap ──▶ entries + messages  (own writer command, or inside the running command; skipped when unchanged)
turn.finished : entry + effect row `finished` + checkpoint cleared, one tx (tap.ts); chat.json export at once at turn end
crash mid-reply:
   recovery (at start): turn.interrupted entry + messages line rewritten to "interrupted" (read-model.ts:42-53)   ← path 1
   Core load          : rows record state streaming → failed + "(Interrupted: the core restarted ...)"           ← path 2 (records.ts:128-133)
```

The three paths (intent transaction; event tap; `DbBotStore` debounce) can disagree for up to the debounce window plus the time of the next command. Nothing compares `rows` with `messages` except the single user-line case.

## 5. Restart cost (synthetic measurement)

Question from the card: what does deriving or checking one copy from another cost on the restart path (< 10 s)?

Method: node 24 `node:sqlite`, DDL of `rows` and `messages` copied from `store/schema.ts` V1 (same indexes, `WITHOUT ROWID`), 500 lines per bot of 1.5 KB text, on this Mac's disk, file written just before (warm cache). Step A mirrors `DbBotStore.messageRows()` (`SELECT` the bot's rows, `JSON.parse` each, `botstore/index.ts:200-215`). Step B is the extra check: newest 500 `msgId`s from `messages` per bot, compared by id with step A's map (no JSON.parse).

| Bots (x 500 lines) | File size | A: read + parse `rows` | B: compare `messages` ids | B / A |
|---:|---:|---:|---:|---:|
| 10 | 47 MB | 383 ms | 10 ms | 3% |
| 50 | 234 MB | 1,182 ms | 117 ms | 10% |
| 200 | 938 MB | 17,811 ms | 1,091 ms | 6% |

Reading: A is the cost the restart already has if every bot loads its chat at start (not verified, section 2); at 200 bots x 500 x 1.5 KB it would alone pass the 10 s budget, so
the real number of bots and line sizes matter more than the check. B adds a small fraction. Deriving `rows` from `messages` (the inverse of `messageView`) was **not** measured:
the inverse does not exist, so there is nothing to time. One run per size; no repetition, no cold-cache run.

## 6. Scoring the three options of DEC-1

Scales: "judgment" = my reading of the code above, not a measurement. No option deletes user data; none changes the wire protocol unless stated.

| Criterion | **A. `rows` is the truth; derive the rest** | **B. `entries` is the truth; derive `rows`** | **C. Keep all four; add a consistency check** |
|---|---|---|---|
| What it means in code | Core's `ChatRecord` change is the only write; one writer produces `rows`, `messages`/`cards` (through `messageView`) and the `message.*` entry in **one transaction**; `chat.json` stays an export | `entries`/`messages` written first; Core's chat rebuilt from them at start | today's three paths stay; a check compares `rows` with `messages` (ids, text hash, state) for the newest N lines per bot and repairs |
| Fields touched per schema change (a new field on a chat line) | today: `ChatRecord` (`records.ts:82`), its guard `isChatRecord`, `messageView()` (`view-functions.ts:213`), `MessageView` (`contract/views.ts:339`), the window's mapping: **4 sites in the core + the front end** (judgment: the tap/read model/diff copy bodies generically). A: same 4, the three write paths collapse to one | B needs `ChatRecord` rebuilt from `MessageView`: either the view grows to carry every record field (the view type and the wire change) or Core keeps its own copy (back to four) | unchanged (4 sites) + the check's field list |
| Recovery code removed | `restoreUserLine` (`recovery.ts:29-45`, 17 lines), the ordering code around `engine.userLine` and `sameAsStored` skip (`tap.ts:11-12`, `log-store.ts:271`), one of the two interrupted repairs (`records.ts:128-133` or `protocol/interrupted.ts` + `read-model.ts:42-53`), the write-only `fulltext` (`log-ops.ts:55-58`, table v3) | `restoreUserLine`, the rows debounce, the load-time interrupted rewrite; but adds the rebuild | none removed; `restoreUserLine` is generalized |
| Restart time | no extra read; the single write path adds no start cost (judgment). Reading `rows` as today (A: 383 ms per 10 bots synthetic, section 5) | adds a rebuild of up to 500 lines per bot from `messages`; **not measurable**: no inverse exists; cannot be below A's read+parse | + about 3-10% of A's read time for the check (section 5) if run at start; or 0 on the start path if run in the background after start |
| Migration risk for existing data | no schema change; `rows` (newest 500) and `messages` (whole) already exist; first start under A could only *add* repaired rows | **high**: `entries` are evicted to 500 per stream (`compaction.ts:12-13`) so they cannot be the truth for old lines; `messages` would have to be the truth instead, and `ChatRecord` fields missing from `MessageView` would be lost on rebuild | none (nothing is rewritten except by repair) |
| Window/wire impact | none: windows keep reading `entries`/`messages` through `snap`/`batch` | would change what `entries` carry if the view must hold the record (protocol change, boundary card) | none |
| What the remote server needs | windows (remote or local) read only `entries`/`messages` through the protocol; `rows` is server-internal: A does not touch the client-facing side | changes the client-facing side | unchanged; a check over a slow disk is server-local |
| Risk | the single transaction must hold the Core's synchronous model: `DbBotStore` is synchronous with an async commit (`botstore/index.ts` header "Sync vs async"); making the Core wait for a log transaction conflicts with it | large; also conflicts with compaction | low; but the duplication and the three writers stay |

Sizes for the "what you keep": `rows` code `botstore/index.ts` 560 lines; `exports/index.ts` 202; `log/read-model.ts` 63; `effects/recovery.ts` 78; `effects/tap.ts` 346; `effects/fit.ts` 166.

## 7. Decision options (DEC-1)

Not chosen here (the coordinator asked for evidence only). What the evidence says without picking:

1. **B as written is not viable on the evidence**: `entries` are not the full history (compaction), and there is no way back from the view to the record. The variant that could work is "`messages` is the truth", which the card did not list.
2. **A and C differ in effort and in what they leave**: A removes duplicated write paths and the repairs but needs the Core's synchronous store reconciled with a log transaction; C removes nothing and adds a check.
3. **Cheap, option-independent items found on the way** (any option may take them): the write-only `fulltext` (A+C+B all), the double "interrupted" repair, `chat.json` stays an export.

First three implementation cards, per option (neutral list; sizes are guesses of the same order as plan v2 cards):

| Option | Card 1 | Card 2 | Card 3 |
|---|---|---|---|
| A | one `ChatLineWriter` producing `rows` + `messages` + `message.*` entry from a `ChatRecord` change in one transaction (behind a flag, old paths still on); characterization test of the three write paths first | switch the tap and `DbBotStore.saveMessages` to the writer; remove `sameAsStored` skip and `restoreUserLine` | remove `fulltext` (writer, table via a later migration, tests) and one of the two interrupted repairs |
| B (viable variant: `messages` as truth) | specify `ChatRecord`-from-`MessageView` and list the fields the view lacks (document only) | decide protocol change vs Core-local record store | rebuild `rows` at start under a flag, measured on a copy of a real file |
| C | `ChatConsistency` check (read-only, background after start) with a report of mismatches on a copy of the real file | generalize `restoreUserLine` to repair any line kind that the check finds | remove write-only `fulltext` and unify the interrupted repair |

DEC-1 (2026-12-01) selects the variant with [`messages` as the source of truth](chat-messages-truth.md), with the other chat copies derived from it.
