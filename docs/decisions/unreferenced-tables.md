# Unreferenced `server.db` tables: evidence for DEC-3

Card A3 of the Botling 4.0.0 cleanup. Written 2026-12-01. **Evidence only: nothing was dropped, nothing was decided.**
Base: `botling4/integration` @ `6789b0d99`. Paths are under `desktop/` unless they start with `docs/`. The user's own
`server.db` was **not opened** (card rule); everything about "could a real file hold rows" comes from the schema and from
git history of the removed writers.

## 1. Summary

- `src/server/store/schema.ts` creates **36 distinct table names** over 15 migrations (the plan said 35: `chunk_cache` is
  created in v1, dropped and re-created in v10 (`schema.ts:198-208`); counted once it is the 36th name, or the plan did not count it).
- **16 of the 36 have no SQL reference anywhere in `src/`** (not 15: the plan's list lacks `chunk_cache`, which is in the same
  state). The 16: `peerlogs`, `peerlog_entries`, `peer_content`, `peer_content_refs`, `peer_content_lines`, `chunk_cache`,
  `roster`, `prefs`, `grants`, `forwardq`, `forwarddead`, `fwdcancels`, `variants`, `media_jobs`, `content_meta`, `import_ids`.
- Their **only** remaining mentions are: the migrations themselves, the `DURABLE_TABLES` list (7 of them,
  `server/store/connection.ts:43-46`), two tests that assert the exact table list, and comments.
- **Their writers did ship.** All of them were written by code present in release **v3.2.3** (tag date 2026-11-18); the code
  was removed on 2026-11-27 and **is in no tag yet** (`git tag --contains a3b968bbb` is empty). So a `server.db` that ran a 3.1/3.2
  build can hold rows, which is what the user's "old data is still needed" is about. Which tables actually hold rows on that
  file is **not known** (not opened).
- Three groups differ in how likely they hold rows (section 4): the media tables were written on **every single machine**
  (every content made ready queued a media job); the roster/prefs/grants/forward/peer tables only after the user paired,
  followed a peer or fetched; `import_ids` only after the 2.x importer ran.
- Nothing in `src/` reads or writes these rows today, so keeping them costs: schema noise (16 of 36 names), 21 TEMP triggers
  created at every open, two exact-list tests, and reader confusion. It costs no runtime work per command.

## 2. How the evidence was gathered

- Table names: regex `CREATE TABLE (\w+)` over `src/server/store/schema.ts` (36 names).
- References: a node script (scratchpad, not committed) scanned `src/`, `test/`, `builtin-plugins/`, `scripts/`, `Web/src/`
  and `docs/` for `(FROM|INTO|UPDATE|TABLE|JOIN|EXISTS|ON) <name>` (case-insensitive) plus, for the 16 names that are not
  common words, any whole-word mention; every hit for the 16 was then read by hand (list in section 3).
- Writer history: `git log -S"INTO <table>"` for the removing commit and the introducing commit, `git tag --contains` for the
  first release holding the writer, `git grep ... v3.2.3` to confirm the writer was in the last 3.x tag.
- Backup / restore / compaction / export: read `store/backup.ts`, `store/compaction.ts`, `store/lifecycle.ts`, `restore.ts`.
- Not done: no test run, no database opened, no check of what is on disk (variant files, chunk files).

## 3. Per-table evidence

`DT` = in `DURABLE_TABLES`. "Refs" = SQL references outside `schema.ts` as (src / test / builtin-plugins / Web). Where the
test column is not 0 the hits are only the two list-assertions named in section 5.

