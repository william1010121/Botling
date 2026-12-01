# DEC-1 · Make `messages` the source of truth

Botling 4.0.0 · C24a · 2026-12-01. User decision: 「現在就改成以 messages 為準，其他副本都由它推導」. This card specifies the storage and cutover. The implementation cards are in §6. [A2 evidence](chat-single-source.md#7-decision-options-dec-1) describes the current writers and the synthetic startup measurement. Source references below are relative to `desktop/src/` unless otherwise stated.

## 1. Storage boundary

A chat message is owned by `messages(botId, msgId)`. Keep `messages.body` as the fitted v1 `MessageView` that existing readers use. Add a **sparse, Core-local side table** keyed by the same pair, with a foreign key to `messages` and deletion tied to the parent. A message's full value is the parent plus this payload. The side table holds private fields and original values the stored view cannot round-trip. Keep a versioned encoding and bind each payload to the parent revision/body. On re-entry from compatibility mode, also revalidate overlapping rows, including raw changes with the same fitted view. It has the parent's lifetime and no separate write API, revision, retention policy or fallback writer. The existing `seq` orders a conversation and the v1 `rev` names the last visible change. A private-only change can commit without advancing either.

Keep the shared 2.x `ChatRecord` and file format. The inverse takes the **stored** view and an optional validated payload, including provenance for old view-only data. Make a base record from the view and its reversible conversions below. Apply original values and explicit absent-key markers from the payload, then check the result with `isChatRecord` and validate the optional fields at their use boundaries. Choose the payload by comparing with the inverse of the **final fitted** view, so a presentation-only field synthesized by the view can be removed again and an original absent key, explicit null, empty array or false survives. Compare JSON values and key presence, independent of object key order. A normal message with an exact round-trip needs no residual fields. An old view by itself yields a readable approximation with known or possible losses, never an exact record by default. Missing provenance cannot reopen a question, make a held answer look delivered, or restore an approval callback.

`rows` here means only the `chat:<botId>` slice (newest 500 per bot). `cards` is a projection of the fitted message plus its revision and actionable state. `entries` is the forward journal of committed message changes and removals, alongside the existing non-chat events. Revisions, hashes, cursors, receipt pointers and existing retained entry bodies keep their contract. Current messages alone cannot reproduce earlier versions, removals or non-chat events. `chat.json` stays a committed export with the same shape and retention. `fulltext` can be a compatibility projection while its consumers and stored values are accounted for (see §3).

## 2. All 35 declared fields

**27 present / 2 derivable / 6 missing.** “Present” means a field has a dedicated view representation, including direct renames. It does not imply an exact inverse. “Derivable” means a value can be read from a different view representation under the conditions shown. “Missing” means the persisted value lacks a view representation. The six missing fields use the message's Core-local payload. In the other rows, store originals or presence markers in that same payload whenever the indicated view conversion loses information.

| `ChatRecord` field | Status | Inverse, losses or readers and proposed home |
| --- | --- | --- |
| `id` | Present | `id`, cross-check against the storage key. Core record IDs are UUIDs even though the wire ID type is wider. |
| `role` | Present | `role` uses the same enum. |
| `text` | Present | `text` can be cut by both `messageView` and entry fitting. Keep the complete Core string in the payload whenever it differs. |
| `date` | Derivable | Parse ISO `time` and apply `toSwiftDate(ms)` (seconds since 2001). ISO has millisecond precision. Preserve the original number if the conversion fails or changes it. |
| `choices` | Present | `choices` retains at most 20. `choiceView` drops option IDs, clips label/detail to 400 and normalizes booleans, action and nullable fields. Keep the original options and order on any loss. |
| `chosen` | Present | `chosen` is emitted for a line with choices, with absent selection shown as null. A held answer may overwrite it in the view. Recover the true selection only with the stored provenance in that case. |
| `answer` | Present | `answer` is capped at 4,000, conditional on choices, and can be an invalidation label or the display of a held answer. Preserve the original string or its absence. |
| `questions` | Present | `questions` is conditional on choices and filtered and bounded by `savedQuestions`. Preserve the original group when normalization changes it. |
| `picks` | Present | `picks` is validated against those normalized questions by `savedPicks`. The view normalizes nullable and boolean values. Save original picks if changed, including when held. |
| `ignoredAt` | Present | `ignoredAt` is only emitted with choices and a truthy timestamp. Preserve original key/value on omission. |
| `questionInvalidatedAt` | Missing | `isOpenQuestion`, `BotGuests.syncIgnoredCopies` and the grouping merge use the timestamp or its presence to preserve system invalidation and carry Ignore across copies. The synthetic answer is also valid literal user text. Store the original audit timestamp in the side table. |
| `pendingAnswer` | Missing | `BotGuests.failCardAnswer`, `BotRecords.load` and `isOpenQuestion` read the held outcome and destination. `queued/chosen/answer` also describes a queued user line or a display-only answer and omits the destination. Store the full held object in the side table. |
| `notDelivered` | Present | `BotRecords.messageView` emits `notDelivered` only while the question is open. Keep it when hidden. |
| `attachments` | Present | `attachments` clips to 50 and bounds URLs, normalizes kind, derives name and checks current path availability. Invert to original URL/kind where exact. `missing` is a view hint. |
| `replyTo` | Present | `replyTo` is emitted for a valid ID. Keep an omitted original for compatibility. |
| `replyPreview` | Present | `replyPreview` is clipped to 2,000. The referenced line can change or go away, so its current text cannot replace the original quote. |
| `permissionTool` | Derivable | Recover from `approval.tool` when exact (200-character cap, omitted if empty). `approval.expires` comes from the separate live approval lookup. Restore the original tool string and leave approval authority with Core. |
| `steps` | Present | `steps` is the newest 500 before frame fitting. IDs, titles, details, output and other values can be normalized, and subagent lookup can override title/done and add status/count. Images are presented via `readImages`. Recover originals from the payload where required, respecting the existing transient-data policy for new writes. |
| `interrupted` | Present | Only true is emitted. Preserve an original explicit false if present. |
| `engine` | Present | `engine` is restricted to `claude/codex/agy`. Preserve other historical values. |
| `session` | Missing | `HeadEvents` writes the session ID at completion. No direct `ChatRecord.session` product reader was found. The raw record still reaches `chat.json` and plugin history. Keep provenance in the side table. |
| `reactions` | Present | `reactions` is capped at 60 and filters or clips actor/emoji. Keep original values and order when changed. |
| `to` | Present | `to` is restricted to supported engines. Preserve an original value such as `both` when omitted. |
| `via` | Present | `via` applies to nonempty user-line values and is capped at 200. Preserve originals on omission or clipping. |
| `seenBy` | Present | `seenBy` filters to known engines, deduplicates and uses a fixed order. Preserve original array when changed. |
| `decisionID` | Present | `decisionId`, if its ID pattern passes; otherwise keep the original in the payload. |
| `sourceID` | Present | `sourceId` upcases valid UUIDs and omits other values. Preserve original spelling/value when changed. |
| `sourceMessageID` | Missing | `CoreCopies` follows source chains and settles relayed answers, `BotGuests.syncIgnoredCopies` matches the source question, and `delivery.ts` filters copied lines. `sourceId` identifies a bot, not its question. Store the original message ID in the side table. |
| `displays` | Present | `displays` is capped and built through `BotCards.displayViews` from library/runtime context. Raw savedAt/refresh and open-ended fields are not recoverable from it. Store raw displays as needed. |
| `workerCards` | Present | `workerCards` comes from `BotCards.workerCardViews`, a normalized display form. It omits raw data such as the prompt and uses live context for waiting and rendered components. Preserve the original worker-card records. |
| `chartOverlay` | Present | `chartOverlay` drops model, timestamp, source hash and each chart's anchor. It keeps up to four charts and clips strings and floors offsets. Preserve the raw overlay. |
| `turnID` | Present | `turnId`, if its ID pattern passes; otherwise keep the original. |
| `state` | Present | `state` uses the same enum. Recovery may currently have changed the value differently on each old persistence path. |
| `error` | Missing | `HeadEvents` writes a clipped error detail; no direct `ChatRecord.error` product reader was found. `turn.finished.error` can be absent or compacted and the line text may differ. Keep the persisted error in the side table for history/export. |
| `moveNotice` | Missing | `BotViews.hasMoveNotice` and `core/server/bots.ts` suppress duplicate move/lost notices. Store the original deduplication key in the side table. |

The index signature is outside the 35. Preserve extension keys, including `appQuestion` (startup invalidation), `callInBy` (answer routing), raw `backgroundTasks` (lookup, scheduling and recovery) and raw `feedback` (relay decoration). Some have a presentation projection and others have none. Scope extension storage to what Core already persists. Use own keys and protect the declared schema from arbitrary overrides. Keep generated view data such as `previews`, `specs`, `component`, attachment availability and live queue/approval hints separate from record construction.

Source anchors: `core/store/records.ts:82,141,149`, `contract/views.ts:339`, `core/bot/view-functions.ts:120,154,213`, `core/bot/records.ts:102,157`, `core/bot/cards.ts:175,186`, `core/bot/guests.ts:264,312`, `core/bot/head-events.ts:509`, `core/bot/views.ts:293`, `core/server/copies.ts:50,174`, `core/plugins/handlers/chat.ts` and `server/exports/index.ts`.

## 3. Wire caps and persisted history

| Projection limit | Loss | Storage rule |
| --- | --- | --- |
| Text 400,000 UTF-16 code units | `slice(0, 400_000)` drops the suffix before fitting. The ~252 KiB entry budget can further cut text that passed this cap, especially CJK, emoji and JSON-escaped text. | Capture original text **before** `messageView()`. Use the fitted body for v1. The existing `fulltext` is captured *after* `messageView()` and may already be missing the suffix. |
| 20 choices | Trailing options and choice detail/IDs can disappear. | Capture the complete ordered Core options before clipping or normalization. Keep choice indices within the same v1/authorization contract. |
| Answer 4,000 UTF-16 code units | Truncates regular and held answer strings. A view answer can be synthesized for invalidation. | Capture raw `answer` and `pendingAnswer` separately. Store original presence so a placeholder cannot become a user answer on restart. |

Use the existing JSON-escaped UTF-8 frame limit, envelopes and chunk/reconnect behavior. `fitBody` also discards older steps and can decline a body that still cannot fit. Exercise such inputs with the existing wire kinds. A failed projection cannot commit an actionable row with a stale card basis or report a successful send with a missing line. If a legal reply exceeds fitting even after text and steps are cut, keep its full data and use a bounded v1 projection if the existing message kind can represent it safely. Where the required actionable fields cannot fit without changing their meaning, fail the operation through its existing entry point and leave the previous committed state readable.

Migration uses existing `messages` identity and ordering, and reconciles overlapping `rows` only after corroborating the same message/version. Read matching-sequence message-keyed `fulltext` for otherwise missing text when it agrees with the known fitted prefix and cut, and prefer the original record when evidence agrees. Older `fulltext` can be stale even for the right ID because a shorter subsequent update does not clear it. Preserve known truncation and unresolved conflicts in the audit and keep the fallback. No later replay of the compacted log recovers data already lost. `fulltext` also has `turn:<turnId>` keys: only classify one as derived when the relevant full turn text is retained by its owning message and checked. An interruption checkpoint without a reply line can have independent turn text. Retain unresolved or independent turn data; it cannot be reconstructed by inserting a synthetic chat line or equating a checkpoint with final reply text.

## 4. C24b recommendation and transaction

Choose the **Core-local sparse payload** path for 4.0.0. Wire v1 is frozen. A strict `MessageView` extension would change the contract and would still leave the frame budget. DEC-7 uses the existing protocol over an SSH-forwarded Unix socket. The server supplies the same `entries` batches and `messages` snapshots/history, with the existing card references. The local and SSH front ends need no access to the private payload, rows or exports. Compare the unchanged v1 path through batch, snapshot, history and a card command with a stale basis. Server-side code on the remote host can use the same private storage in its own database.

Use one command on the existing SQLite writer for each durable chat mutation. Several commands may share a group commit. Inside the command or its atomic savepoint:

1. Resolve message identity and the raw mutation and validate its basis against the current transaction. Capture immutable inputs before projection. Prepare the v1 view using current decoration inputs, compute the fitted body, and reserve any entry sequence through the existing log allocator within the same writer command. Slot-tagged user lines keep their slot and precede `turn.queued`.
2. Insert/update/remove `messages` and its private payload together. Upsert by `(botId, msgId)` and preserve the original v1 insertion sequence on updates. Compute storage change and wire change separately so view equality cannot suppress a private change. If a change invalidates a card action or changes choices seen by a client, advance its basis via the existing v1 entry path or refuse it. Preserve the role, routing and authorization checks in Core.
3. Append the fitted `message.added/updated/removed` entry when required and advance the existing hash chain/head. Derive `cards`, compatibility `rows` and message-keyed `fulltext` from the stored message; keep content index hooks on the same transaction with the original event input and actual entry sequence. Refactor `appendEntries`/`applyReadModel` at their existing seam so the fitted entry cannot overwrite the canonical payload. A removal clears owned payload and projections. A line aging out of the 500-line Core view only evicts it from the cache.
4. Write any coupled turn entries, effect state, slot advance and receipt in that command. For recovery, use the existing `turn.interrupted` event and one canonical interruption mutation for the reply, with the effect and checkpoint updates in the same transaction. Use full stored reply/checkpoint data for the canonical update and preserve the current v1 interruption merge independently of the fit. Recoveries of pending answers, background tasks and old app questions keep their existing semantics and use the same write path.
5. Publish committed views and wake workers after commit through `TxScope`. Export `chat.json` from committed data, debounce as today, and recreate it on restart if a crash lands before export. Preserve the existing flush-before-ack contract for slots/effects, and put authoritative messages and private payload writes under the writer's durability gate for acknowledged chat, including writes that affect only the payload. A savepoint or commit failure must leave no successful receipt, stale actionable card, partial projection or publication for the failed mutation.

**Synchronous Core, asynchronous commit.** Keep synchronous `BotStore` reads and writes and same-host read-your-writes, as in `server/botstore/index.ts` (“Sync vs async”). A message mutation stages an immutable delta before emitting its view and updates the host's optimistic cache immediately. A save without an event also stages its delta. Durable capture cannot wait for the old 500 ms rows timer. In an active `TxScope`, attach that delta and the matching v1 projection to the current command. Outside it, enqueue the combined mutation once in writer order and register its promise with `durable()`. The in-process `CoreEngine` bridge can carry that delta on a private seam. The contract event alone cannot stand in for the delta and a redraw may have no raw change. An update with no view event (including an import or a private-only update) still needs a canonical write. Do not block Core on a writer promise, queue a nested writer from the active command, or split the durable mutation between the rows debounce and the event tap. Existing live frame coalescing can remain for transient output. Capture pending deltas in order and drain them before their terminal effect or receipt commits. Tie cache reconciliation and old `settled()/durable()` failure reporting to the owning transaction. On rollback discard only its optimistic version or mark the bot store failed and reload from the committed source before accepting another mutation. Prevent a newer buffered update from reapplying a rolled-back mutation. The tap's existing catch-and-skip behavior is unsuitable for a required projection. Independent observer hooks can retain their current isolation.

Relevant seams: `server/intents/handlers.ts:93`, `server/intents/core-engine.ts`, `server/effects/scope.ts`, `server/effects/tap.ts`, `server/effects/recovery.ts`, `server/log/log-store.ts:312`, `server/log/read-model.ts`, `server/store/connection.ts` and `server/log/snap.ts`.

**Conversations-only backup (DEC-3).** Schema 18 copies `bots` and `messages` from one read
transaction, then copies `message_payloads` from the same snapshot if the source has that table.
A source that predates schema 18 has no payload rows to copy. Whole-server restore still refuses
conversations-only backups.

## 5. Fixed rules for implementation

- **Old databases remain readable.** Additive migrations and bounded, idempotent backfill. Maintain the current read path for any incompatible bot until a verified cutover. Match by bot and message ID and preserve both existing client order and Core order or report a conflict. `DbBotStore` accepts repeated IDs with a suffixed row key and can reorder rows; v1 addresses each `(botId,msgId)` once. Hold conflicting bots on the compatible path. Report row-only IDs, tombstones, reordered rows and uncorroborated differences separately. Never republish a removed line or reuse a cursor to fill a gap. Recoverable row-only data needs a verified migration that respects existing v1 sequence semantics before that bot can cut over.
- **Deletion gate.** No copy is deleted until consistency goes green on a fixture matching the user's real data shape. Use an approved anonymized fixture or a generator parameterized by supplied shape measurements. No worker opens the live database for this card. Include old-schema input, many bots and >500 lines, compacted tails, CJK/emoji/escapes and overflow values, row ordering and duplicates, replies and deletions, open/held/invalidated cards, decisions, attachments, steps, workers and interrupted turns. Verify read-only first: ordered IDs, canonical values/key presence (including cap tails and auxiliary fields), fitted view, card basis, log/cursor continuity and the exported tail. Require zero unexplained differences or loss against available sources for a cutover candidate. Record pre-existing view-only limitations and quarantine mismatches before deletion. A fixture with a deliberate mismatch must hold the deletion gate closed. Green on a synthetic average-sized fixture alone is insufficient. A2's synthetic data is sizing evidence only.
- **B10.** Measure from startup to accepting connections using B10, flag off/on with the fixture, and report stage times for rebuild and first access. Restart stays **< 10 s**. Use indexed bounded tail reads, lazy hydration where appropriate and resumable bounded work for older history. If the eager rebuild misses the budget, keep the flag off and try a bounded startup probe plus per-bot lazy hydration before cutover. No full-history scan or rewrite in the startup critical path.
- **Time and checks.** Each card below is ≤75 min with its own CS-03 mutation review. If more work is needed, cut the remaining isolated file scope into another ≤75 min card. Capture commit-failure, crash/reopen and replay evidence on disposable fixtures. Preserve all history on a failed check. Cover both full and conversations-only backup paths before removing a compatibility source; conversations-only backups now include `message_payloads` when it exists in the source, along with its parent `messages` and `bots` rows.

## 6. Follow-up cards

Wave 5 · serial unless noted · persistence boundaries ⛨. All paths in Owns/Test budget are under `desktop/`. Common test budget per card: one related implementing run, at most one additional related run if needed, one reviewer run with the single-connection mutation batch (passing baseline first), one fix run if needed, and zero re-review runs. Run one pre-merge remote `--typecheck-only` when signatures or types meet CS-06. Use the normal single post-merge confirmation. B10 measurement uses its existing script/harness and the same fixture.

### Card C24b — Core-local message codec ⛨

- Wave 5 · depends on C24a merged · est. 70 min.
- Owns: new `src/server/botstore/message-codec.ts`, new `test/unit/server-message-codec.test.ts` and synthetic fixture builder under `test/fixtures/`.
- Steps: Implement the inverse and sparse payload construction from §2 using the final fitted v1 body. Represent pre-existing view-only fidelity separately. Define a field-presence comparison and the superseding rules for normalization and bounded fields.
- Acceptance / Exit: JSON-equivalent round-trip across all 35 fields plus extension keys, including absent-versus-null, held-versus-real answers and largest legal escaped CJK/emoji inputs through the frame boundary. View-only data is readable and cannot manufacture authorization or provenance. No contract or production writer changes.
- Test budget: common budget, `test/unit/server-message-codec.test.ts`.

### Card C24c — Rebuild Core rows in shadow mode at restart ⛨

- Wave 5 · depends on C24b and B10 merged · est. 75 min.
- Owns: new `src/server/botstore/chat-rebuild.ts`, startup flag and call site in `src/server/botlingd-start.ts`, new `test/unit/server-chat-rebuild.test.ts`.
- Steps: Behind the off-by-default `BOTLING_CHAT_REBUILD_SHADOW` flag (enable with `=1`), build would-be `chat:<botId>` rows from a bounded `messages` tail and recovered payload inputs per §3 on a consistent read. At startup compare the reconstructed rows with the current cache input in shadow mode. Record categories and counts, with no raw chat in diagnostics. Save before/after B10 timings and carry the comparison forward as the cutover gate.
- Acceptance / Exit: Flag off uses today's startup. Flag on constructs the candidate newest-500 rows without replacing the original or allowing unverified rows to authorize actions. Repeat/restart gives identical results. Drift and prior loss are surfaced. Fixture startup is <10 s, with slow-stage timing available. C24c has no payload table, so startup produces zero exact candidate rows and the cutover gate stays closed. A user-shaped fixture is required to verify cutover. The synthetic fixture is for development and timing.
- Test budget: common budget, `test/unit/server-chat-rebuild.test.ts` and B10 measurement.

### Card C24d — Persist the messages-owned payload ⛨

- Wave 5 · depends on C24c merged · est. 75 min.
- Owns: additive migration in `src/server/store/schema.ts`, durability and backup integration in `src/server/store/{connection,backup}.ts`, new `src/server/log/message-payload.ts` and its unit test.
- Steps: Add and validate the private payload and its parent link. Use the existing writer and durability gate. Make full and conversations-only backups preserve the parent and payload together, including when the source predates the side table. Retain existing row and fulltext inputs.
- Acceptance / Exit: Old-schema fixture migrates and reopens twice. Rollback cannot orphan either half or acknowledge partial state. Both backup types retain the same committed payload values, and the conversations-only restore restriction still holds.
- Test budget: common budget, new `test/unit/server-message-payload.test.ts`, `test/unit/server-backup-premigration.test.ts` and `test/unit/server-store-durability.test.ts`.

### Card C24e — Write canonical chat and the log through one primitive ⛨

- Wave 5 · depends on C24d merged · est. 75 min.
- Owns: `src/server/log/{log-store,read-model}.ts`, chat fitting/persistence seam in `src/server/effects/{fit,log-ops}.ts`, new `test/unit/server-chat-write.test.ts`.
- Steps: Add the transaction-local combined write from §4 and remove the reverse apply step for calls using the new primitive. Keep existing public callers on the compatibility path until the complete producer switch. Derive cards and message-keyed fulltext from the parent/payload in the transaction and keep the existing wire fitting and log/cache semantics.
- Acceptance / Exit: Fitted v1 frames, hash chain, history order and card basis are preserved. Faults between storage, entry and projection roll back all three. Private-only writes survive identical view bodies, and deletions do not leave an orphan. A body that cannot fit cannot create a partial mutation.
- Test budget: common budget, `test/unit/server-chat-write.test.ts`, `test/unit/server-log.test.ts` and `test/unit/server-slots.test.ts`.

### Card C24f — Stage Core deltas on the owning transaction ⛨

- Wave 5 · depends on C24e merged · est. 75 min.
- Owns: chat code in `src/server/botstore/index.ts`, `src/core/bot/records.ts` persistence seam, and private binding in `src/server/intents/core-engine.ts` or a narrow collaborator beside it.
- Steps: Stage immutable raw deltas for saves and view updates, distinguish eviction from removal, and use the existing write and failure queues. Carry a staged delta on the private in-process bridge, including for save-only callers. Keep the production flag off while the ingress and recovery work is incomplete.
- Acceptance / Exit: A gated harness shows synchronous read-your-writes, one owning command, stable move/order behavior, and correct `settled()/durable()` and cache behavior after rollback. FileBotStore and public wire types are unchanged. Compatibility rows are generated by the same transaction when the new path runs.
- Test budget: common budget, `test/unit/bot-store-contract.test.ts`, `test/unit/server-own-rows.test.ts` and `test/unit/server-intents-core-engine.test.ts`.

### Card C24g — Route live chat producers through the combined write ⛨

- Wave 5 · depends on C24f merged · est. 75 min.
- Owns: `src/server/intents/{handlers,runtime}.ts`, chat paths in `src/server/effects/{tap,worker}.ts`, related producer tests.
- Steps: Route slot sends, legacy/Core commands, streamed/final replies, redraws, edits and removals through the staged mutation. Bind early startup events and the runtime's `TxScope` before flushing. Preserve slot receipts, queued effects, live coalescing and content hooks. Leave the flag off for normal startup.
- Acceptance / Exit: Replay or crash before/after acknowledgement yields one committed line and one turn. Stream-to-final ordering and copies across bot streams hold. A private-only update survives with identical fitted bytes. Flush failure leaves no ack or actionable projection.
- Test budget: common budget, `test/unit/server-intents.test.ts`, `test/unit/server-intents-core-engine.test.ts` and `test/unit/server-tap-jank.test.ts`.

### Card C24h — Backfill message payloads with the verification gate ⛨

- Wave 5 · depends on C24g merged · est. 65 min.
- Owns: `src/server/botstore/chat-rebuild.ts`, its bounded backfill call site in `src/server/botlingd-start.ts`, and `test/unit/server-chat-rebuild.test.ts`.
- Steps: Turn the shadow comparison into a resumable backfill for verified bots. Add payloads to old messages without rewriting v1 history. Revalidate the source under the writer before applying each batch and validate eligibility again after compatibility-mode writes. Keep read cutover off.
- Acceptance / Exit: On the user-shaped fixture, §5 consistency goes green for eligible bots, including after a repeated or interrupted backfill. Mismatches, prior view-only loss and unresolved sources are counted separately. B10 <10 s. Cutover stays gated if the qualifying fixture is unavailable.
- Test budget: common budget, `test/unit/server-chat-rebuild.test.ts` and B10 measurement.

### Card C24i — Recover through the canonical chat mutation ⛨

- Wave 5 · depends on C24h merged · est. 60 min.
- Owns: `src/server/effects/recovery.ts`, restart mutations in `src/core/bot/records.ts`, and their recovery tests.
- Steps: Move interruption and pending-answer/task/app-question restart mutations to the canonical path and keep the v1 interruption event. Gate `restoreUserLine` and the old load-time repair to compatibility data. Preserve startup ordering so a staged Core startup repair and effect recovery cannot both modify the same interrupted line.
- Acceptance / Exit: Tests restart twice after staged and committed variants of a crash. A reply is interrupted once, the line and checkpoint/effect agree, and a queued send or held answer is not delivered twice. The old path still opens a fixture with an intent-to-rows gap.
- Test budget: common budget, `test/unit/server-effects-crash.test.ts`, `test/unit/server-interrupted-line.test.ts` and `test/unit/server-chat-rebuild.test.ts`, plus B10 measurement.

### Card C24j — Switch verified Core and export reads ⛨

- Wave 5 · depends on C24i merged and recorded green verification on the user-shaped fixture · est. 60 min.
- Owns: chat load and committed read in `src/server/botstore/index.ts`, chat export in `src/server/exports/index.ts`, activation/rollback wiring in `src/server/botlingd-start.ts`.
- Steps: Activate the flag for verified bots only. Hydrate the Core cache and committed `chat.json` from messages. Keep refreshing compatibility rows through the same transaction during verification. That gives the flag-off reader a current rollback source. Keep unresolved bots readable on the compatible path.
- Acceptance / Exit: Restart and rollback within the compatibility window preserve ordered history and equivalent `chat.json`. Re-enable rechecks eligibility. B10 <10 s and the v1 local/SSH read and stale-basis checks pass on the qualifying fixture.
- Test budget: common budget, `test/unit/server-chat-rebuild.test.ts`, `test/unit/server-exports.test.ts`, `test/unit/server-session.test.ts` and B10 measurement.

### Card C24k — Retire the independent chat rows path ⛨

- Wave 5 · depends on C24j merged and recorded green deletion gate · est. 60 min.
- Owns: chat branches in `src/server/botstore/index.ts`, `src/server/effects/recovery.ts`, `src/server/botlingd-start.ts` and the rebuild flag when every supported database can enter the new path safely.
- Steps: Remove the shadow flag and independent chat rows write/repair after their replacement proves complete. Stop generating chat rows where no reader or rollback needs them. Retain existing data for unverified sources and non-chat rows. Physical deletion is outside this card's scope.
- Acceptance / Exit: One chat source and one durable write path per active message. Old fixtures still reopen, rollback and eligible compatibility scope is explicit, no lost extension values or reopened questions, and restart <10 s.
- Test budget: common budget, `test/unit/server-own-rows.test.ts`, `test/unit/server-effects-crash.test.ts`, `test/unit/server-exports.test.ts` and B10 measurement.

### Card C24l — Retire redundant fulltext writes ⛨

- Wave 5 · depends on C24j merged and recorded green deletion gate for fulltext · est. 60 min.
- Owns: fulltext branches in `src/server/effects/{log-ops,index}.ts`, `src/server/log/message-payload.ts`, related fulltext tests.
- Steps: Compare every affected fulltext key and revision with its canonical owner, including cut turn events. Route covered data to the messages-owned value and remove redundant writes for those classes. Preserve unclassified turn data and existing tables pending evidence and a separately scoped deletion migration, if needed.
- Acceptance / Exit: Long data remains available after a later update, compaction and restart. Message-keyed duplicate writes stop where proven redundant. Any residual independent turn records are counted and retained. B10 <10 s.
- Test budget: common budget, `test/unit/server-chat-write.test.ts` and `test/unit/server-intents.test.ts`, plus B10 measurement.

## 7. Review notes (C24b)

From the C24b review of `src/server/botstore/message-codec.ts` (commit `c084a5028`). They refine §1 and §6; where they differ, these notes win.

- **One envelope row per verified message.** The side table is sparse in its residual content, not in its rows. Every verified message has one row with the version and the parent hash (about 90 bytes as JSON). The envelope is what tells a verified exact inverse from an old view with the same fields (view-only). The parent hash covers the revision, so every visible change rewrites the row. **C24d** should store the version and parent hash as columns, and keep only the residual (`values`, `absent`) as the encoded payload.
- **Overflow of non-actionable `displays` (C24e decision).** Today `fitBody` cuts text and steps only. A schema-valid body whose `displays` still do not fit is refused (`dropped: true`), and C24b's test pins that. **C24e must decide**: either keep the refusal (the operation fails through its existing entry point and the previous committed state stays readable), or let `fitBody` drop `displays` and keep the full data in the payload. The codec handles both, because any difference from the fitted view goes into the residual. §3's "bounded v1 projection" applies only to the second choice and only to non-actionable fields.
- **Decoded records are not type-checked beyond `isChatRecord`.** `values` can carry any JSON for a declared field (a probe accepted `choices: "x"` and `pendingAnswer: 5`). The parent hash is unkeyed, so it detects a mismatched parent, not tampering. **C24c consumers** must validate a decoded record at its use boundaries before they use it, as §1 already says. They must not treat `fidelity: "exact"` as validated field types.
- **Parent and payload commit in one transaction (C24d/C24e).** A private-only change keeps the revision and body, so an older payload for the same parent still passes the binding. Only a single transaction that writes the parent and payload together, with the foreign key, prevents a stale payload surviving.
- **View-only means no payload.** `decodeStoredMessage` returns the stored `MessageView` and nothing else when there is no payload. The consumer decides how to read it. The "readable approximation with known or possible losses" and "provenance for old view-only data" wording in §1 is **not implemented** and is not needed for C24b: no Core record, and so no authorization, comes from a view alone. A later card may add an approximation only if a reader needs a `ChatRecord` for old data, and it must still never reopen a question, deliver a held answer or restore an approval.
- **The v1 inverse is frozen.** A payload holds only the difference from `inverse()` of the fitted view, so changing `inverse()` changes what an existing payload decodes to. Any change needs a new payload version. The literal-payload tests in `test/unit/server-message-codec.test.ts` hold v1 in place.
