# State-file inventory (JSON files outside `server.db`)

Card A4 of the Botling 4.0.0 cleanup. Written 2026-12-01. **Inventory only: no code was changed.**
Base: `botling4/integration` @ `6789b0d99`. Paths are under `desktop/src/` unless they start with `docs/`.
This table is what cards C20a (the `StateFile<T>` helper, first file = "batch 0") and C20b-f (the batches) cut from.

## 1. How this was measured

- **Writers**: `grep -rn "writeFileAtomic("` over `src/` (excluding `core/durable/atomic.ts`) = **61 calls in 34 files**
  (the plan said 62). Own temp+rename: files containing `renameSync` other than `core/durable/atomic.ts` = **21**
  (plan said ~19; a lint rule `raw-rename` does not exist yet at this base). Plain `writeFileSync` of JSON was grepped
  separately (`updates.json`, `browser-tools-state.json`, engine config under agy's home, self-update markers).
- **Readers / validation / corrupt behavior**: every reader named below was read at the quoted line; the corrupt-file column
  describes what that code does, not what was observed on a real file. No real data folder was opened.
- **Directory**: Core's data folder in botlingd is `<data>/core/` (`server/botlingd-start.ts:156`: `join(paths.dataDir, "core", "children.json")`);
  written `core/` below. "bot dir" = the bot's folder (`BotStore.directory`).
- **Backup**: `store/backup.ts` copies `server.db` only (`backupFile(file, dest)`, `backup.ts:45`); `server/restore.ts` restores
  `server.db`. I found no code that copies any file in this inventory into a backup. (Not exhaustively searched outside `store/` and `restore.ts`.)
- **Size class** and **startup path** are read from code (what the data is bounded by; whether a constructor or the start
  sequence reads it), **not measured**. S = small bounded list/map, M = grows with use, L = grows with history.
- Startup path matters for v1 A.10 (restart < 10 s): a `StateFile` helper must read **synchronously** and must not pull a new eager import into those places.

## 2. Summary

- **34 state files in Core's data folder or bot dirs** (rows 1-34; rows 31 and 34 are plain text, the others JSON), plus **4 written by the Electron main process** (rows 35-38), **3 written only by the 1.x/2.x importer** (rows 39-41), and the 7 chat files of `FileBotStore` that botlingd does not use (section 6). Together about 48: the "about 50" of the plan is right.
- **Validation**: 1 file uses Zod strictly (`pipelines.json`), 1 more partly (`plugins.json`, `registry.ts:421`); the rest is hand-written `typeof` / `Array.isArray` filtering; 2 have none (`children.json`, the codex `.managed`/thread files read as text).
- **Writes**: 61 `writeFileAtomic` calls (rows 1-34) are atomic with fsync and the folder fsync (`core/durable/atomic.ts:29-49`); main-process files use plain `writeFileSync` (rows 35-36) or their own rename (row 37).
- **Corrupt-file policy is not one policy.** Three kinds exist today:
  - **"read as empty, overwritten by the next write"** (silent loss): rows 1, 2, 4, 8-10, 11-17, 19, 20, 22, 28, 31-34, 35, 36. This includes `settings.json` (only a `workerRoute`/Codex change reads it strictly, `server/commands.ts:422`), `plugins.json` (installed plugins, disabled list, settings, keys) and `plugin-secrets.json`.
  - **"keep and refuse"** (never overwritten): rows 6 (renamed aside `.broken-<ms>`, rebuilt), 7 (`add` throws), 18 (flag), 23 (throws), 24 (`RoutineError`), 25, 27 (strict), 29, 30.
  - **"consumed once"**: row 26 (`swap-handover.json` is removed even when invalid).
  - Row 5 (`children.json`) has no `try`: `JSON.parse` in `process/ledger.ts:23` throws inside the file lock on a corrupt file.
- None of the files is in a backup (section 1).

## 3. Inventory (one row per file)

Columns: **#** · **File** (dir) · **Owner module** · **Writer** (file:line) · **Reader** (file:line) · **Validation** · **Write** (A = `writeFileAtomic`, R = own rename, P = plain write) · **Corrupt today** · **Size** · **Startup** · **Batch** (section 5).

### 3.1 Core data folder (`core/`)

| # | File | Owner | Writer | Reader | Validation | Write | Corrupt today | Size | Startup | Batch |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `settings.json` | `core/settings.ts` | `settings.ts:39` (`writeSettings`; callers `server/commands.ts:415,436`) | `settings.ts:34` (`readSettings`; ~10 callers: `core-process.ts:54`, `server/commands.ts`, `server/watch.ts`, `plugins/inspect-report.ts:41`) | hand-written per key (`oneOf`, `bool`, `int`) | A | `{}`; next settings change overwrites. Strict only for `workerRoute` and Codex changes (`requireReadable`) | S | yes (many readers) | G (late, see 5) |
| 2 | `projects.json` | `core/projects.ts` | `projects.ts:114,125,131` | `projects.ts:94` (`projectRows`) | hand-written (`isProjectRecord`) | A | `[]` ("a broken file reads as none ... written anew") | S | yes | C20b |
| 3 | `removed-bots.json` | `core/server/bots.ts` | `bots.ts:393` | `core/server.ts:260` | hand-written (strings only) | A | ignored (`catch { /* none */ }`) | S | yes | D1 (after C9b) |
| 4 | `storage.json` | `core/storage.ts` | `storage.ts:181` | `storage.ts:171` | hand-written (`isRef`) | A | `{}`; overwritten by the next write | S-M | lazy | **0** (C20a) |
| 5 | `children.json` | `core/process/ledger.ts` (also read by `main/main.ts:205`, `server/botlingd-start.ts:156` as `ledgerFile`) | `process/ledger.ts:24` (under `withFileLock`) | `process/ledger.ts:23` | none (`as Entry[]`) | A (+ lock) | throws on parse error | S | yes (orphan sweep) | C20e |
| 6 | `agents.json` | `core/store/agent-store.ts` | `agent-store.ts:74,85,94` | `agent-store.ts:56` | hand-written (`format`, `validRecord`) | A | **renamed aside** `.broken-<ms>`, rebuilt from bots' subagent lists (`:65-67`) | M | yes | C20f |
| 7 | `bot-mentions.json` | `core/conversations.ts` (`BotMentionLog`) | `conversations.ts:45` | `conversations.ts:32-34` (ctor) | hand-written filter | A | `unreadable` flag; `add` throws, file kept | S (`kept` cap) | yes (ctor, `conversations.ts:113`) | C20b |
| 8 | `spending.json` | `core/usage.ts` (`UsageBook`) | `usage.ts:248,272` | `usage.ts:191-192` (`readSpending`) | hand-written | A (best effort, errors swallowed) | `spendingStatus: "unreadable"` shown, fresh record, replaced on next save | S | yes (`server.ts:254`) | C20b |
| 9 | `rate-limits.json` | `core/usage.ts` | `usage.ts:233,260,272` | `usage.ts:196` (`readLimits`) | hand-written | A | empty limits | S | yes | C20b |
| 10 | `codex-rate-limits.json` | `core/usage.ts` | `usage.ts:233,260,272` | `usage.ts:197` | hand-written | A | empty limits | S | yes | C20b |
| 11 | `plugins.json` | `core/plugins/registry.ts` | `registry.ts:242,495` (`swiftPrettyJSON`) | `registry.ts:111` (`readState`) and `:421` (Zod `releaseInstalls[name].parse`) | hand-written + Zod for release installs | A | `emptyState()`; next write overwrites installed/disabled/settings/keys | M | yes (registry ctor, `plugins/index.ts:101`) | G (after P13a/P18) |
| 12 | `plugin-secrets.json` | `core/plugins/secrets.ts` | `secrets.ts:127` (0600) | `secrets.ts:84` | hand-written; values stay sealed | A | none kept (`catch { /* none yet */ }`); next write loses sealed secrets | S | yes (`load()`) | C20c ⛨ |
| 13 | `plugin-pending-tags.json` | `core/plugins/pending-tags.ts` | `pending-tags.ts:71` | `pending-tags.ts:31` (ctor) | hand-written | A | ignored, overwritten | S | yes (`plugins/index.ts:115`) | C20c |
| 14 | `plugin-session-folders.json` | `core/plugins/session-folders.ts` | `session-folders.ts:82` | `session-folders.ts:33` (ctor) | hand-written | A | ignored, overwritten | S | yes (`index.ts:116`) | C20c |
| 15 | `plugin-dev-briefing.json` | `core/plugins/app-seam.ts` (`BriefingBook`) | `app-seam.ts:82` | `app-seam.ts:69` (ctor) | hand-written | A | "none kept", overwritten | S | yes (`index.ts:117`) | C20c |
| 16 | `plugin-tabs.json` | `core/plugins/marked-tabs.ts` | `marked-tabs.ts:33` | `marked-tabs.ts:21` | hand-written | A | `{}` ("written anew") | S | lazy | C20c |
| 17 | `plugin-index.json` (cache) | `core/plugins/catalog.ts` | `catalog.ts:239` | `catalog.ts:148` (`readCache`) | hand-written (`parseIndex`) | A | `null` (refetch) | M | lazy | G (after P13a, same file) |
| 18 | `plugin-workers.json` | `core/orchestration/plugin-workers.ts` (file closure in `plugins/index.ts:809-822`) | `index.ts:822` (`write`) | `plugin-workers.ts:136-138` (ctor) | hand-written row filter | A | `unreadable` flag set on read error; parse error rejected as "not a list" | S-M | lazy (`workers()`) | C20f (needs a `botling.orchestration` build, see 6) |
| 19 | `approved-commands.json` | `core/components/commands.ts` | `commands.ts:212` | `commands.ts:190` (ctor) | hand-written | A | `{}` (user re-approves; fails closed) | S | yes (`components/service.ts:91`) | C20d |
| 20 | `folders.json` | `core/maintainer.ts` | `maintainer.ts:181` | `maintainer.ts:150` | hand-written (absolute strings) | A | `[]`; next add overwrites | S | lazy | C20d |
| 21 | `plugin-previous/<name>.json` | `core/maintainer.ts` | `maintainer.ts:484,528` | `maintainer.ts:431,441` | hand-written (reads fields) | A | not read (handling at `:431-441` not traced) | S each | lazy | C20d |
| 22 | `component-editor.json` | `core/maintainer-library.ts` | `maintainer-library.ts:92` | `maintainer-library.ts:83` | hand-written | A | treated as "none yet" | S | at library install | C20d |
| 23 | `pipelines.json` | `core/pipeline-runner/service.ts` | `service.ts:486` | `service.ts:86-94` (`activate`) | **Zod strict** | A | throws "Pipeline state could not be validated." (`:125`); not overwritten | M | yes (`activate`) | C20f |
| 24 | `scheduled-routines.json` | `core/routines.ts` (`ScheduledRoutineStore`; path from `core/bot/bot-routines.ts:73`) | `routines.ts:573` (+ `withFileLock`) | `routines.ts:557` | hand-written (`isJob`-style checks `:529`) | A | `RoutineError` "Preserve scheduled-routines.json..."; not overwritten | S | yes (per bot, `setUpRoutines`) | G (after C25/C26, CB1) |
| 25 | `restart-continuation.json` | `core/restart-continuation.ts` | `restart-continuation.ts:145` | `restart-continuation.ts:136` | hand-written (`validEntry`) | A | throws "preserved for reconciliation" | S | yes | G (owner card C4) |
| 26 | `swap-handover.json` | `core/hot-swap.ts` | `hot-swap.ts:95` | `hot-swap.ts:113` | hand-written | A | invalid -> `null`; **file is removed even so** | S | yes (once) | C20f |
| 27 | `worker-ledger.json` (bot dir) | `core/worker-core/ledger.ts` | `ledger.ts:183` | `ledger.ts:153` | hand-written (`readLedgerRecord`) | A | `strict` (bot workers, `bot/workers.ts:351`): throws; else empty | M | per bot start | C20e ⛨ |
| 28 | `claude-workers.json` (bot dir) | `core/worker-core/migrate.ts` (`ClaudeLegacyStore`) | `migrate.ts:251` | `migrate.ts:222` (`readClaudeFile`) | hand-written (`version === 1`) | A | `[]` | M | per bot start (`bot/workers.ts:317`) | C20e ⛨ |
| 29 | `workers.json` (agy `acpHome`) | `core/worker-core/migrate.ts` (`AgyLegacyStore`) | `migrate.ts:265` | `migrate.ts:232` (`readAgyFile`) | hand-written (`version === 2`, owner check) | A | owner set: throws "preserved for recovery"; else `[]` | M | on resume | C20e ⛨ |
| 30 | `<session>.monitors.json` | `core/agent/monitors.ts` | `monitors.ts:113` | `monitors.ts:104` | hand-written (`valid`) | A | throws | M | on resume | C20e |
| 31 | `<session>` (thread id, plain text) | `core/agent/codex-head.ts` | `codex-head.ts:61` | `codex-head.ts:43-50` | none (trimmed text) | A | `null` | S | on start | G (owner card E14b) |
| 32 | `<session>.managed` | `core/agent/codex-head.ts` | `codex-head.ts:75` | `codex-head.ts:64-71` | hand-written | A | `false` | S | on start | G |
| 33 | `<session>.workers.json` | `core/agent/codex-head.ts` | `codex-head.ts:89` | `codex-head.ts:78-85` | hand-written | A | `[]` | M | on start | G |
| 34 | `<session>.previous-threads` (text lines) | `core/agent/codex-head.ts` | `codex-head.ts:59` | `codex-head.ts:57-58` | none | A | treated as empty | S | no | G |

### 3.2 Written by the Electron main process (not Core)

| # | File | Owner | Writer | Reader | Validation | Write | Corrupt today | Size | Startup | Batch |
|---|---|---|---|---|---|---|---|---|---|---|
| 35 | `updates.json` (`<data>/`) | `main/main.ts` | `main.ts:291` | `main.ts:287` | hand-written (`checkedAt`) | **P** (non-atomic) | `null` | S | lazy | out of scope for C20 (main, not Core); C20g candidate |
| 36 | `browser-tools-state.json` (`<data>/`) | `main/site-tools.ts` (`SiteToolStore`) | `site-tools.ts:115` | `site-tools.ts:83` (`parseSiteState`) | hand-written | **P** | none saved | S | yes (ctor, `main.ts:371`) | out of scope; C20g candidate |
| 37 | `shell-storage.json` | `main/shell-storage.ts` | `shell-storage.ts:80-95` (own temp + `renameSync`) | same file | hand-written | **R** | see file | M | yes | out of scope; C20g (the own-rename family) |
| 38 | self-update `state.json`, `healthy`, `declined` | `core/self-update.ts` | `self-update.ts:30,48,127` (`writeFileSync`) | `self-update.ts:55,122` | hand-written | **P** | tolerant (`catch`) | S | on update only | out of scope (not a long-lived state file) |

### 3.3 Written only by the importer (1.x/2.x folder import, `core/store/importer.ts`)

| # | File | Owner | Writer | Reader in `src` | Notes | Batch |
|---|---|---|---|---|---|---|
| 39 | `groups.json` | `core/store/importer.ts` | `importer.ts:200` (copy) | **none** (`grep groups.json` in `core/`, `server/`, `main/`: only the importer) | the plan lists it as a Core state file; today nothing reads it | candidate for "delete with the importer" (DEC for later), no batch |
| 40 | `import.json` | `core/store/workspace.ts:23` (`Layout.importRecord`) | importer | `importer.ts:67` (is an import needed?) | marker only | none |
| 41 | `folders.json`, `approved-commands.json`, `plugins.json`, `component-editor.json`, spending/limits (copies) | `importer.ts:222-319` | importer writes the same files as rows 11, 19, 20, 22, 8-10 | the owners above | when `StateFile` replaces those readers, the importer's `write(...)` calls keep working (same format) | with the owner's batch |

## 4. Own temp + rename sites (the C20g family, 21 files)

Only files whose rename publishes a **JSON state file** are state files (rows 37, 38 above and the lock holders). The rest rename
**non-state artifacts**; they are listed so C20g does not touch the wrong ones.

| File:line | What is renamed | State file? |
|---|---|---|
| `main/shell-storage.ts:91` | `shell-storage.json` | yes (row 37) |
| `core/store/subagent-store.ts:163,208,217-220` | the subagent index (bot-store 2.x mode) and `.bak` files | yes, but only in `FileBotStore` mode (section 6) |
| `core/store/agent-store.ts:65` | corrupt `agents.json` moved aside | yes (row 6, policy not write) |
| `core/store/data-dir-lock.ts:223` | the data-folder lock file (holder JSON) | lock, not state |
| `server/session/paths.ts:78` | `botlingd.token` (0600) | secret file, not JSON state |
| `server/restore.ts:90`, `server/store/backup.ts:71,181` | `server.db` copies | database files |
| `server/content/{pin,plugin-bundle,plugin-read}.ts` | content/bundle staging | cache |
| `core/{bot-note,note-assets,chat-media,shot-command}.ts` | note, asset, media, screenshot files | user content |
| `core/plugins/{snapshot,app-command}.ts` | plugin snapshot folder, a link | plugin files |
| `core/{agy-runtime-install,agy-quota-api,skills-service}.ts`, `core/agent/agy-acp.ts:76`, `core/maintainer.ts:483-527` | runtime install, token copy (`acp_token.json`), skills folder, plugin swap | engine/plugin files |

## 5. Batches (proposed; C20a = batch 0, then C20b-f; one owner module per file; no collisions with Wave 2-3 cards)

A card that is already planned and touches a file's owner module is named; its file waits (batch G) until that card merges.
Batch size 4-5 files as the plan asks. "Owner modules" never appear in two batches.

| Batch | Files (row #) | Owner modules | Boundary? | Notes |
|---|---|---|---|---|
| **0 (C20a)** | 4 `storage.json` | `core/storage.ts` | no | smallest hand-written case with the "silently overwritten" policy; unowned by any planned card; has an own read/write pair and tests |
| **C20b** records | 2 `projects.json`, 7 `bot-mentions.json`, 8-10 `spending.json`, `rate-limits.json`, `codex-rate-limits.json` | `core/projects.ts`, `core/conversations.ts`, `core/usage.ts` | no | all read in constructors at startup (sync read required); `usage.ts` is one module with three files |
| **C20c** plugin side files ⛨ | 12 `plugin-secrets.json`, 13 `plugin-pending-tags.json`, 14 `plugin-session-folders.json`, 15 `plugin-dev-briefing.json`, 16 `plugin-tabs.json` | `core/plugins/{secrets,pending-tags,session-folders,app-seam,marked-tabs}.ts` | yes (secrets: persistence/permissions) | does **not** touch `plugins/index.ts` (card P18) or `registry.ts`/`catalog.ts` (card P13a) |
| **C20d** maintainer and approvals | 19 `approved-commands.json`, 20 `folders.json`, 21 `plugin-previous/*.json`, 22 `component-editor.json` | `core/components/commands.ts`, `core/maintainer.ts`, `core/maintainer-library.ts` | yes (approved commands are an authorization record) | `importer.ts` copies rows 19, 20, 22: keep the format |
| **C20e** worker ledgers ⛨ | 5 `children.json`, 27 `worker-ledger.json`, 28 `claude-workers.json`, 29 agy `workers.json`, 30 `<session>.monitors.json` | `core/process/ledger.ts`, `core/worker-core/{ledger,migrate}.ts`, `core/agent/monitors.ts` | yes (persistence; the ledgers decide what a restart re-runs) | `bot/workers.ts` is only *read* from here (cards E8/E9 own lines of it). Row 5 has no `try` today: add a corrupt-file test first |
| **C20f** lifecycle | 6 `agents.json`, 23 `pipelines.json`, 26 `swap-handover.json`, 18 `plugin-workers.json` | `core/store/agent-store.ts`, `core/pipeline-runner/service.ts`, `core/hot-swap.ts`, `core/orchestration/plugin-workers.ts` | yes | `pipelines.json` already uses Zod strictly: the change is the wrapper only. Row 18 is in `core/orchestration/`: the app notes say `botling.orchestration` needs a new build, check before cutting |
| **G (late; after the named card)** | 1 `settings.json`; 3 `removed-bots.json` (C9b); 11 `plugins.json` + 17 `plugin-index.json` (P13a, P18); 24 `scheduled-routines.json` (C25/C26, CB1); 25 `restart-continuation.json` (C4); 31-34 codex head files (E14b) | `core/settings.ts`, `core/server/bots.ts`, `core/plugins/{registry,catalog}.ts`, `core/routines.ts`, `core/restart-continuation.ts`, `core/agent/codex-head.ts` | rows 11, 24, 25: yes | `settings.json` has ~10 readers through `readSettings` and about 90 keys: keep the function signature and convert last |
| **not C20** | 35-38 (main process), 39-41 (importer) | `main/`, `core/store/importer.ts` | - | rows 35-37 fit card C20g (own rename / plain write), not the `StateFile` helper |

If the coordinator wants exactly five batches b-f as the plan names them, rows of G can join the batch of the same owner family
once their card merges (11, 17 to C20c; 3 to C20b; 24, 25 to C20e; 1 last).

## 6. Not counted, and open points

- **`FileBotStore` files** (`chat.json`, `subagents.json`, `pins.json`, `specs.json`, `tasks.json`, `bot.json`, `head.json`): in botlingd the core uses `DbBotStores` (server.db rows; `server/botlingd-start.ts:133`, header of `server/botstore/index.ts`). The files exist only as the 2.x export (`server/exports/index.ts:34`) and in 2.x mode. They are not state files of the running server; see `docs/decisions/chat-single-source.md` (card A2).
- **Engine config written under agy's home** (`core/agent/agy-acp.ts:634-639`, `core/agent/model-discovery.ts:56-58`: `hooks.json`, `mcp_config.json`, `settings.json`, `trusted_workspaces.json`): plain `writeFileSync` into the engine's own folder; not Botling state.
- **Plugin data folders** (`plugins/<name>/...`, `component.save`): user/plugin content, not inventoried.
- **Plain-text state** not JSON: `routines.cron` (`core/routines.ts`, `appendFileSync` at `:398`), memory files, `*.md` briefings. Out of scope for `StateFile`.
- **Not measured**: real file sizes, real corrupt-file frequency, and whether any of the rows 11-18 read at startup costs milliseconds; the card's "read on the startup path?" column is from call sites only.
- **Decision this unblocks** (for the coordinator, not chosen here): one corrupt-file policy for the helper. Options seen in code today: (a) fall back to default and overwrite (23 rows, listed in section 2); (b) keep and refuse (rows 6, 7, 18, 23-25, 27, 29, 30; row 5 throws); (c) rename aside and rebuild (row 6, `.broken-<ms>`). The plan's C20a card proposes "renamed aside, never overwritten silently" for all: that changes behavior of group (a) (a corrupt `settings.json` would then surface instead of silently resetting), so it is a product decision, not a refactor detail.

## 7. Decision options (what A4 unblocks: C20a-g)

Not chosen here.

| Option | What happens to the 23 rows of group (a) (section 2) when corrupt | Effort | Risk |
|---|---|---|---|
| **A. Keep each file's current policy** inside the helper (`onCorrupt: "fallback"` per file) | unchanged (silent reset) | lowest; pure refactor | the silent-loss cases stay (settings, plugins.json, secrets) |
| **B. One policy for all: rename aside `.corrupt-<time>` and start from the default** (the C20a card as written) | the file is preserved, the app starts with defaults, a log line says where it went | one policy, small test per file | changes visible behavior (a reset becomes a preserved copy; harmless), but `children.json` and the ledgers (group b) must not fall back to default: they need "refuse" |
| **C. Two policies: B for settings-like files, "refuse to start that feature" for ledgers/approvals** | as B for group (a); group (b) unchanged | most precise | needs the per-file choice written in each batch card |