| Table | Created (migration) | Refs | DT | Writer removed (commit, date) | Writer in v3.2.3? | Rows possible after | Notes |
|---|---|---|---|---|---|---|---|
| `peerlogs` | v9 `schema.ts:178-186` | 0 / 2 / 0 / 0 | no | `a3b968bbb` 2026-11-27 (was `replica/peer-log-cache.ts:173`) | yes | following a peer server's bot | cache; entries re-fetchable from the peer |
| `peerlog_entries` | v9 | 0 / 2 / 0 / 0 | no | `a3b968bbb` | yes | same as `peerlogs` | cache |
| `peer_content` | v10 `schema.ts:199` | 0 / 2 / 0 / 0 | no | `a3b968bbb` (was `content/peer-content.ts:476`) | yes | opening a peer's attachment | cache |
| `peer_content_refs` | v10 | 0 / 2 / 0 / 0 | no | `a3b968bbb` | yes | same | cache |
| `peer_content_lines` | v10 | 0 / 2 / 0 / 0 | no | `a3b968bbb` | yes | same | cache |
| `chunk_cache` | v1, dropped and re-created in v10 `schema.ts:198,208` | 0 / 2 / 0 / 0 | no | `a3b968bbb` (was `content/chunk-cache.ts:194`) | yes | same | v1's version "was never written by any version" (`schema.ts:195-196`); the v10 one has files in `peer-chunks/` on disk (not checked) |
| `roster` | v1 `schema.ts:64`, index v5 | 0 / 2 / 0 / 0 (+ comments) | **yes** | `a3b968bbb` (was `roster/store-merge.ts:498`) | yes; `RosterStore.open` ran at every botlingd start (v3.2.3 `botlingd-start.ts:72`) | a cluster created or a device paired (`roster/store.ts:180` `createCluster`); at open alone, unknown | signed statements (device Add/Revoke, server Endorse) |
| `prefs` | v1 `schema.ts:65` | **0 / 0 / 0 / 0** (the name is too common: also hand-checked) | **yes** | `a3b968bbb` (was `roster/prefs.ts:102`) | yes; `PrefsStore.open` at every start (v3.2.3 `botlingd-start.ts:75`) | a cluster preference set or gossiped | LWW (hlc, writer) cluster prefs |
| `grants` | v1 `schema.ts:66`, +4 columns v12 `schema.ts:221-227` | 0 / 2 / 0 / 0 | **yes** | `1b77ad35c` 2026-11-27 (was `fetch/source.ts:421`) | yes | a cross-machine file fetch approved ("always") | the *plugin* grant of today is a different thing: `rows` with key `plugin:<name>` in the `srv:` stream, not this table |
| `forwardq` | v1 `schema.ts:40`, index v8 | 0 (one comment: `slots/slot-engine.ts:122`) / 2 / 0 / 0 | **yes** | `a3b968bbb` (was `forward/forward-queue.ts:89`) | yes | forwarding a command to a peer server | held commands the front end had already dropped (`connection.ts:37-38`) |
| `forwarddead` | v13 `schema.ts:236` | 0 / 2 / 0 / 0 | **yes** | `a3b968bbb` | yes | a forwarded row that could not be sent | pruned by the writer when no longer needed |
| `fwdcancels` | v8 `schema.ts:170` | 0 / 2 / 0 / 0 | **yes** | `a3b968bbb` (`forward-queue.ts:102`) | yes | a cancel held for a peer | |
| `variants` | v1 `schema.ts:76`, +6 columns v7 | 0 / 0 / 0 / 0 (the durability test lists the name only) | no | `64e2de59d` 2026-11-27 (was `media/jobs.ts:431`) | yes | **every attachment made ready on a normal single machine** (poster, preview, thumbnail, linearized PDF) | each row points at a **file path** of a variant (5 GB LRU, v7 comment `schema.ts:150`); the files, if any survive, are not in the table |
| `media_jobs` | v1 `schema.ts:80`, +2 columns v7 | 0 / 2 / 0 / 0 | no | `64e2de59d` (was `media/jobs.ts:161,177`) | yes | same: queued for every ready content | |
| `content_meta` | v7 `schema.ts:164` | 0 / 2 / 0 / 0 | no | `64e2de59d` (was `media/jobs.ts:385,442`) | yes | same (duration, size, pages) | |
| `import_ids` | v11 `schema.ts:216` | 0 / 2 / 0 / 0 | **yes** | `9fa2cc6fb` 2026-11-27 (2.x importer sunset; was `import/id-map.ts:172`) | yes | the 2.x -> 3.x importer ran (once per import source) | maps imported 2.x bot ids; without it an import would be redone |

(Hand check of the `0 / 2` entries: the two test hits are always `test/unit/server-store.test.ts:112-116` and
`test/unit/server-store-durability.test.ts:47-55`, see section 5.)

Other references found while checking, all comments or unrelated words:
`fe-link/connection-state.ts:2`, `protocol/ids.ts:15`, `protocol/scopes.ts:4,7,126`, `server/replica/tables.ts:4-5`,
`server/store/connection.ts:12,39`, `server/store/writer.ts:17` (the word "roster"); `main/permissions.ts:1` (the word "grants").
No hit in `builtin-plugins/`, `Web/src/`, `scripts/`.

## 4. Likelihood that the user's file holds rows (from history, not from the file)

| Group | Tables | Reason |
|---|---|---|
| **Likely non-empty** | `media_jobs`, `variants`, `content_meta` | single-machine feature, on by default in v3.2.3 (`botlingd-start.ts:197-203`: "media jobs for every content made ready"). The rows are derived data (posters, previews, text of PDFs), re-creatable only by code that no longer exists. |
| **Non-empty only if the user used the feature** | `roster`, `prefs`, `grants`, `forwardq`, `forwarddead`, `fwdcancels`, `peerlogs`, `peerlog_entries`, `peer_content*`, `chunk_cache`, `import_ids` | cluster / pairing / peer / fetch / import features; the user knows whether they used them. |
| **Almost certainly empty** | `forwarddead`, `fwdcancels`, `forwardq` (a queue that drains) | rows exist only while a peer was unreachable |

This is a reading of code history. The real answer is one query per table on the real file; a worker may run
`SELECT count(*)` on a **copy** if the user allows it (the card did not).

## 5. What touches these tables besides the writers

- **Backups**: `store/backup.ts`. A full backup (`backupFile`, an online copy of the whole file) contains every table. The
  pre-migration backup is full only when the file is at most `PRE_MIGRATION_FULL_COPY_MAX_BYTES` = **2 GiB**
  (`backup.ts:28`, `118-124`); above it, a **conversations-only** copy holds only `bots` and `messages`
  (`CONVERSATION_TABLES`, `backup.ts:32-34`). The user's file was 8.5 GB before the 2026-11-16 compaction and ~0.44 GB
  after (`store/compaction.ts` header); if it were above 2 GiB at migration time, the pre-migration backup would **not** hold the
  tables a drop migration removes.
- **Restore**: `server/restore.ts` touches `myorigins` (resets the epoch, `restore.ts:96-97`; this table is referenced and
  stays) and refuses a backup of a newer schema (`restore.ts:69`). Nothing of the 16.
- **Compaction**: `store/compaction.ts` works on `entries`/`streams` only.
- **Export**: `server/exports/` does not name any of the 16 (no hit).
- **Tests asserting the exact table list** (any drop or add must edit them in the same commit, CS-04):
  `test/unit/server-store.test.ts:112-116` (the sorted list of all 36) and
  `test/unit/server-store-durability.test.ts:45-55` (every table must be in `DURABLE_TABLES` or in `notDurable`; plus the exact `DURABLE_TABLES` contents).
- **Durability gate**: `store/connection.ts:112-118` creates 3 TEMP triggers per `DURABLE_TABLES` table (7 tables x 3 = 21)
  at every open, on the startup path. The triggers only fire on a write; nothing writes. Removing the 7 names from the list
  changes nothing at runtime today.
- **Downgrade**: `SchemaTooNewError` (`schema.ts:385-396`, `lifecycle.ts:37`) makes an older build refuse a file of a newer schema. Any new
  migration (a drop included) means **a 3.x build can no longer open the file after 4.x touched it**; the pre-migration backup is the only way back.
- **Migration rule**: "A migration is never edited once released: add the next one" (`schema.ts:2-3`). So a fresh data folder
  keeps creating all 36 names via v1..v15 whatever is decided; only a new v16 can change that.

## 6. What dropping would need (per option)

Common to every drop: a new migration `v16` in `schema.ts` (`MIGRATIONS`), `LATEST_SCHEMA_VERSION` rises (`schema.ts:375`),
edit the two tests of section 5, a boundary card (persistence ⛨: the implementing worker writes the guard tests and the
reviewer runs one mutation batch), and the one-way effect on 3.x builds above.

| Needs | Drop only empty tables | Drop all (after export) | Drop all |
|---|---|---|---|
| Backup first | automatic pre-migration backup (full if file <= 2 GiB) | same, plus a copy of the data in a readable form | same |
| `DURABLE_TABLES` | remove the dropped names (a table that stays keeps its entry) | remove 7 names | remove 7 names |
| Code | the migration does `SELECT count(*)` per table, then `DROP TABLE` only when 0 | export step + drop; the export needs a format and a place | one `DROP TABLE` list |
| Data kept | everything that has rows | a file next to `server.db` | none |

## 7. Decision options (DEC-3)

Not chosen here. The user's stated constraint (2026-12-01): old data is still needed, so "drop everything" is the only option the constraint rules out as stated.

| Option | What changes | Rows lost | Cost / risk | Evidence from this doc |
|---|---|---|---|---|
| **A. Keep all 36 as they are** (status quo) | nothing | none | 16 dead names stay in every new database; two exact-list tests keep listing them; 21 temp triggers per open | no runtime cost per command; no migration risk |
| **B. Keep the tables, tidy the code around them** | move the 7 names out of `DURABLE_TABLES` (they are never written), comment each dead table in `schema.ts` as "no writer since 4.0.0", fix the stale comments | none | no migration, no data risk; if a writer comes back, the durability list must be re-extended | `connection.ts:43-46`; tests need the same edit (`server-store-durability.test.ts:47-55`) |
| **C. Drop the empty ones in a v16 migration, keep the non-empty ones** | `v16`: per table, drop when `count(*) = 0` | none (non-empty stay) | one boundary card; the end state differs per machine (some have the tables, some not), so tests need both cases; one-way for 3.x builds; fresh data folders still create all 36 first via v1..v15 | pre-migration backup is full only up to 2 GiB (section 5) |
| **D. Export non-empty tables, then drop all 16** | `v16` copies rows to a readable file beside `server.db`, then drops | none if the export is correct; the data is no longer readable by Botling | the most work: export format, location, a test that round-trips; still one-way; media variants are derived data (re-creatable only by code that no longer exists) | likely-empty vs likely-non-empty split (section 4) |
| **E. Drop all 16 without export** | `v16` drops them | possible (media variants, roster, import ids if present) | smallest code; conflicts with "old data is still needed" | the constraint says no |

What this evidence can and cannot settle: it settles that nothing reads these tables; it does **not** settle which tables hold
rows on the user's file. If the user wants C or D, the first card is "count rows per table on a copy of the real file"
(needs the user's permission to copy it).
