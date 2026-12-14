# Lessons (the nightly "mistake book")

Every night a worker looks back at the day's commits and reviews and writes down what went wrong, so the same
mistake is not made a fourth time. The procedure is in [`lessons-retro.md`](lessons-retro.md). Hard rules that came
out of this file are in [`code-standards.md`](code-standards.md).

Last run: 2026-12-15T03:12+0800 (main at `3e869851f` (03:10:07), which holds `519943d24`, `b62b1b9d7`, `823a7027d` and `3e869851f` itself; the branch is based on `0764f7ea1`. The window is fixed at 03:12 and is not extended. Cursor: from 2026-12-14T03:03+0800. Refs read: main and, besides it, `bot/dispatch-b2` (`6ca56eb10`, `23090d097`, `05444c2bc`, `ef4b90942`), `bot/main-red-tests` (`b62b1b9d7`, `823a7027d`) and this branch. `6ca56eb10` (Resource dispatch as an ordinary tab, quota history, a minute ring of CPU/memory; 28 files), `23090d097` (a merge of main), `05444c2bc` and `ef4b90942` (two tests that follow a change, CSS and a microtask-stepped test) have no review or failing run in the archive and give no evidence. From the others: `b62b1b9d7` (L-011, bad-merge) and `519943d24` with the 03:01 after-the-fact review of the report plugin removal (L-010, L-011, L-028; its P2, the store downloading before refusing, is fixed in `519943d24`; it also confirmed that the 2 failing tests were already failing on main). Sources: commit messages and diffs, `.bot/archive/2026-12.md` lines 22617–26560 (to 03:12; line 26562 is 03:13 and is not used); no review `.md` file exists for the window; counts are read from the archive, not re-run. Recorded: updated L-009, L-010, L-011, L-012, L-014, L-017, L-020, L-022, L-028, L-031, L-035; new L-037 and L-038 (both days 2, from watch-list items); watch-list items for 2026-12-15 added or updated. Promotion proposals: CS-20 from L-035 (days 3: 2026-12-10, 2026-12-12, 2026-12-15, narrowed to guards). L-036 stays `open` at 2 of 3 days after its CS-21 was reverted; L-020 is not proposed. Advice in the report only, no mechanical measure implemented. Not verified: any test, mutation or typecheck count (read, not re-run).)

## What goes in

Three kinds of mistakes, one category per evidence line:

| Category | Means | Typical signal |
|---|---|---|
| `rework` | fixed, then reworked | a re-review or third review, a follow-up branch, a fix that brought a new finding |
| `bad-merge` | should not have merged | main or a batch fails after the merge, a revert, a batch sent back |
| `thin-check` | verification too thin | a guard that survives the mutation check, a test that passes without the guard, a skipped or flaky test, "not verified" in a note |

## Entry format

```markdown
## L-NNN · <one-line rule>
- Rule: what to do, concrete enough that a reviewer can check it.
- Why: what broke (or would have) when it was not done.
- Tags: fs, wire, ui, grant, import, test, merge, secret, build, web, components (the ones that apply)
- Status: open · days 1 of 3 (2026-11-15)
- Evidence:
  - <date> | <category> | <review file> <finding ids> (what happened) | fix <commit>, merge <commit>
```

- **Evidence** names real commits (short hashes that `git cat-file -e` accepts) and review files by name
  (`.bot/artifacts/v3-m*/<card>-review.md` in the main checkout, which is not tracked by git).
- **Days** = the number of distinct dates in the evidence lines (Asia/Taipei; the date of the review or commit, not
  the night the retro ran). Several cards making the same mistake on one day count as one day. The `Status` line
  lists the dates seen.
- **Status** is one of `open`, `proposed → CS-nn` (promotion waiting for its check), `promoted → CS-nn`.

## Promotion rule

- A lesson seen on **3 different days** while `open` is proposed for promotion: the retro worker writes the rule as
  `CS-nn` in `code-standards.md` in a separate commit on the retro branch and sets the status to `proposed → CS-nn`.
- **A second worker checks every promotion before it lands** (the evidence is real, the rule is right and not too
  wide, the `Check:` line can actually be checked). Only then is the branch merged and the status set to
  `promoted → CS-nn`. A rejected proposal is reverted on the branch and the lesson stays `open` with a note why.
- After promotion, new evidence is still recorded. Seen on 2 more days after promotion → the retro proposes a
  mechanical guard (a shared helper, a test or a lint rule) instead of more words.
- Only the owner (or the coordinator bot on the owner's word) removes a hard rule.

## Lessons

## L-001 · Compare paths by their real path from `realpathSync.native`
- Rule: before comparing, nesting or hashing a path, resolve it with `fs.realpathSync.native` (nearest existing
  ancestor for a path that does not exist yet). Never compare typed strings, and never use the JS `realpathSync`,
  which keeps the case it was given. Tests that compare paths must pass under the default macOS temp folder.
- Why: the Mac's default volume is case-insensitive (`V2` and `v2` are one folder), `/var` is `/private/var`, and
  `/System/Volumes/Data/...` is a firmlink to the same folder. String compares let an import write into the 2.x data
  folder and let one folder get two "imported once" keys. `realpathSync.native` fixes the case and the `/var` link
  (the JS `realpathSync` also resolves `/var`, but keeps the case), but it does **not** fold a firmlink spelling, so
  also compare dev:ino, or fold the `/System/Volumes/Data` prefix as `realPath()` in `import/run.ts` does, before a path
  becomes a key or a hash.
- Tags: fs, import, test
- Status: open · days 2 of 3 (2026-11-15, 2026-12-06)
- Evidence:
  - 2026-11-15 | rework | `M6-05-review.md` #1 #2 (a target spelled in another case lands inside the 2.x folder; the same bug flagged in M6-01d's `run.ts`) | fix `0a836552`
  - 2026-11-15 | rework | `M6-01d-review.md` first round #1, then re-review #1 #2 (after fix rounds `c9212f98` and `865bec8d`, a folder was still compared as a string with the real path, and a firmlink spelling got a second `sourceHash`) | fix `6c507df0`, merge `76cb33b5`
  - 2026-11-15 | thin-check | `M5-07b-review.md` R2 (`.PARTIAL/` on a case-insensitive disk: success reported, files lost) | fix `3ed7e622`
  - 2026-11-15 | rework | `M5-07a-review.md` re-review T1 (a test compared the asked path with the stored real path; passed only with a temp folder that has no symlink) | fix `6867ce4a`
  - 2026-12-06 | rework | (no review file; commit messages `0ca6fe4d8`, `8ec3a989a`) Core v5 adapter: the first fix refused the Core v5 data folder only when it was set apart from botlingd's by string; the next review round found `BOTLING_FRONTEND_V5_DATA_DIR` still accepted when it is botlingd's folder by path, symlink or letter case | fix `8ec3a989a`, from `0ca6fe4d8`

## L-002 · Symlink-safe file access: stage beside, `O_NOFOLLOW`, dev:ino, one rename
- Rule: a write into a folder someone else can change stages next to the target (same parent), opens with
  `O_NOFOLLOW` / `"wx"`, checks after open that `fstat` is a regular file with the same dev:ino as `lstat`, and ends
  with one rename inside the same parent. A read anchors dev:ino after open and re-checks the real path. A folder walk
  never follows a symlinked folder without a visited set.
- Why: a symlink can be swapped in between the check and the write; `rename` and `copyFileSync` follow it. Today this
  let a bot redirect the requester's writes outside `<dest>`, copy outside files into the trusted `imported/` area,
  and reach `server.db`.
- Tags: fs, import
- Status: promoted → CS-17 for the read case only (all 5 dates of the lesson: 2026-11-15, 2026-11-16, 2026-11-30, 2026-12-06, 2026-12-07; the read case, a file under a folder another party can change checked by path and then read by path, has 3 days: 2026-11-30, 2026-12-06, 2026-12-07). The write cases of 2026-11-15 and the stale-cache case of 2026-11-16 stay as evidence of this lesson and are not covered by CS-17. `8a3a29c70` (a 0700 and uid check of the Core v5 file cache) is a different mistake and is no longer counted here; it is recorded under L-010. Seen after promotion on 1 day: 2026-12-08 (read case; 6 dates in all)
- Evidence:
  - 2026-11-15 | rework | `M5-07a-review.md` M5 (dev:ino anchor taken without checking the opened file is at the checked path), L1 (symlink loop, unbounded recursion) | fix `86f6347f`
  - 2026-11-15 | rework | `M5-07b-review.md` R1a R1b (a symlinked staging folder or `<dest>/sub` sends writes outside `<dest>`) | fix `3ed7e622`
  - 2026-11-15 | rework | `M6-05-review.md` #3 #4 #5 (copy follows links at copy time; a link under `imported/` reaches `server.db`; an existing `imported` link sends copies elsewhere) | fix `0a836552`, test `2350ea73`
  - 2026-11-15 | rework | `M6-01d-review.md` #1 (a symlinked target path writes into the 2.x folder), re-review #3 #4 (a link inside the target; a hard link to the secrets file) | fixes `c9212f98`, `6c507df0`
  - 2026-11-15 | thin-check | `M5-06a-followup-review.md` F1 (an artifacts link to the bot folder made the whole folder `free`) | fix `c9322e83`
  - 2026-11-16 | rework | `plugin-update-review.md` F1b (the stat cache in `revisionVerified` did not see a link put into a built-in plugin's folder, so the link kept the built-in's rights) | fix `efbb3670`, merge `d1d1d75e`
  - 2026-11-30 | rework | (no review file; commit message `bab05cab9`, run `20261130-011149-82269-239f8ad6`) `build-report.ts` read an inlined image or diagram with `readFileSync` after a `realpath` containment check, so the file read could differ from the one checked, and a folder or FIFO named like an image threw or blocked the build; `readInside` now opens with `O_NOFOLLOW|O_NONBLOCK`, requires a regular file, re-checks the real path and dev:ino on the open descriptor | fix `bab05cab9`, merge `26702c950`
  - 2026-11-30 | thin-check | (no review file) `.bot/remote-test-logs/20261130-011549-91122-b50661de.log` lines 4728–4734 (fix-round batch on `bab05cab9`): R1 (regular-file check removed) and R6 were killed, but R2 (re-resolve error ignored), R3 (path/dev:ino re-check removed) and R5 (reads the path again, not the open file) survived with all 7 tests passing; no later commit on main probes R2, R3 or R5 (`git log bab05cab9..main` on `build-report.ts` and `report-build.test.ts`) | no fix found
  - 2026-12-06 | rework | (no review file; commit message `17e5e6335`, Phase 2B review findings) the plugins bridge read plugin manifests with `JSON.parse(readFileSync(path))` after a path check; it now requires a real folder (lstat), opens `package.json` with `O_NOFOLLOW` and checks and reads through the same fd | fix `17e5e6335`, merge `89e5a3b7f`; the Gemini review of 2026-12-06 22:44 named it (archive line 13857: a symlinked directory and `O_NOFOLLOW`)
  - 2026-12-07 | rework | (no review file; commit message `4baf9846e`, Phase 4 review fixes) `openInside` for v3 web files opened a FIFO without `O_NONBLOCK` (it could block) and did not re-check the folders on the way after the open; it now opens with `O_NONBLOCK` and checks every folder, the plugin folder's real path and the open node before a byte is read | fix `4baf9846e`, merge `927c56147`; the review of 2026-12-07 00:41 named it (archive line 13939: `O_NONBLOCK` and re-checking the folders on the way by dev:ino after the open, against a swap)
  - 2026-12-08 | rework | (no review file; `.bot/archive/2026-12.md` line 15010) third-party plugin files in the v5 adapter were checked by path and then read again by the same path (read from the code, not reproduced) | fix `eb4b65991`, merge `bb6f85d5d`

## L-003 · Look up keys that come from data with `Object.hasOwn`
- Rule: before `obj[key]` with a key from a peer, device, plugin, row or file, check `Object.hasOwn(obj, key)`, or use
  a `Map`.
- Why: `constructor`, `__proto__` and `toString` pass the id patterns and resolve to built-ins; the check threw inside
  the decision and wedged the origin's queue.
- Tags: wire, grant
- Status: promoted → CS-01 (days 3 of 3: 2026-11-15, 2026-11-16, 2026-11-17)
- Evidence:
  - 2026-11-15 | thin-check | `M5-15-review.md` F1 (a prototype-key `via.codeHash` throws and wedges the queue) | fix `912d34c5`, merge `fdb4223f`
  - 2026-11-16 | thin-check | (commit message of the plugin-trust review fix round) `grants[codeHash]` read with a hash from a stored row without `Object.hasOwn` in `plugin-admin.ts`; the admin list also needed an own-key check | fix `31b30cb4`
  - 2026-11-17 | thin-check | `claude-models-open-review.md` S3 (`claudeHint` looked a model id from settings up as `CLAUDE_HINT[model]`; `constructor` returned the `Object` function) | fix `9ece868f`, merge `613be3ba`

## L-004 · Clean outside text before it reaches a prompt, briefing, report, log or terminal
- Rule: names, row contents, file names and other text from a peer, a user or a file become one clean line
  (`botName()` or the same rules), control characters escaped (`\xNN`), quoted with `JSON.stringify` when quoted.
- Why: a newline in a peer bot's name wrote an `(App: …)` line into the main bot's briefing; a file name with a line
  break forged report lines and an ESC sequence reached the terminal; a quote inside an item closed the quoting.
- Tags: wire, ui, import
- Status: open · days 2 of 3 (2026-11-15, 2026-11-17)
- Evidence:
  - 2026-11-15 | thin-check | `M5-04c-review.md` F1 (peer names write lines into the main bot's briefing) | fix in merge `4685c93a`
  - 2026-11-15 | rework | `M5-14b-review.md` F4, re-review R2 (a quote inside a reads item closes the quoting) | fix `b8f48dda`, merge `bb212ac7`
  - 2026-11-15 | thin-check | `M6-05-review.md` #7 (report paths printed raw) | fix `0a836552`
  - 2026-11-17 | thin-check | `v3-pin-area-3-review.md` F1 (the Pin area's status block, appended after the user's message, carried `@Name` text from cards, so a bot reply summoned other bots into the chat; `briefing()` now writes `＠`) | fix `8eddac9f`

## L-005 · Size limits count JSON-escaped UTF-8 bytes, header included
- Rule: a limit on something sent in a frame counts the bytes of its JSON-escaped UTF-8 form plus the header room;
  check it against the right constant; test the largest legal input (CJK text, newlines, the longest path).
- Why: a schema that counts characters let a legal call-in grow past one frame (CJK and newlines expand), which jams
  the origin's queue; a 64 KiB chunk with a long path did not fit the bulk lane; a 500 MiB limit was checked against a
  2 GiB constant.
- Tags: wire
- Status: proposed → CS-10 (days 5: 2026-11-15, 2026-11-18, 2026-11-27, 2026-12-06, 2026-12-08)
- Evidence:
  - 2026-11-15 | rework | `M5-01-review.md` F1 (a schema-valid call-in can be larger than one frame) | fix `0d52c396`, merge `55c6cd6e`
  - 2026-11-15 | thin-check | `M5-07b-review.md` R3 (a 64 KiB chunk with a path over ~870 bytes does not fit the direct bulk lane; the wire test used a 4-byte payload) | fix `3ed7e622`
  - 2026-11-15 | thin-check | `M5-07a-review.md` H3 (the 500 MiB per-request limit checked against 2 GiB) | fix `86f6347f`, merge `a34f4c55`
  - 2026-11-18 | thin-check | (no review file; commit message) `chat.feedback` carried a full-size PNG (about 410 KB), past `FRAME_LIMIT`; `FeLink.send` refused to encode it and the item blocked its queue for ever, with every later message to that bot | fix `0a766178`
  - 2026-11-27 | thin-check | `20261127-020455-36110-5bf8aa53.log` (the purported largest legal chat.send had 102,400 characters and failed schema validation before the frame check; the corrected probe sends the 100,000-character maximum) | fix `1b77ad35c`
  - 2026-12-06 | thin-check | (no review file; coordinator archive `.bot/archive/2026-12.md` lines 12208–12220 and 12668–12678) Phase B review: five CS-10 quota and byte-limit probes missing; 8A review B2: `framePin.text` was limited to 1,024 characters, which in Chinese passes the core's 2,048-byte JSON limit, so a byte check, a front-end message and two boundary tests were added | fix `b7412f8ee`, merge `c82c60d42`; fix `155a558bc`
  - 2026-12-08 | rework | (no review file; `.bot/archive/2026-12.md` lines 14390, 14526) the Pin Area text added to a send used up the message's character quota, so a normal message could be refused; a Note side question with a 4,000-character quote and a 4,000-character question was refused | fixes `48d6a8b6e`, `45a4b73c1`, merge `57c6aa5d8`

## L-006 · An id from outside passes a strict pattern before it becomes a path part
- Rule: test `/^[A-Za-z0-9_-]{1,64}$/` (or a stricter id type) before building a path from an outside id; `.` and
  `..` must fail. Schema types such as `RowKey` and `ContractId` are not path-safe.
- Why: a peer row `bot:..` made the inbox path point one level up; the main bot's own `inbox.md` was read, sent to the
  peer and emptied.
- Tags: fs, wire
- Status: open · days 1 of 3 (2026-11-15)
- Evidence:
  - 2026-11-15 | thin-check | `M5-04c-review.md` F2 (a peer bot id used as a path part unchecked) | fix in merge `4685c93a`

## L-007 · A retry, a duplicate or a double tap acts once
- Rule: a UI action has an in-flight guard (a ref, not state, because two taps in one batch see the old state); a
  retry, Back or Review resends nothing already sent and reuses the same request id and the same choice; a protocol
  handler drops a duplicate reply for a slot that is no longer pending.
- Why: a double tap sent two grants per machine; after the first fix, Done → Review re-ticked the old tier and sent
  a second grant at a different tier; a duplicate `slot conflict` notified the caller twice.
- Tags: ui, wire
- Status: proposed → CS-11 (days 6: 2026-11-15, 2026-11-16, 2026-11-26, 2026-12-04, 2026-12-08, 2026-12-09)
- Evidence:
  - 2026-11-15 | rework | `M5-14b-review.md` F2, then re-review R1 (the F2 fix `291f0d84` still resent after Done → Review) | fix `b8f48dda`, merge `bb212ac7`
  - 2026-11-15 | rework | `M5-04a-review.md` re-review N1 (a duplicate slot conflict notifies twice; introduced by the F3 fix in `358dbdc6`) | fix in merge `e2f4ba62`
  - 2026-11-16 | thin-check | `plugins-ui-review.md` F1 (one Allow sent twice across Cancel → reopen; the in-flight key now lives in a ref, checked and set synchronously) | fix `b482790a`
  - 2026-11-26 | rework | native Claude lifecycle replay (once its UUID was consumed, a duplicate could enter the formal command queue; the fixture replays the consumed UUID across commands) | fix `861731d92`
  - 2026-12-04 | rework | (no review file; commit `67e91021b` diff and tests) a retry of the finish tool from the original caller, after a follow-up reopened the workflow, would have run the finish again; `Turn.workflowFinish` now makes the retry await the first finish and return its result; the "Late retry" call in `workflow-start.test.ts` line 579 drives it (the test at line 710, "excludes worker starts and shares the finish result while cancellation is pending", checks a different case: a retry during cancellation) | fix `67e91021b`
  - 2026-12-08 | rework | (no review file; `.bot/archive/2026-12.md` line 14384) v5 plugin host: switching machines during a send left the text in the composer although Core had taken it, so pressing again sent it twice | fix `48d6a8b6e`, merge `57c6aa5d8`
  - 2026-12-09 | rework | (no review file; `.bot/archive/2026-12.md` lines 15849–15850) tab bots: switching a tab between shared and dedicated made a new sub bot each time; a write whose confirmation step failed could be written again | fix `681112fd2`, merge `9fb823c32`

## L-008 · Check authority and state again at the moment of use
- Rule: grants, code hashes, membership and cached state are checked where they are used: before each chunk, on a
  crash restart, on hot swap, on revoke, at the running hash, and again after every `await` that can interleave with
  a change.
- Why: a check only at the start lets later changes go unnoticed: a crash restart ran code edited after the grant, a
  revoked module kept running, a removed requester kept receiving chunks, the window showed a stale grant, and a
  reload put a removed secret back.
- Tags: grant, wire
- Status: promoted → CS-02 (days 9: 2026-11-15, 2026-11-16, 2026-11-17, 2026-11-25, 2026-11-26, 2026-11-27, 2026-12-06, 2026-12-07, 2026-12-08); seen on 6 more days after promotion on 2026-11-18 (2026-11-25, 2026-11-26, 2026-11-27, 2026-12-06, 2026-12-07, 2026-12-08); a mechanical guard is proposed in the 2026-11-29 report, the coordinator has not decided yet
- Evidence:
  - 2026-11-15 | thin-check | `M5-18a-review.md` F1 F2 (a crash restart loads code changed after the grant check; a revoke does not stop the module) | fix `1e4f4f30`, merge `be8be56b`
  - 2026-11-15 | thin-check | `M5-14d-review.md` F1 (the shown grant goes stale after a hot swap) | fix `6887f7cc`
  - 2026-11-15 | thin-check | `M5-07a-review.md` H2 (the requester is not re-checked before each chunk) | fix `86f6347f`
  - 2026-11-15 | thin-check | `M5-14a-review.md` F1 (an old hash's grant raised with the current manifest's asks) | fix `9b599a05`
  - 2026-11-15 | thin-check | `M5-17-review.md` M1 (peer content checked at the owner's hash, not the running hash) | fix `da729e90`, merge `0086c220`
  - 2026-11-15 | thin-check | `M6-06-review.md` F2 (a reload that resolves after a removal brings the old secret back) | fix `0d68b87d`
  - 2026-11-16 | thin-check | `plugin-update-review.md` F1 F2 (a built-in update whose folder fails the check kept `builtIn: true`; `direct` and the cached state were read before `await catalog.download(...)` and not again, so a plugin removed during the download was still installed) | fixes `2bff52aa`, `efbb3670`, merge `d1d1d75e`
  - 2026-11-16 | thin-check | `plugin-trust-review.md` F1 F2 (the one-time trust migration recorded a plugin the bot had just written and revived revoked and 2.x-import rows) | fix `55727326`, `ef244e56`, merge `5209abcf`
  - 2026-11-16 | thin-check | `install-check-review.md` F2 (the bundle id was not checked again when the user pressed install) | fix `550044ac`, merge `77c97a5d`
  - 2026-11-16 | thin-check | `M7-12a-review.md` F1 (a local client could forward a command with any `slot.origin`; the origin was stamped, not bound to the device at use) | fix `4027a1f9`, merge `d9da2d50`
  - 2026-11-16 | thin-check | `M7-O05-review.md` five counterexamples (`stopped` kept in memory across `await port.stop` was saved by another save; a send began while a cancel was under way; a plugin's mark kept for the wrong turn; `app_send_message` skipped the check) | fixes `2c35a718`, `fafaa3d7`, `2724a80b`, `7a6f3217`
  - 2026-11-17 | thin-check | `pin-sorter-after-review.md` F3 (the `sorter.enabled` switch was read once at send, not again when the model answered), `pin-routing-review.md` F1(b) (after an `await` the plugin still wrote the card past the deadline) | fix `e9d3556f`, `bb09b9de`
  - 2026-11-25 | rework | Claude approval (an answer could settle before an interrupt in the same tick; approval now rechecks its captured generation when consuming the answer) | fix `25fa0539d`
  - 2026-11-26 | rework | worker steer receipt (the owner and query can change while a steer waits for the native queue; acceptance now checks both) | fix `de7b513e2`
  - 2026-11-27 | rework | catalog installation (the destination check preceded copying and hashing the staged plugin; it moved beside the final swap) | fix `dc230a931`
  - 2026-11-27 | rework | (no review file; commit messages) report host and plugin worker: closed-profile authority had to be rechecked as the one-shot host loads, and plugin task ownership after the send approval | fix `5c802f203`, `6158063bc`
  - 2026-12-06 | rework | (no review file; commit messages `8a3a29c70`, `cafde5647`) Core v5 adapter: `attachment.file` kept a download for a bot that went away (CS-02); a plugin read that settled after `stop()` still emitted `plugins.updated`/`doctor.updated`; a bot removed while Core v5 took its workers' change kept a local choice (F1) | fix `8a3a29c70`, `cafde5647`, merge `87425660d`, `e9ecd1b07`
  - 2026-12-07 | rework | (no review file; commit message `5ad8f12cc`, Phase 3 review fixes) `refreshRoutines` and `loadAll` did not check the machine generation after their reads, so a read of the old machine that landed after a switch showed its routines on the new machine; a removed machine's tunnel stayed open | fix `5ad8f12cc`, merge `7691d0aec`
  - 2026-12-07 | rework | (no review file; commit message `04cbd7af6`, `html_render` review fixes) Core v5 adapter `history()` drew a page after its two `await`s (the snapshot and the document reads) without checking that the bot's track was still the same (CS-02) | fix `04cbd7af6`, merge `5f9ce1951`
  - 2026-12-08 | rework | (no review file; `.bot/archive/2026-12.md` lines 15008–15009) third-party plugins in the v5 adapter: disable and remove were refused once a plugin was approved, and after its content changed the old process kept running | fix `eb4b65991`, merge `bb6f85d5d`

## L-009 · A check that errors, or meets a missing value, refuses
- Rule: a check that throws, a null, unknown or missing value, a missing config, a timeout or a failed send refuses
  (403 / denied / corrupt), never 500, "allowed", or a silently skipped check. Required inputs to a check are
  required parameters.
- Why: a corrupt row gave 500 instead of 403; a missing `dataDir` silently turned the data-folder check off; a chunk
  before the grant was accepted; a failed send was ignored and chunks still flowed.
- Tags: grant, fs, wire
- Status: proposed → CS-12 (days 7: 2026-11-15, 2026-11-16, 2026-11-25, 2026-11-27, 2026-12-04, 2026-12-07, 2026-12-14)
- Evidence:
  - 2026-11-15 | thin-check | `M5-17-review.md` L1 (a corrupt row or reader failure gives 500 / `gone{offline}`) | fix `da729e90`
  - 2026-11-15 | thin-check | `M5-06a-review.md` item 2 (`isDeniedPath` fails open) | fix `de449fb7`, merge `49a5cd51`
  - 2026-11-15 | rework | `M5-06a-followup-review.md` F2 F3 (after that follow-up, a missing `dataDir` still turned the check off, and `dataDir` was optional) | fix `c9322e83`
  - 2026-11-15 | thin-check | `M5-07b-review.md` R4 (a chunk before `fetch.grant` is accepted) | fix `3ed7e622`
  - 2026-11-15 | thin-check | `M5-07a-review.md` H3 (a `false` from `sendWire` ignored, chunks still flow) | fix `86f6347f`
  - 2026-11-16 | thin-check | `M7-12a-review.md` F2 (found at the re-check of the F1 fix: a `local` command whose origin was not `desktop` returned early, before the machine-only refusal) | fix `0d7388d9`, merge `37e263db`
  - 2026-11-16 | thin-check | `M7-08-review.md` (a refused `botling.chat` in direct mode left the chat column instead of drawing the fallback) | fix `98e63e3d`
  - 2026-11-25 | rework | native Claude dispatch (fresh sessions passed the ready check after setup without a confirmed session ID; turn output and dispatch now require confirmation) | fix `d42f1f6e7`
  - 2026-11-27 | rework | (no review file; commit messages) external report enablement: a damaged enablement record had to fail closed instead of passing | fix `bd9033cef`
  - 2026-12-04 | thin-check | `.bot/artifacts/workflow-6CCC257A-107F-8C2A-82F5-F7A346367914/s2-review-report.md` F1 (the mobile card-scope check looked up app callbacks on the partner head, but the callbacks are registered on the primary, so the empty map gave `reply` instead of a refusal; the fix refuses when the stored card payload is missing, unreadable or not exact) | fix `3e1f7cdcf` (branch `b4d/s2-core-mobile`, integration branch `1c824a168`, not on main)
  - 2026-12-07 | rework | (no review file; commit message and diff `04cbd7af6`, review before merge) the `html_render` offline-policy check ignored directives it did not know and `-src-elem`/`-src-attr` forms, and accepted `&` entities and a second comma-separated policy; the card's message listener did not refuse a frame with no window. Read from the diff; no reachable exploit was shown | fix `04cbd7af6`, merge `5f9ce1951`
  - 2026-12-14 | rework | (no review file; `.bot/archive/2026-12.md` line 23011) plugin host load retry review: grants were checked again before a retry, but when that check itself errored the retry went ahead, so a plugin whose grant was revoked could be loaded; no test covered it | fixes `a952c31ef`, `bee50f61b`, merge `ace429886`

## L-010 · Every guard has a test that fails when the guard is removed
- Rule: write a test that fails when each guard you added is removed; an assertion that passes either way is
  replaced. The implementing worker does NOT run the mutation check, only writes the tests and runs the related
  test files (at most 2 `remote-test.sh` runs, no `--typecheck`). The reviewer runs the mutation check once, as one batch (see "Mutation check at review" below).
- Why: the mutation check kept finding guards whose removal no test noticed, and one assertion that was vacuous.
  Since 2026-11-16 (user decision) the check moves from every worker to the review: each mutant was its own commit
  and its own queued remote-test run, and queueing for the Linux test host took 39% of worker time.
- Mutation check at review: one `remote-test.sh` connection, one worktree on the host. `remote-test.sh` has no batch
  mode yet, so pass it one script (as the command to run on the host, or a small `mutate.sh` committed once with the
  review) that, for each mutant in turn, patches the file (`sed` or `git apply mutant-N.patch`), runs vitest on the
  related test files only, records pass/fail, then restores with `git checkout -- <file>`. The review's whole budget is this one connection: related tests and the mutation batch together. No commit and no separate
  queue entry per mutant. A mutant whose tests still pass is a finding (a guard no test protects).
- Tags: test
- Status: promoted → CS-03 (days 23: 2026-11-15, 2026-11-16, 2026-11-17, 2026-11-18, 2026-11-20, 2026-11-21, 2026-11-22, 2026-11-23, 2026-11-27, 2026-11-30, 2026-12-01, 2026-12-02, 2026-12-04, 2026-12-05, 2026-12-06, 2026-12-07, 2026-12-08, 2026-12-09, 2026-12-10, 2026-12-11, 2026-12-12, 2026-12-14, 2026-12-15; seen on 19 more days after promotion (2026-11-20, 2026-11-21, 2026-11-22, 2026-11-23, 2026-11-27, 2026-11-30, 2026-12-01, 2026-12-02, 2026-12-04, 2026-12-05, 2026-12-06, 2026-12-07, 2026-12-08, 2026-12-09, 2026-12-10, 2026-12-11, 2026-12-12, 2026-12-14, 2026-12-15); mechanical guard proposed in the 2026-11-22 report, the coordinator has not decided yet); policy updated 2026-11-26: CS-03 narrowed to security/permission/file-write/persistence/protocol boundaries (UI/CSS/prompts/docs/non-security plugins exempt)
- Evidence:
  - 2026-11-15 | thin-check | `M5-07b-review.md` F2 (nine guards survive mutation, the wrong-peer guard included) | tests in `3ed7e622`
  - 2026-11-15 | thin-check | `M5-15-review.md` F3 (mutants M1 and M9 survive; test 5's assertion is vacuous) | fix `912d34c5`
  - 2026-11-15 | thin-check | `M5-18a-review.md` F5 (7 of 12 mutants survive the branch's tests, "the check throws → allowed" among them; with the fix 4 redundant guards still survive) | fix `1e4f4f30`
  - 2026-11-15 | thin-check | `M5-14d-review.md` F2 (`catch` → `write`, fail open, survives) | fix `6887f7cc`
  - 2026-11-15 | thin-check | `M5-04c-review.md` N1 (mutant M9 survives) | fix in merge `4685c93a`
  - 2026-11-16 | thin-check | `install-check-review.md` F3 F4 (16 mutants, 1 survived: `sameLabel` without the dirty compare; two branch guards had no test) | fix `550044ac`
  - 2026-11-17 | thin-check | `v3-pin-area-review.md` R2 (44 mutants, 6 survived, among them the `pin-say` rate limit and `fit()` dropping an open question; one test was empty), `pin-routing-review.md` S6 (7 guards, no test), `pin-sorter-after-review.md` F4 (35 mutants, 6 survived, among them "timeout does not kill the child"), `pin-copy-review.md` F1b (K3) | fixes `f1be2ca4`, `bb09b9de`, `e9d3556f`, `a4d7316d`
  - 2026-11-17 | thin-check | `claude-models-open-review.md` S4 (blur, Esc and head custom guards survived), and later review batches (blank list entry, Maintainer's count, `launchSettings`; `lastModelAt` reset) | fixes `9ece868f`, `4608e116`, `5f942d0b`, `a9389904`
  - 2026-11-18 | thin-check | (no review files; commit messages) review batches left mutants alive on `pickUp` (M5), the results-list wording (M7 M9), the make-pinnable JSON (M8), the notice's own `try` (M12), the head-turn guard, the report box's pictures, `sameLine` and the seventh summary row, the isFile check of the shot folder, a Monitor past the cap held for an instant (M6), the all-twelve-options ticks; one probe was written but not run (`c5a72320`, budget spent) | fixes `a25910f0`, `8026faae`, `ae878513`, `333e6a10`, `4a8d31fc`, `db83159e`, `87d26953`, `fed92518`, `4b772b0c`, `a9e76a6e`, `c5a72320`
  - 2026-11-18 | thin-check | (no review file; commit messages) the release gate's command line, its workflow steps, the publish asset check and `package.mjs`'s version guard had no test until the review's mutation check found them unprotected; the platform guard and the repaired helper's mode of the agy helper likewise | fix `bc52f156e`, `095f033fb`
  - 2026-11-20 | thin-check | (no review file; commit messages) review rounds again found guards no test protected: M4 cards-only wiring and prompt bench (CS-03/L-010 gaps), M5 B-2 surviving mutants, M6 "L-010 test gaps", M7 "13 surviving mutants", and the lazy card frames review (older answer after a newer page, note after a new page on a loaded frame, one load listener, add-only touch) | fixes `4548867b4`, `02b35ea1f`, `069224cb4`, `7c736c7a6`, `19989e316`, merge `aa603388a`
  - 2026-11-21 | thin-check | (no review file; commit messages) review batches again left mutants alive: compact chrome 10 of 63 survived (B3, B7, C4, C11, A8-A13, S3), compact chat and card-grid survivors needed probe commits, the long-output sentence had no test (VW1), and the rail-foot test's stylesheet reader skipped adjacent rules so its assertion could not fail; the chrome probes were "written by reading the code; not run" | probes `e9b692e80`, `42887b780`, `fc45371f5`, `a4d70be35`, `967dfcf12`
  - 2026-11-22 | thin-check | (no review file; commit messages) review batches again left mutants alive: notes board 6 of 51 (hidden child, rename redraw, byline speed, question height cap, avatar, row gap), board-summary 2 real survivors of 65 (G11, H7; 11 of 13 equivalent) and unprotected guards, board-manual-summary 15 of 92 survivors; the board-adjust container, at-name-match (E4) and board-manual-summary (B2) needed probes, some "not run, budget spent" | probes `a328b6869`, `55da2e0b3`, `a494cab8e`, `d17963dbd`, `f20bf8605`, `c87ccf11c`, `5e31cbddb`, merges `763a660c3`, `c46544e70`, `5891db974`
  - 2026-11-23 | thin-check | (no review file; commit messages) the /discuss review found the P5 survivor (`saveProjectRow` keeps `ephemeral` on a sub row only) and survivors in the survivor-probe round; the chart-fold CSS had mutants alive (clip rule without `:not(.charts-hidden)`, the `::after` rule removed or losing its `:not`) | `b662a0e78`, `f169ee039`, `5596a199a`, merges `0fd6c1a6d`, `1b08bf993`
  - 2026-11-23 | thin-check | (no review file; commit messages) checkpoint-msg review: 6 of 29 mutants survived the implementer's tests (Q2 Q3 K2 K4 N1 N5: null and number kinds, the 40-character cut, the arguments hint) and agy-worker-full review: 2 of 43 survived (C2 head exclusion only for `worker:false`, C6 default spec writers); each was killed only by a review probe | probes `92c071b66`, `d1a96927b`, merges `81ddfa59f`, `68b8504bf`
  - 2026-11-27 | thin-check | (no review file; `.bot/remote-test-logs/20261127-112816-4418-b76d1e00.log` lines 22, 49, 54–55) slim2-charac trimmed overlapping tests and the review's mutation batch (35 mutants, 3 survived) found F3 (fe-link gap threshold off by one) and O3 (a send does not reach the port), which the removed tests had killed; both were restored as assertions. V4 (envelope always has a `via` key) also survived the batch's tests; this run and the fix commit do not record what was done about it (the old assertions looked at the JSON-serialized frame, where `via: undefined` is omitted) | fix `87ec36772`, merge `a8a966301`
  - 2026-11-27 | thin-check | (no review file; commit message) `d068ac4a1` restored the Antigravity "insert not delivered" withdraw assertion that the trimmed tests had been the only ones to make; it was committed before the batch above and is listed separately (mutant W1 in that batch was killed) | fix `d068ac4a1`
  - 2026-11-30 | thin-check | (no review file) `.bot/remote-test-logs/20261130-011149-82269-239f8ad6.log` (report-free review batch on main commit `87e16dec0`: 24 mutants, 10 survived: B1, B3, B13, B14, B17, C3, C4, C5, C6, C7); `bab05cab9` names probes for B3, B13, B14, B17, C5, C6, C7 only; B1, C3 and C4 are not named in that message and no later run was found | fix `bab05cab9`, merge `26702c950`
  - 2026-11-30 | thin-check | (no review file) `.bot/remote-test-logs/20261130-015502-57180-167d0b5b.log` (report skill gate batch: 11 mutants; R9 source not pinned to a 40-hex commit and R11 official-prefix check not required survived; the other survivors in the run are labelled equivalent by the batch itself); the recheck `.bot/remote-test-logs/20261130-021405-76513-ad9f52fe.log` killed R9 and R11 (plugin-report-skill-gate.test.ts) | fixes `218e02abd`, `736532a22`, merge `bdbf45a50`
  - 2026-11-30 | thin-check | (no review file) `.bot/remote-test-logs/20261130-044309-63060-3ef18e62.log` line 35 (Phase B probe: mutant "handover forgets seen" survived the cross-head catch-up tests); the fix names a handover test that keeps the previous engine as a peer | fix `2cc3b9bdb`, merge `d587040c9` (that the fix kills the mutant: not rerun here)
  - 2026-11-30 | thin-check | (no review file) `.bot/remote-test-logs/20261130-044416-64837-65cd0150.log` lines 37, 42, 53–54 (built-in hot update review batch: 21 mutants, 3 survived: M05 payload link/special-file refusal removed, M10 shipped folder name must equal manifest name removed, M21 guideLink same-target shortcut inverted); no later commit on the branch adds a probe for them | no fix found, merge `0f0c97219`
  - 2026-11-30 | thin-check | (no review file) `.bot/remote-test-logs-review/20261130-043947-58233-d07f9568.log` (`app_read` workspace read review batch for the Codex coordinator, on main commit `7a7f9f605`: 49 mutants, 29 survived, among them R11 pre/post-open inode compare removed, R12 `stillAtTarget` after open removed, R14 `O_NOFOLLOW` removed, R09/R10 `nlink` checks, R13, R15a–c, R17, R18, R21 growth check, R32–R37, T02, T03, T05, H02); the follow-up commit `94d045e31` (04:44:09, "Close app_read denylist gaps and cover workspace guards", touches `codex.test.ts`) came 5 minutes later; no log reruns the batch, so whether R11, R12, R14 or the others are killed is not verified | follow-up `94d045e31`, merge `59bf81672` (survivors: not verified)
  - 2026-11-30 | thin-check | (no review file) `.bot/remote-test-logs/20261130-225232-66900-02057e30.log` (report chart SVG and Plotly review batch on main commit `508583cea`: 56 distinct mutants, 25 survived, among them C1 foreignObject kept, C14 text `<` not escaped, B2 TOCTOU recheck off, B6 `O_NOFOLLOW` off, R4 no render deadline); fix `24b01df7c` adds tests to `report-chart-svg.test.ts` and `report-plotly.test.ts` 20 minutes later; no log reruns those mutants | fix `24b01df7c` (kill of the survivors: not verified), merge `00373d313`
  - 2026-12-01 | thin-check | (no review file) `.bot/remote-test-logs/20261201-012429-98015-ea96ad45.log` (workflow wire review batch on main commit `3e93c8739`: 47 mutants, 31 survived: w10–w23, w26, w27, s02–s11, c01–c03, p01, p02); the rerun `.bot/remote-test-logs/20261201-013557-18083-0a7ef118.log` on `0bd6b4681` killed 29 of its 30 listed mutants, `w12` (idle keys unchecked) was reported NOT APPLIED and left the batch test failing, `w10` is not in the rerun list; merge `d1c2caafb` followed two minutes later | fix `0bd6b4681`, merge `d1c2caafb` (w10, w12: not verified)
  - 2026-12-01 | thin-check | (no review file) `.bot/remote-test-logs/20261201-013721-22335-979464ed.log` (chat diagram review batch on main commit `5bf123c9e`: 53 mutants, 33 survived, among them D2 null senderFrame accepted, M1 main handler without the sender guard, F1 ChatFrame skips id/source check, WB5 renderer result not validated in web); the recheck `.bot/remote-test-logs/20261201-015153-65857-90ef5ff5.log` ran on `592358f92` (not on main, one line different from `fc784c1ec`) and ended "verdict: 31/34 killed": D2, M1 and M2 (the sender-guard mutants) were NOT KILLED by `registers the IPC handler and renders only for the registered shell main frame` | fix `fc784c1ec`, merge `b3f8839dc` (D2, M1, M2 still not killed in the recheck; no later run found)
  - 2026-12-01 | thin-check | (no review file) `.bot/remote-test-logs/20261201-024041-67180-23d64f38.log` (inline workflow retry batch on a trial merge of `ba3a36020` into `50f9c4be9`: 35 mutants, 10 survived, among them M02 approval callback ignores service closed, M03 ignores a card no longer pending, M08 inlineEntry accepts workflow-review records); main took `87e1bbee4` and `5b0344dc0` afterwards, and no later run shows M02, M03 or M08 killed | merge `87e1bbee4` (survivors: not verified)
  - 2026-12-01 | thin-check | `.bot/artifacts/arch-review/progress/C8-review.md` SQ4 SQ5 (FIX FIRST: the `openDb` default timeout and the `readOnly` hand-over to `openRaw` had no test; 2 of 34 mutants survived, ND4 only a probe) | fix `b0772f834` (test commit on main, reviewed text only: that it kills SQ4/SQ5 was not rerun), merge `109d7584f`
  - 2026-12-01 | thin-check | `.bot/artifacts/arch-review/progress/C16-review.md` M1a M1b M3a M3b M3c M4c M4d M5d (moved file-serving guards: of 19 mutants, 5 had no killer in the author's tests and 3 only the flaky range case; the guards pre-date the move, so the review did not mark it FIX FIRST) | fixes `f227b5e17`, `540401951`, merge `d75a07889` (b4d/C16p, 2026-12-02; both fixes sit on that branch)
  - 2026-12-01 | thin-check | `.bot/artifacts/arch-review/progress/F6b-review.md` b2 b3b b3c b4 b4c s4 s5 s7 (FIX FIRST: 8 of 19 mutants survived on bundle cap, ref format and shell quota guards; run 2 killed all 8, 27 of 29 killed, the 2 survivors equivalent) | fix `56f9e9bd4`, merge `633e15ad3` (both on main; the merge into `botling4/integration` came 3 minutes after the review)
  - 2026-12-01 | thin-check | `.bot/artifacts/arch-review/progress/R1-review.md` M4 T5 W3 (PASS with minor notes: release tag start anchor and the publish job's `TRACK:` line unprotected, 2 of 23 node mutants; V5 V6 survived of 11 vitest mutants, V5 judged equivalent) | merge `818f65b0e` on main; no fix commit for T5, W3, V6 found in the window (not verified further)
  - 2026-12-01 | thin-check | `.bot/remote-test-logs-review/20261201-181640-55579-f55e0540.log` and `20261201-182620-69795-08a495bc.log` (workflow-codex-mcp review batches on `4e32a20fa` and `69a8b7614`: 14 of 44 and 5 of 24 mutants survived; C4 W1–W5 E2 E3 E5 X6 L5 are not marked equivalent in the log, L5b A2 U1 U2 likewise) | fix `69a8b7614`, merge `047677d70` (that it kills the first batch's survivors: not rerun)
  - 2026-12-01 | thin-check | `.bot/artifacts/workflow-persist-review/batch.out` (run on `daff1ba8f`: 25 distinct mutants survived, 34 killed; each result is printed twice) and `round2/batch.out` (run on `1f956db20`: 21 distinct survived, 45 killed); round 2 still shows survivors such as L7 L8 S7 S1c C4 C5 F2 after the first fix | fixes `57c072a5a`, `75da9e54c` (on main; whether they kill the round 2 survivors is not verified)
  - 2026-12-02 | thin-check | `.bot/artifacts/arch-review/progress/P12-review-probes/batch-output.txt` and `.bot/artifacts/arch-review/progress/P12.md` lines 18, 24, 103 (manifest reader review batch on the b4d/P12 branch: 71 killed, 6 survived, among them M06 M20 C26 C33 C34 not marked equivalent; the author's fix round recheck killed 36 of 39 selected mutants, and C05 diagnostic field name and C38 duplicate tile id guard still survived, C27 equivalent; `87f0c3fde` was reported unverified by a related run because the run budget ran out; the startup harness SIGTERM error during warm-up is unresolved and is not claimed fixed) | fix `3df023cf7`, merge `ba2baf57f`
  - 2026-12-02 | thin-check | `.bot/remote-test-logs-review/20261202-013144-8111-ccfedfe3.log` (C20a atomic-file review batch on `25e7b43b2`: 13 of 27 survived, among them M01 O_NOFOLLOW, M07 path/opened identity, M08 regular-file check, M09 quarantine; the first batch run `20261202-013100-5787-1e5daabf.log` was a harness failure and is not counted) | merge `555f9badc`; no fix commit named in the logs (not verified)
  - 2026-12-02 | thin-check | `.bot/remote-test-logs-review/20261202-014650-64857-f711904a.log` (C20t review: M01 M07 M09 survived the branch's tests and the review probes killed them; the log's probe baseline also had one failing probe) | fix `74b6b46bf` (subject match only), merge `656b70915`
  - 2026-12-02 | thin-check | `.bot/remote-test-logs-review/20261202-015527-762-6592d547.log` (C24d review: S4-hash-nullable, S5-version-nullable and B5-no-snapshot survived related tests and probes) | fix `5502e7967` (subject match only), merge `e81206318`
  - 2026-12-02 | thin-check | `.bot/artifacts/arch-review/progress/F8-review-probes/lint-mutants-mac.txt` and `F8-fix.md` (F8 main-process wiring guards: 12 of 15 wiring mutants survived the lint check (M15 later judged equivalent), among them M1 hardener no-op, M5 core never started, M11 to M14 single-instance lock, shell storage ipc, scheme registration and secure scheme moved or dropped; the fix added three `main-wiring` lint keys and, in the fix round, 13 of 15 were caught by lint, 1 by tests) | fix `13e73b831`, merge `c103d4060`
  - 2026-12-02 | thin-check | `.bot/artifacts/arch-review/progress/P3-0.md` (R10 owner-not-passed and R12 owner-not-routed survived the related tests of the plugin API table; W05, a generated method present only on the prototype, had no test) and `P11.md` (M02 pushed-folder hash error accepted, M08 truthy Developer mode, M14 stamp symlink, M17 to M19 nested link and FIFO, M23 symlinked overrides root, M25 unreadable shipped manifest: survived or were killed only by review probes) | fix `854f7b5ce` (22 of 22 replay edits killed, 0 survived) and `9649e1e35` (8 of 8 killed)
  - 2026-12-04 | thin-check | `.bot/artifacts/workflow-6CCC257A-107F-8C2A-82F5-F7A346367914/s1-review-report.md` F5 (53 mutants on the canonical-chat persistence boundary: 33 survived, 31 of them listed as non-equivalent FIX FIRST guards; after the fix round 29 of the 31 were killed and M44 and M45 were shown equivalent, `s1-fix-r1-summary.md`, `s1-rereview-r1-report.md` §3) | fix `9ea9df2f9` (branch `b4d/s1-messages-truth`, integration branch `1c824a168`, not on main)
  - 2026-12-04 | thin-check | `.bot/artifacts/workflow-6CCC257A-107F-8C2A-82F5-F7A346367914/s2-rereview-r1-report.md` §3 (static prediction only, no mutant was run in S2: 33 of 72 mutants predicted to survive, among them no HTTP-level test for a partner `cardPicks` card and a full-text test that could not kill C01; the 94-mutant replay was first run by `s3-review-report.md` §1: 86 of 86 non-equivalent killed) | fix `da5ad8669` (branch `b4d/s2-core-mobile`, integration branch `1c824a168`, not on main)
  - 2026-12-04 | thin-check | `.bot/artifacts/workflow-6CCC257A-107F-8C2A-82F5-F7A346367914/s3-review-report.md` §1 (41 boundary mutants on built-in override, revision, path and symlink guards: 21 killed, 6 equivalent, 14 survived; the first re-review `s3-rereview-r1-report.md` §3 found all 14 killed by the new tests) | fix `c89a3aedd` (branch `b4d/s3-plugin-host`, integration branch `1c824a168`, not on main)
  - 2026-12-05 | thin-check | (no review file; coordinator archive `.bot/archive/2026-12.md` lines 11052–11056, Claude Sonnet review of 20:55, P1-3) core-v5 Phase 1: 17 of 25 mutants killed; six boundary probes were missing (a failed `stop()` locking the queue, a `0755` directory refused, SSE short-lived JWT expiry, a wrong actor or version on an approval replay giving 409, a duplicate `sub` start refused) | fix `36f1065c3` (on main; that it kills the survivors was not re-run)
  - 2026-12-05 | thin-check | (no review file; archive line 11084, review of 21:27) core-v5 Phase 2A: four CS-03 boundary probes missing | fix `e6727ba24` (on main)
  - 2026-12-05 | thin-check | (no review file; archive lines 11234–11242, review of 22:59, blocker 2) cutover M1: the new run-time checks in `desktop/src/main-v3/pilot/socket.ts` (`#isSocket()` re-check, snapshot `project.id` mismatch, non-JSON/SSE content type, 8 MiB / 64 KiB limits, `changed.max(128)`) had no unit tests; the fix round's two JSON HTTP probes first asserted 502 where Node answered 503 (aborted event) and failed on the host | fix `c18ee5813` (on main; remote log `20261205-230647-75459-c18ee581.log` passes, 6 files)
  - 2026-12-05 | thin-check | (no review file; archive lines 11297–11306, review of 23:37) cutover M2: six CS-03 / CS-15 test gaps (undeclared slot command 404, cross-slot `frameRef` 404, cross-project attachment 404, cross-project cancel of a queued turn, `session.stop()` reject blocking the project, `privateFiles` and `saveFrameRecord` bounds) | fix `7e6f32a6d` (on main)
  - 2026-12-06 | thin-check | (no review file; archive lines 11392–11394, review of 01:10; `.bot/artifacts/core-v5-m1-m3-cutover-status-report.html` lines 712–719 repeat it) cutover M3: five CS-03 mutants survived (`c1b` existing socket uid in `listen.ts`, `d13` remote plain file not a socket, `d14` remote directory uid mismatch, `d27` `removeSocket` must not delete a plain file, `d28` directory swapped before reconnect) | fix `346a0d660` (on main; archive line 11406 says the five probes kill them, not re-run here)
  - 2026-12-06 | thin-check | (no review file; archive lines 12020–12022, review of 02:32, blocker B1) core-v5 Phase A: 10 non-equivalent mutants survived (R1, R11, R14, R15, H4, H12, H13, H18, H25, H26); the reviewer wrote probes that kill 10 of 10 | fix `29c6dde7e` (on main; that this commit carries those probes is read from its test diff `host-primitives.test.ts` +137 and `routines.test.ts` +67, not re-run)
  - 2026-12-06 | thin-check | (no review file; commit messages `8a3a29c70`, `cafde5647`) Core v5 adapter: the socket's five local-only inputs and the SSH upload refusal (403), the file cache's folder and copy checks, the `bot-jobs.json` prototype-key, id and 4,000-character guards, and the stop-then-silent rule had no tests that fail without the guard; the review fixes added them | fix `8a3a29c70`, `cafde5647`
  - 2026-12-06 | thin-check | (no review file; coordinator archive `.bot/archive/2026-12.md`, Claude Sonnet reviews) Phase B (lines 12208–12220): 28 CS-03 mutant probes missing; Phase C (12244–12250) B2: six response-scope guards in `pilot/surfaces.ts` had no negative 502 test; multi-machine pool (12520–12527): four test gaps; system bots (12754–12763): five surviving mutants `m09`–`m12`, `m16`; settings and rings (12955–12964): two probes; the commit messages of the review fixes (`8a3a29c70`, `cafde5647`) name the missing tests of Phase 2A and 2C | fix `b7412f8ee`, `7ea223dd8`, `e6950bf66`, `2695fab20`, `fca1d2230`, merge `c82c60d42`, `11fa11600`
  - 2026-12-06 | thin-check | (no review file; archive lines 13468–13475 and 13531) cutover polish: three CS-03 mutants survived (`socket.ts:128`, `socket.ts:138`, `overrides.ts:96`); Wave 0A: no test for a plugin worker forced to `'ask'` in a `full` project, none for the 404 of `PATCH /api/bots/:id` and a worker cancel | fix `35ac9c517` and `fb6ece249`, no separate merge identified
  - 2026-12-07 | thin-check | (no review file; commit message `4baf9846e`) Phase 4 web parts: the CS-03 boundaries of the v3 web file route (an undeclared stylesheet beside a declared one, fonts outside the stylesheet's folder or in a sibling-prefix folder, a folder and a FIFO target, `.`, `./` and an over-long path, a mismatched frame `plugins.command` name, extra fields on routines calls) had no tests until the review fix | fix `4baf9846e`, merge `927c56147`
  - 2026-12-07 | thin-check | (no review file; coordinator archive `.bot/archive/2026-12.md`, the `v5-adapter` hand-off of 19:48 and report of 20:17) the `html_render` bridge is a sandbox boundary and its hand-off asked for a CS-03 mutation batch at review; the six remote logs of the window hold no mutation run and the report names none. The review fix added tests marked CS-03, not shown to fail without their guards | fix `04cbd7af6`, merge `5f9ce1951`
  - 2026-12-08 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 14385, 14443–14449, 14485, 14525, 14590, 15012; `.bot/artifacts/v5-cutover/review-watches/mut-core/summary.md`, `mut-probe/summary.md`) first reviews of the six v5 gap branches: 22 plugin-host guards, 33 non-equivalent of 51 Board mutants, 37 of 49 Note, 48 of 64 sub-bot and 28 of 61 third-party mutants survived; the watch review listed 3 unguarded checks, its original core run had 5 of 24 mutants survive, and with the follow-up probes on those 5 only `pending-strict` survived | fixes `48d6a8b6e`, `4dac3f93c`, `b6aee6ef9`, `45a4b73c1`, `4435b21ea`, `eb4b65991`, merges `57c6aa5d8`, `bb6f85d5d`
  - 2026-12-08 | thin-check | (no review file; `.bot/archive/2026-12.md` line 14719) the Board test for clearing a previous app's card commands used a command that ended by itself, so it passed with the clean-up broken | fix `1f8ae58c0`, merge `57c6aa5d8`
  - 2026-12-09 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 15845, 16042) tab bots: over ten permission checks had no test; the host log `.bot/remote-test-logs/20261209-021628-16543-1c453686.log` has 31 raw `VERDICT` entries: 18 killed, 10 survived on the related files left after the red ones were excluded, 3 not evaluated; the coordinator's report (line 16042) counts 30: 18 killed, 1 survived, 11 not evaluated. The two have different scopes and line 16042 gives no item mapping | fix `681112fd2`, `2eb76e7b3`, merge `9fb823c32`
  - 2026-12-10 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 16708, 16799; remote log `.bot/remote-test-logs/20261210-005621-74617-932c8452.log`) `html_render` review of `932c84523`: 28 of 45 mutants survived with the related tests passing, among them the whole tool authorization guard in `bot/head.ts` (worker, read-only, planning, closed turn), the binding of a document id to its message, the size and count caps and the removed-tag list; after the fix the coordinator reported 42 caught and 3 equivalent (read, not re-run) | fix `420fe8255` (on main)
  - 2026-12-10 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 20719, 20735) installer review of the updater race fix: 31 mutants, 20 caught, 8 important ones missed; the fix round reran 14 mutants and all were caught | fix `b0052efb5`, merge `5fc26b3da`
  - 2026-12-11 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 20957, 20973, 20995) tab arrangement review of `eb7a3130f`: 28 mutants, only 8 caught, 20 needed new tests; the fix round reran 20 mutants and all were caught | fix `c2a67ec9a`, `652fba3bd`, merge `3791ba9a6`
  - 2026-12-12 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 21777, 21797) research tickets review: the report sandbox had no test at all, and 11 mutants survived; the fix round caught all 11 | fix `e5888655e`, merge `2ba19432d`
  - 2026-12-10 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 19004, 19758, 19850) chart v2 review: the preview's protections (outside network, timeout, closing the process) had no test; bot switch lag review: 37 mutants, 28 survived (old-daemon compatibility, late data, restore from backup), and the fix round reported 25 mutants all caught | fixes `1ba306b0a`, `db35d8568`, `b478e7017`, `41f0796b5`
  - 2026-12-12 | thin-check | (no review file; `.bot/archive/2026-12.md` line 21864) worker report digest review (unmerged `bot/ticket-digest`, `b4d56a3ed`, `5d6099814`): 25 mutants, 17 survived, all about reports that must not be lost or sent twice | fix round `0001cbb44` (no review of it was found; branch not merged)
  - 2026-12-12 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 21891, 21910, 21953) worker report digest fix round: 28 mutants, 26 caught; checks for the 2 survivors were added but not re-run, the last commit had no typecheck, and the 3 re-run mutants of the final confirmation did not run because of an error in the check script | fix `57ef6c475`, merge `6c2fa0b22`
  - 2026-12-14 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 22587, 22603, 22607) ACP worker WAL cleanup review: the first mutation batch did not run; after the fix round 42 mutants, 41 caught. The survivor is an extra check just before a delete; the worker says an earlier check covers it (not checked independently, the coordinator accepted it) | fix `d7d49779c`, merge `0b453fc61`
  - 2026-12-14 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 22811, 22826) html_preview/html_render local-file review: 4 limit guards (hidden folders, hidden asset files, per-file size cap, total size cap) survived the mutation check, and a CSS scan could take about 10 s on odd input; the fix round did not rerun the mutants (the reviewer read the new tests against the old mutants) | fix `dbe5c1ecb`, merge `45e081ada`
  - 2026-12-14 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 23011, 23048, 23050) plugin host load retry review: the permission recheck that errors, a plugin list that changes during a retry, and the cached card's display had no test (the cached-card mutants of the first round never ran because the reviewer's path was wrong); the next round's 29 mutants were all caught | fixes `a952c31ef`, `bee50f61b`, `dc000cdbe`, merge `ace429886`
  - 2026-12-15 | thin-check | (no review file; `.bot/archive/2026-12.md` line 25637) graphic mode toggle review: 9 guards could be removed with the tests still green (a repeated toggle adding a divider, an ordinary divider taken over, a stored "false", the read-only, planning and harmless heads) | fix `a973194d9`, merge `aa135aa22`
  - 2026-12-15 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 25510, 25658) every-tab preview review: 13 boundary tests missing and no check for a wrong kit link; the fix round's 20 mutants did not count (see L-017) | fixes `ee504a354`, `acb0bea3f`, merge `aeb114b15`
  - 2026-12-15 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 25823, 25945) default worker review: 5 cases where taking the wiring out left the tests green, and the Codex receipt had no test (and was computed twice) | fix `199373982`, merge `355920348`
  - 2026-12-15 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 25970, 26014) research tickets in-place reply review: 9 boundary tests missing (duplicate ids, over the limit, a resend with other content); the fix round's 18 mutants: 17 caught, 1 judged harmless by the worker (not checked independently) | fix `0cf685490`, merge `20d562653`
  - 2026-12-15 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 26491, 26497) after-the-fact review of the report plugin removal (P1): no test showed that the blocklist for the removed plugin blocks only the exact name `botling.report`, so a similar name such as `botling.reporter` could be refused unseen | fix `519943d24`, merge `0764f7ea1`

## L-011 · Run both sides' related tests on the merged tree before merging, and sweep a cause across all tests
- Rule: before review, merge the base (main or the open batch) into the branch; the related tests of both sides
  run once on the merged tree, counted in the step's budget of 1–2 `remote-test.sh` runs (no `--typecheck`). The one
  full `--typecheck` run is the final confirmation after the merge into main, not an extra run per step. When a test breaks for a cause (a minted id, a new row kind, a new
  count), search every test for the same cause in the same fix.
- Why: parallel branches were green alone and broke together. After M5-04g (`ff352ce8`) changed how the main bot and
  Maintainer ids are made, tests on main failed; the first fix repaired two of them, five more with the same cause
  failed until a second fix, and a later merge (`be8be56b`) was blamed in the meantime.
- Tags: merge, test
- Status: promoted → CS-04 (days 25: 2026-11-15, 2026-11-16, 2026-11-17, 2026-11-18, 2026-11-19, 2026-11-20, 2026-11-21, 2026-11-22, 2026-11-23, 2026-11-24, 2026-11-26, 2026-11-27, 2026-11-28, 2026-11-30, 2026-12-01, 2026-12-02, 2026-12-04, 2026-12-05, 2026-12-07, 2026-12-08, 2026-12-09, 2026-12-10, 2026-12-11, 2026-12-12, 2026-12-15; mechanical guard proposed in the 2026-11-19 report, the coordinator has not decided yet); policy updated 2026-11-26: mechanical check:lines gate retired and top brittle hash/count assertions converted to semantic checks
- Evidence:
  - 2026-11-15 | bad-merge | `fix-main-tests-review.md` (tests failing on main since M5-04g `ff352ce8` and M5-13a) | fix `8f296801`, merge `5159a781`
  - 2026-11-15 | bad-merge | (no review file; commit message) five more botlingd tests failing on main since `ff352ce8`, first blamed on M5-18a `be8be56b` | fix `fad57516`, merge `4dbe4909`
  - 2026-11-15 | thin-check | `M5-14a-review.md` F2 (`server-intents.test.ts` intent count broken by the change) | fix `9b599a05`
  - 2026-11-15 | thin-check | `M5-18a-review.md` F6 F7 (five-file textual and semantic overlap with M5-14d; failures already on main) | merge `8785ba3f`
  - 2026-11-16 | bad-merge | (no review file; chat of the merge queue) main went red after the M7-S30b merge `c709bdee`: a test's `file:` URL allowlist still named the file the line had moved out of | fix `7b82e76d`
  - 2026-11-16 | bad-merge | (no review file; chat) four tests that read source text were red on main after the S01 and S32 splits, and a fifth (`plugin-server-part-grant`) was a timing test; none was run with the cards | merge `3dc7291a`
  - 2026-11-17 | rework | `v3-pin-area-review.md` R1 (the re-recorded `plugins-list` golden broke `renderer-plugin-feed` and `m7-surfaces-2x`, which read the same fixture; the sweep was repeated three more times for the same fixture) | fixes `f1be2ca4`, `38372154`, `d26e08bc`, `677c979e`, `26fda633`
  - 2026-11-18 | bad-merge | (no review file; commit messages) after the 3.2.0 merges: a duplicate import, a test using a setter the merge removed, tests red on main fixed in the release commit | fix `cad544ddc`, `cf28c65db`, `7a735034f`
  - 2026-11-19 | bad-merge | (no review file; commit message) `main.ts` shrank in `12896c576`, but the check-lines test kept the old line count and failed on every checkout (ubuntu CI) | fix `e3d583647`
  - 2026-11-20 | bad-merge | (no review file; commit messages) after the M3+M2 merges the `plugin-kernel-acceptance` test did not pin the three kernel goldens M2 re-recorded (found by the remote run's received values), and `card-recall-70` was merged with a re-recorded prompt matrix on the merged code | fix `ad48b7f54`, merge `d79040eb3`
  - 2026-11-20 | bad-merge | (no review file; commit messages) after the M5+M6+M7 merges typecheck errors and worker slot parity needed a fix commit; after the M8 merge strict TS errors in its unit tests and an agy runtime-gates test still on the old coordinator wording | fix `3d9c3b7dd`, `3eebc6447`, `797d463af`, merge `84787fd84`
  - 2026-11-21 | bad-merge | (no review file; commit messages) after the M8b merge the prompt matrix and the agentWiring fakes missed `v2.bot-skills` / `specialSkillsReady`; the mem-guard review fixed tests broken by main's drift (ScriptClient joins `res.part`, `head.test` follows M8's engine layer) | fix `45a6bd66a`, `aa2b06e5e`, merge `6edecd927`
  - 2026-11-22 | bad-merge | (no review file; commit messages) a test was stale since PR 2a (`claude-workers-core` expected the old worker prompt wording) | fix `2e5794e69`
  - 2026-11-22 | bad-merge | (no review file; commit messages) the sources changed but the tests that read them were not swept: the chat CSS snapshot hashes (`chat-css-split`, CS-04) for the board switch and the quick settings golden still had the Chat style row, and the callin conformance adapter counted the new receipt as a model notice | fixes `a494cab8e`, `3f5b4abc0`, `85f82e5ee`
  - 2026-11-23 | bad-merge | (no review file; commit message) the /discuss final confirmation after the merges found two stale assertions (a project bot's folder is made at head start; the wake message no longer carries a component list since `6f466bf39`) | fix `a9fa7c57a`, merges `1b08bf993`, `355f1a423`
  - 2026-11-24 | bad-merge | (no review file; remote-test logs `.bot/remote-test-logs/20261124-161548-54115-3026cc80.log`, `.bot/remote-test-logs/20261124-161756-58682-3026cc80.log`) `test:changed` on `3026cc80c` surfaced two test files still broken on main since `22a2529df` (merge `71d66e078`, 2026-11-21): `codex-session-characterization.test.ts` (3 tests pinned the old 3720/3708-char worker prompt after `v2-workers.ts` grew by 60 chars) and `parity-checklist.test.ts` (test 5 still expected `preview.src` on a linked artifacts report after `linkedCards` stopped setting `src`); still unfixed at `4dc683911`
  - 2026-11-26 | rework | the Kit manifest moved to the terminal-compat branch and commit in `e873c1ae4`; the chassis test still expected the earlier replay pin and needed a separate update | fix `5530ce490`
  - 2026-11-27 | bad-merge | (no review file; `.bot/remote-test-logs/20261127-113317-9208-a8a96630.log` lines 114 and 166) the run on merge `a8a966301` failed `app-routines-engines.test.ts` (the one-tool-for-three-coordinators byte-for-byte test); the test had to follow Claude's intentional description | fix `7c7e4fecf`, merge `55bb0e4d0`
  - 2026-11-28 | rework | (no review file; `.bot/remote-test-logs/20261128-171710-92032-f1966764.log`) the plugin API bump to 2.9 in `f1966764b` left `plugin-chat-link.test.ts` expecting "this Botling: 2.8"; the same cause was not swept across all tests | fix `bbfc00e1e`
  - 2026-11-28 | rework | (no review file; `.bot/remote-test-logs/20261128-180406-55705-fe6dd567.log` lines 4464–4465; the commits sit on `bot/nine-shipping-gate`, not main) The test run on `fe6dd5671` exposed a stale `MANAGED_TOOL_SIGNATURE` hash in `prompt-arch-sessions.test.ts`. The parent revision already had the same schema fixture and stale hash. The fix compares the signature directly with the reviewed Codex tool fixture. | fix `6d0fd1b89`
  - 2026-11-30 | bad-merge | (no review file; commit messages `87e16dec0`, `f66bc899f`, `b8397c2b2` and runs `.bot/remote-test-logs/20261130-005822-62098-a3b3fff0.log`, `20261130-013343-25093-26702c95.log`, `20261130-014052-34786-368f0b03.log`, `20261130-011149-82269-239f8ad6.log`) three tests were already red on main, each stale since a main commit of 2026-11-27 that changed what it reads and did not sweep it: `prompt-arch-sessions` (`MANAGED_TOOL_SIGNATURE` pin after `63c428dcb`; red in the pre-merge run `a3b3fff0d`), `settings-plugin-cycles` (still subtracted 12 core pages after `068a417da`; red in `239f8ad6`), `botlingd-start-order` (stale since `a3b968bbb`; red in the runs on merges `26702c950` and `368f0b037`) | fixes `87e16dec0`, `f66bc899f`, `b8397c2b2`, merges `26702c950`, `368f0b037`
  - 2026-11-30 | rework | (no review file) `.bot/remote-test-logs/20261130-235052-71249-6c307372.log` lines 60–75: after `main` was merged into `bot/inline-charts` the `plugin-kernel-goldens` contribution golden lacked the `botling.orchestration` agent entry that the other side added | fix `ea1c662e1`, merge `3761e8651`
  - 2026-12-01 | bad-merge | (no review file) `.bot/remote-test-logs/20261201-192847-64969-17af1a5f.log` lines 124–150 (merge `17af1a5f4` of `bot/b4-fix-merge` on main: `codex.test.ts` "stop interrupts workers" got no `turn/interrupt` after the quit-cleanup change; the rerun on `109617764` passed, `20261201-193209-71035-10961776.log` line 42) | fix `221574ef1`, merge `109617764`
  - 2026-12-02 | bad-merge | (no review file) `.bot/remote-test-logs/20261202-015700-7708-c6f41674.log` lines 53–70 (main at `c6f416743`: `shell-hash-assets.test.ts` found six chart and report inputs of the merged figure-first reports (merge `218f2b8b6`) missing from the shell hash asset list) | fix `19bba7534`
  - 2026-12-02 | bad-merge | (no review file) `.bot/remote-test-logs/20261202-035851-21974-0e3584b6.log` (main at merge `0e3584b67` "Merge Workflow fork W1–W7", 03:58: 13 tests of `bot-split-characterization.test.ts` failed, 18 transcript differences, all extra `bot.updated` events that W7 emitted for a main bot when it saved a first session; `INTEGRATOR.md` lines 954–960 name it known red pending W7f) | fix `55005ba2f`, merge `3f97f2bd1` (same suite 23/23 afterwards, log `20261202-040609-43112-3f97f2bd.log`)
  - 2026-12-02 | bad-merge | (no review file) `.bot/remote-test-logs/20261202-042559-84472-c103d406.log` (Batch A final confirmation on main `c103d4060`, 04:25, `INTEGRATOR.md` lines 1020–1034: `plugin-manifest-golden.test.ts` and `row-loader.test.ts` failed after the Round 3 merges, and `startup-budget.test.ts` read 2193.24 ms against 2080 ms) | fix `2c8dfa35c` (manifest golden and row-loader wait; 41/41 in 3 files, `startup-budget` passed with `CI=1`, median base 2167.14 ms to fix 2173.66 ms, +0.30%), merge `c572ccbbf`; the absolute 2080 ms limit on that host was not verified
  - 2026-12-04 | rework | (no review file; commit messages, branch only, not red on main) `c267f6b47` added a plugin frame-capture command and left `plugin-commands-rescope.test.ts` counting 103 scopes with the old hash; a later commit re-recorded it as 104 | fix `2bbdea98a`
  - 2026-12-04 | rework | `.bot/artifacts/workflow-6CCC257A-107F-8C2A-82F5-F7A346367914/s3-impl-summary.md` lines 154–156 (the plugin-host branch moved Report and Note files into the shared SDK; its first related run on the Linux host had 1,062 passed and 11 failed: two Report fixtures lacked the standard manifest and guide, the manifest diagnostics golden of four plugins changed, and an M7 fixture lacked `chatPane()`; the second run passed 1,074 with 98 test files passed and 1 skipped; day already counted, stays 17) | failing revision `0d1f179e3` (a test-run revision on no branch), fix in `64196254c` (branch `b4d/s3-plugin-host`, integration branch `1c824a168`, not on main)
  - 2026-12-05 | rework | `.bot/remote-test-logs/20261205-225709-64731-3f2a8e22.log` (commit `3f2a8e223` added `pilot.cjs` to `desktop/build-preloads.mjs` and `src/preload/pilot.ts`; `preload-build.test.ts`'s temporary fixture had no `src/preload/pilot.ts`, so esbuild could not resolve it: 1 of 23 tests failed) and archive line 11234 (Claude Sonnet review of 22:59, blocker 1, CS-04, reproduced on the host); the same test's passing run is `20261205-230647-75459-c18ee581.log` | fix `c18ee5813` (on main; it changes `preload-build.test.ts` by 8 lines)
  - 2026-12-07 | bad-merge | (no review file) a jsdom test fix `92f49fbe9`, committed after the run on `04cbd7af6` failed (`.bot/remote-test-logs/20261207-201508-85756-04cbd7af.log`, 1 failed), was merged as `5f9ce1951`. No pre-merge run was found for 92f49fbe9. The post-merge run failed on the same test (`.bot/remote-test-logs/20261207-201546-86595-5f9ce195.log`, 75 passed, 1 failed: `window.close()` after the faked `contentWindow`). The second fix `4df3605c1` was merged as `b1bf889fa`. No post-merge run was found for b1bf889fa. | fix `4df3605c1`, merge `b1bf889fa` (not verified)
  - 2026-12-08 | bad-merge | (no review file; `.bot/archive/2026-12.md` lines 15027, 15063) the first confirmation after the five v5 branches were merged into main had 7 failures in test wording and timing | fix `8d93c0140`, merge `57c6aa5d8`
  - 2026-12-08 | rework | (no review file; `.bot/archive/2026-12.md` lines 14949–14951, 15483) starting Note with the app broke 7 older tests that counted launches; removing the hand-off limit left `agy-core.test.ts` using the removed limit card | fixes `29540e24b`, `90b81f8a0`
  - 2026-12-09 | bad-merge | (no review file; `.bot/archive/2026-12.md` lines 15993, 16011) main was already red: `file-link-rule.test.ts` (48 cases) still expected the link wording that `6f466bf39` replaced, and 2 cases of `app-regions.test.ts` had a fake store without `chatPane()` | fix `0f9cfc546`, merge `872762c3f`
  - 2026-12-09 | bad-merge | (no review file; `.bot/archive/2026-12.md` line 16064) the final confirmation after the three merges had 39 failures: four more App tests had the same fake store without `chatPane()` that `0f9cfc546` had fixed in one file | fix `57ea6a90e`, merge `9fb823c32`
  - 2026-12-10 | bad-merge | (no review file; `.bot/archive/2026-12.md` lines 16355, 16368) `maintainer.test.ts` was already failing on main: the chart skill commit `026e5e211` added another `--plugin-dir` argument to Maintainer's start and the test still read only the first one | fix `063734ae0` (on main)
  - 2026-12-10 | bad-merge | (no review file; `.bot/archive/2026-12.md` line 16836) `npm run lint` on main exceeds two migration baselines (`validation-typeof` 665 to 668, `legacy-command-path` 45 to 46), reported by the `932c84523` review as reproduced on base `063734ae0`; the commit that pushed them over was not traced | no fix found
  - 2026-12-11 | bad-merge | (no review file; `.bot/archive/2026-12.md` lines 20957, 21402) the tab arrangement review and the permission-fix final confirmation both found failures already on main (37 and 9 tests, same messages on main before the change); the commit that put them there was not traced here | no fix found
  - 2026-12-12 | bad-merge | (no review file; `.bot/archive/2026-12.md` line 21823; diff of `045b75ff8`) the final confirmation after the tickets merge `2ba19432d` had 2 failing tests with two separate causes: the merge itself (the new private ticket request had no row in `plugin-requests-table.test.ts`), and the earlier permission fix `32522479c` of 2026-12-11 (`builtin-plugins.test.ts` still expected Terminal's permissions as `exec` only, while the manifest now declares `exec, files`) | fix `045b75ff8`, merge `ee48be57a`
  - 2026-12-10 | bad-merge | (no review file; `.bot/archive/2026-12.md` line 19885) the final check after the switch-lag merge had one new failing test: `app-dom-golden.test.ts` had no `store.selected` in its fake store, which the change now reads (12 other failures were old) | fix `fe100d97a`
  - 2026-12-10 | rework | (no review file; `.bot/archive/2026-12.md` line 19004) chart v2 review: the new preview dependency broke other builds and 4 tests that passed before failed; seen by the coordinator in the logs, then fixed with a build change and bundle-audit probes made to match production | fixes `1ba306b0a`, `db35d8568`
  - 2026-12-12 | bad-merge | (no review file; `.bot/archive/2026-12.md` lines 21942–21962) the final confirmation after the digest merge `6c2fa0b22` had 14 failing tests besides the known one, by file: `orchestration-heard` was a real regression (with a single Codex report the result changed from one object to an array; fixed in code, single reports keep the old shape); `renderer-plugin-feed` expected the old tab order, because the tickets tab was new; `m7-surfaces-2x` had 8 of its 9 cases already broken before the tickets merge (fake objects and snapshots); `app-dom-golden` was an older snapshot already out of date before the merge. The per-file split of the other failures is not in the archive | fixes `3e562ef5e`, `23352649f`
  - 2026-12-12 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 21931–21936, 21942) the fix round `0001cbb44` added an `apiError` field to the Claude error object; the old parser test expected the object without it and failed on the branch (56 passed, 1 failed). The branch had no test run left, so the updated expectation `d0464549e` was merged without a re-run; the final confirmation after the merge then passed `api-retry` | fix `d0464549e`, merge `6c2fa0b22`
  - 2026-12-12 | bad-merge | (no review file; `.bot/archive/2026-12.md` lines 22327, 22351) main was already red before the tickets redesign: `Web/test/tokens.test.ts` expected `--orange` to be unused although the inline cards read it. In the final confirmation of the redesign, two Web colour test files were not run, twice (archive lines 22347, 22351: the test host did not pick them, reported as not run, not as failed); after the test setting was changed they ran and passed, 60 tests passed in all with the typecheck (lines 22357–22359) | fix `5d65e5050`, merge `a971dd71d`
  - 2026-12-15 | bad-merge | (no review file; commit message of `b62b1b9d7`) tests found red on main and fixed together: a prompt sentence added by `ed8d15656` (2026-12-10) put the Codex heads over the prompt ceiling, `ChatFrame` calls from `2fb475cde` broke a source-regex test, and fake stores and bots lacked fields that `c93a58d64` and `197054c0e` made the code read; two prompt ceilings were masked by the first failure | fix `b62b1b9d7`, merge `823a7027d`
  - 2026-12-15 | bad-merge | (no review file; `.bot/archive/2026-12.md` lines 26491, 26495) after-the-fact review of the report plugin removal (P1): the plugin count test went from 18 to 17 after the merge and was not changed in it, so a test that used to pass was red | fix `519943d24`, merge `0764f7ea1`

## L-012 · A fix commit gets its own probe tests and a fresh mutation check
- Rule: each fix in a review round comes with the probe that failed before it, and the fix round's single
  `remote-test.sh` run covers the probes and the paths the fix added. A re-review runs nothing of its own: it reads that
  result and the diff; the mutation batch (L-010) is not repeated unless the coordinator asks for one more run.
- Why: fixes brought new findings or were only half done, so cards needed a second or third review.
- Tags: test
- Status: open · days 14 (2026-11-15, 2026-11-16, 2026-11-17, 2026-11-18, 2026-11-20, 2026-11-21, 2026-11-22, 2026-11-23, 2026-11-27, 2026-12-04, 2026-12-08, 2026-12-10, 2026-12-12, 2026-12-15); CS-05 proposal dropped at the second review
  (2026-11-18): 8 of the 9 reworked fixes already carried tests, so "a probe per fix" would not have prevented them.
  The repeated mistake is a fix that is wrong or half done although tested; it needs a narrower rule before it is
  proposed again. Not re-proposed in the 2026-11-23 retro: the new rework cases are again mostly a missing end state (see L-031) or a missing entity kind,
  not a missing probe
- Evidence:
  - 2026-11-15 | rework | `M5-04a-review.md` re-review N1 (introduced by the F3 fix in `358dbdc6`) | fix in merge `e2f4ba62`
  - 2026-11-15 | rework | `M5-14b-review.md` re-review R1 (the F2 fix `291f0d84` passed its test only because the tier sent equalled the rows' tier) | fix `b8f48dda`
  - 2026-11-15 | rework | `M5-07a-review.md` re-review T1 T2 (the fix round `86f6347f` needed test fixes) | fix `6867ce4a`
  - 2026-11-15 | rework | `M6-01d-review.md` re-review #1 #2 (two medium findings after the fix round `865bec8d`; the fold also left the inode check untested) | fix `6c507df0`
  - 2026-11-16 | rework | `M7-11b-review.md` re-check (the F1 fix `0f6e247a` still froze the queue after a lost copy and a reconnect; F2 needed one more fix and a probe) | fix `e0df7064`
  - 2026-11-16 | rework | `M7-12a-review.md` re-check (the F1 fix `4027a1f9` made F2: an early return before the machine-only check) | fix `0d7388d9`, merge `37e263db`
  - 2026-11-17 | rework | `pin-routing-review.md` R1 (the fix round set a 3.5 s model limit; the real call took 3.5 to 5.5 s, so every line waited about 4 s and was sorted never) | fix `3520c12d`
  - 2026-11-18 | rework | (no review file; commit messages) the Monitor report fix: a timer cut off a wake turn that was still working, then a held report was lost to a failed turn or an API retry, then the spec needed a second fix | fixes `0ea2a290`, `2e1bba6b`, `128a112a`, merge `99d59ba5`
  - 2026-11-18 | rework | (no review file; commit messages) Note/Whiteboard card page hand-off: first the ready word, then a queue variant that failed its own tests and was taken back, then a page given up once asked again, then the review's S1 F1 (pages after a given-up page); the agy helper went from a pin, to no pin, to "an empty shipped helper is no helper" | fix `e1aa12012`, `1697538d6`, `0110916f3`, `095f033fb`
  - 2026-11-20 | rework | (no review file; commit messages) lazy card frames: the first fix (`fcf9b4fd9`) raised the page cap and retried, but a frame whose hand-over failed still showed a blank box, then a reload that failed dropped the page; the review's surviving mutants needed a third commit | fixes `56d33d2ba`, `277eaa11d`, `19989e316`, merge `aa603388a`
  - 2026-11-21 | rework | (no review file; commit messages) mem-guard: the agents retention retired idle workers that could still be followed up, and the heap snapshot was written once per restart of a restart loop; both found by the review after the first commits | fix `cb38ad176`, `aa2b06e5e`, from `e767211cf`, `483da94c3`
  - 2026-11-21 | rework | (no review file; commit messages) compact chat and compact chrome each needed review-fix commits after the first feature commit (`15bd60858` for the popover, send hold and Flat long replies; `c7829175c` "part A"), then probe commits for the batch survivors; the card grid's toolbar bars needed a second fix because the `.hovered` watcher never fired in the chat | fix `15bd60858`, `c7829175c`, `15c630ea6`, from `d19f2c18c`, `1eba562d9`, `83a2f5ac0`
  - 2026-11-22 | rework | (no review file; commit messages) board-manual-summary: the first commit's press stayed busy and then said "failed" after a dropped summary, the 120 s limit was read only when the page sorted, a stale summary that arrived answered nothing, and "stale" counted a reply between a summary's own lines; the review fixes needed 15 survivor probes | fixes `83d36d0ff`, `1ea86b791`, `5e31cbddb`, from `1d29469e0`, `756092a5d` (the latter for the two stale cases), merge `5891db974`
  - 2026-11-22 | rework | (no review file; commit messages) the worker's background-command hold needed two follow-ups: the live row still said "not delivered yet", and a failed turn's report still named only a Monitor; traffic-gap first read the zoom from `outerWidth / innerWidth` and had to move to `webFrame.getZoomFactor()` and a macOS-only layout; board-adjust's container needed wheel, empty-board and place fixes | fixes `a473b01fa`, `6cc603852`, `41371eb90`, `e8a96f537`, `f20bf8605`, `4d2997a1a`, from `52b31cefc`, `afddba903`, `1c491cbf2`, `f21a19fb4`, merges `4381b1fc7`, `e69b46edb`, `119f66578`
  - 2026-11-23 | rework | (no review file; commit messages) /discuss: after the first core and renderer commits came fixes for a room taking workers (`agent.move` to a room), a closed room briefing the main bot, /discuss under a bot that is not a project bot, per-entry delete, and the dialog text | fixes `3da89cbfe`, `20804add6`, `b662a0e78`, `f169ee039`, from `ff32863f4`, `b68d17f44`
  - 2026-11-27 | rework | (no review file; commit messages) routine routing across engines and handover: reproduction `218a46be1` and fix `6191b9a19` (persist the creating head) were followed by three more reproduce-then-fix rounds (handover recipients and watch wakes; creator through cold wake and journal recovery; queued routine after persisted heads change) | fixes `6191b9a19`, `c27a55bce`, `6e0ed1fe6`, `0c0c64c3d`; every round already carried its reproduction test, so a probe per fix would not have prevented it (the reason CS-05 was dropped on 2026-11-18)
  - 2026-12-04 | rework | `.bot/artifacts/workflow-6CCC257A-107F-8C2A-82F5-F7A346367914/s1-review-report.md`, `s1-rereview-r1-report.md` (C24e–C24i BLOCKED: P2b a refused staged save left a committed partial delete, P2 one D1 rejection failed the store until restart, P9 canonical `chat.send` lost its refusal, F3 a tap rollback dropped unrelated events; the fix round added a savepoint, its typecheck then failed once, TS2352; the first re-review passed) | fix `9ea9df2f9`, `8121d77bb` (branch `b4d/s1-messages-truth`, integration branch `1c824a168`, not on main)
  - 2026-12-04 | rework | `.bot/artifacts/workflow-6CCC257A-107F-8C2A-82F5-F7A346367914/s2-review-report.md`, `s2-rereview-r1-report.md`, `s2-rereview-r2-report.md` (mobile slice reviewed three times: F1 authorization bypass and F2 flake; then the fix round's tests left 33 of 72 mutants predicted to survive and no HTTP test for a partner `cardPicks` card; then the test round `da5ad8669` had one failing cutover test, wrong expected value, 501 rows against the 500-row cap, fixed in `b961c9960` without a rerun, so the replay stayed unevaluated) | fixes `3e1f7cdcf`, `af77cea3a`, `da5ad8669`, `b961c9960` (branch `b4d/s2-core-mobile`, integration branch `1c824a168`, not on main)
  - 2026-12-08 | rework | (no review file; `.bot/archive/2026-12.md` lines 14608, 14610) the watch fix round gave up on Core after 15 s, so a slow start never connected, and left 7 checks without tests | fix `ab338d954`, from `4dac3f93c`, merge `57c6aa5d8`
  - 2026-12-08 | rework | (no review file; `.bot/archive/2026-12.md` lines 14545, 15096, 15121) later rounds again: new plugin-host and hash-cache guards had no test, and the third-party rebase made snapshot requests wait one step more, which broke late-start reconnection | fixes `6c9f5cdeb`, `e500a4bed`, `bb6f85d5d`
  - 2026-12-12 | rework | (no review file; `.bot/archive/2026-12.md` line 21809, the re-review of the fix round) the research tickets fix round added new checks (restoring tickets on restart or hand-off, a same-name library plugin) with no test protecting them, and this was the main reason the merge was held; one more failing case (a send that fails at once stays "unsure") and a lock that outlives a reused process id were found in the same re-review | fix `1d52c5799`, `045b75ff8`, merge `ee48be57a`
  - 2026-12-10 | rework | (no review file; `.bot/archive/2026-12.md` lines 18302, 18345, 18384, 18397) the repeated forwarding of a bot's result took four review rounds: the first fix closed the channel after a progress line so the final result was lost and a stopped or restarted worker woke nobody; the second could stop the background program and sent a false "no result" on hot update; the third left a restarted turn without its channel | fixes `5cf05d99b`, `55bc369f5` (on main)
  - 2026-12-10 | rework | (no review file; `.bot/archive/2026-12.md` lines 18276, 18408) the chart quality fix round failed re-review: the new height check let some layouts grow to 4096 px and cut off charts drawn row by row; its 6 mutation checks did not run because of a wrong path | fixes `309276edd`, `9519b6550`, `98912997b`, merge `41bcb3194`
  - 2026-12-12 | rework | (no review file; `.bot/archive/2026-12.md` lines 21910, 21929) worker report digest: the fix round `0001cbb44` fixed the 7 findings of the first review, then the re-review found one medium problem (a failed report was resent at once with no wait, so a burst of tickets could use both attempts in a network blip and all turn "unresolved"), then the earlier fix round's new `apiError` field left a stale test expectation (see L-011, line 21931–21936) | fixes `8af15a435`, `d0464549e`, merge `6c2fa0b22`
  - 2026-12-15 | rework | (no review file; `.bot/archive/2026-12.md` lines 26003, 26010, 26012) remote v1 page: the first fix (a 30 s catch-up for bots the agent does not follow) let other bots' notices push back the open chat's own catch-up, so an open chat could miss replies for good; found as a review blocker, then three test gaps were filled | fixes `c32fae8fa`, `ad663a4fa` (after `22f9e37f2`), merge `0bc077e33`
  - 2026-12-15 | rework | (no review file; `.bot/archive/2026-12.md` lines 26014, 26071) research tickets in-place reply: the fix for a full ticket file said to open a sub-ticket, but sub-tickets live in the same file and free no room | fix `c7de81c94`, merge `f9e782846`

## L-013 · A branch that runs only in the packaged app gets a test that simulates packaged mode
- Rule: when code behaves differently when packaged (`app.isPackaged`, Electron fuses, `ELECTRON_RUN_AS_NODE`,
  `process.execPath`), add a unit test that drives the packaged branch without starting Electron or opening windows
  Code that runs inside an Electron process (botlingd, the plugin host's utility process) and reads a `.asar` path uses
  `original-fs`: Electron's `node:fs` answers a folder of size 0 whose mtime is the clock, and plain-node tests never see it.
- Why: with the RunAsNode fuse off, `ELECTRON_RUN_AS_NODE=1` is ignored, so packaged `botlingd` would have started
  the app itself instead of its plugin host and PDF job; the branch's 39 tests passed.
- Tags: build, test
- Status: open · days 2 of 3 (2026-11-15, 2026-11-17); the packaged-layout case (day 3) was split off to L-028 on 2026-11-20 after the CS-07 proposal failed review
- Evidence:
  - 2026-11-15 | thin-check | `M6-07c-review.md` F1 F2 (branch `f460f996`: packaged children spawned as the app) | fix `e7580d9d`
  - 2026-11-17 | thin-check | `v3-m6/install-verify-review.md` (botling.dev hashed app.asar with `node:fs` inside Electron: no hash, a clock for builtAt, a good install reported as "neither"; every test ran in plain node) | fix `b3f96b07`, `9e4f5a4b`

## L-014 · A timing or two-process test passes many runs in a row before hand-off
- Rule: a new test that starts servers, waits on timers or races processes is run at least 10 times in a row before
  hand-off; assert on the thing the card promises, not on a side effect that appears at a varying time. A test waits
  for the event it needs (a gate file, a log line), never a fixed delay or a single count; a perf number is the median
  of several runs.
- Why: the M5-04c two-server test failed in 2 of 16 runs because of one wrong assertion, which cost a re-review round.
- Tags: test
- Status: proposed → CS-08 (days 10: 2026-11-15, 2026-11-19, 2026-11-21, 2026-11-26, 2026-12-02, 2026-12-04, 2026-12-06, 2026-12-08, 2026-12-14, 2026-12-15)
- Evidence:
  - 2026-11-15 | thin-check | `M5-04c-review.md` re-review (two-server test flaky, 2 of 16 runs) | fix `43cbda13`
  - 2026-11-19 | thin-check | (no review file; commit messages) CI runs after the merge: `background-work-output` fake task ended after 0.6 s and a loaded runner overran it, `two-servers-peer` counted once instead of waiting for the log line, the perf gate took one slow run (263 ms against 113-167 ms) | fix `46f4bf8d6`, `826ee854c`
  - 2026-11-19 | thin-check | (no review file; commit messages) four more timing flakes from the next CI run: the `site-tools` watcher rewrite, revoked-peer waiting for the log line, push F1 settling each batch, the gossip oversize set | fix `77a3e45f2`, `a52476fc0`
  - 2026-11-21 | thin-check | (no review file; commit message) the botlingd prune test waited for a marker that comes before the pruned line (the free pages go back between the two), so it read too early | fix `0672de702`, merge `c6c95280d`
  - 2026-11-26 | thin-check | Claude steer and wake fixtures (approval and tool probes could run before their command or progress event had been projected; the tests now wait for the corresponding event) | fix `697b1183b`
  - 2026-12-02 | thin-check | `.bot/artifacts/arch-review/progress/SHA.md` fix round and `.bot/remote-test-logs/20261202-041354-61456-04921e46.log` (row-loader `a re-attach tries again what failed` waited on one timer for an async WebCrypto digest and failed in the card's own run, 94 of 95; the review's three survivors M08, M17 and M20 were judged equivalent or fail-closed) | fix `e586a0275` (waits for the failure record and load notice), merge `fe31c1217` (row-loader 33/33 on the merged tree, log `20261202-041714-70964-fe31c121.log`)
  - 2026-12-04 | thin-check | `.bot/artifacts/workflow-6CCC257A-107F-8C2A-82F5-F7A346367914/s2-review-report.md` F2 (`server-remote-principal.test.ts` used `iat: now + 1`, which races the second boundary; it failed the mutation batch's baseline once) | fix `3e1f7cdcf` (branch `b4d/s2-core-mobile`, integration branch `1c824a168`, not on main)
  - 2026-12-04 | thin-check | `.bot/artifacts/workflow-6CCC257A-107F-8C2A-82F5-F7A346367914/s2-fix-r1-summary.md` and `s2-rereview-r1-report.md` §2.4 (a future-cursor test used the snapshot `seq + 1`; a background event committed between snapshot and POST made it valid and the first run got 200 instead of 409; now uses the largest allowed seq) | fix `af77cea3a` (branch `b4d/s2-core-mobile`, integration branch `1c824a168`, not on main)
  - 2026-12-04 | thin-check | `.bot/artifacts/workflow-6CCC257A-107F-8C2A-82F5-F7A346367914/s2-impl-summary.md` (the startup-time measurement sent SIGTERM at the `ready` line, which the CLI printed before registering its shutdown handlers, so the child died; ready is now printed after the handlers) | fix `bf00e5c9c` (branch `b4d/s2-core-mobile`, integration branch `1c824a168`, not on main)
  - 2026-12-06 | bad-merge | (no review file; archive lines 12155–12164) after Phase A was fast-forwarded to main (`29c6dde7e`, 02:41) the full core-v5 run was 123 of 124: `core-v5/test/plugin-runtime.test.ts` threw `Plugin execution rejected` at `src/plugins/dev.ts:38`; the worker reproduced it on Node v26.14.0 in 4 of 5 runs (the dynamic-import rejection callback arrived after the runner had read its reply, so the test did not get the JSON it expected; runner behavior unchanged), split the test into a plain-Promise case and a dynamic-import-refusal case, and reports 5 passing rounds and 124 of 124 (read from the archive, not re-run here). | fix `ca49814e1` (on main)
  - 2026-12-08 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 14630, 15070) a Core import test ticked at `now+1` taken before the import, so it fired only 2 rows when the clock had moved; it had been failing on and off | fix `8d93c0140`
  - 2026-12-14 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 23025, 23034) plugin host load fix round: two new pin tests read the card through a jsdom query that kept its earlier state, before the "failed" state arrived; they now wait for the state | fix `dc000cdbe`, merge `ace429886`
  - 2026-12-15 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 25888, 25892) remote v1: the daemon test expected the change notice the moment the reply was readable, but the agent gathers notices for 500 ms (1 of 152 failed); earlier the queue tests had to wait on held reads and queued revocations by a gate | fixes `0ecbb652a`, `9b1450dc4`, merge `97789068a`

## L-015 · Secret bytes never reach error text, reports, logs or a durable queue
- Rule: an error about a secrets file names the file, not its contents (no raw parser message); a secret typed in a
  window is never written in plaintext to an outbox, log or report.
- Why: a broken `plugin-secrets.json` put part of a sealed token into stdout and `import-report.md` through Node's
  JSON error text; a plugin token typed in the window was fsynced in plaintext to the window's outbox.
- Tags: secret, import
- Status: open · days 2 of 3 (2026-11-15, 2026-11-16)
- Evidence:
  - 2026-11-15 | thin-check | `M6-01d-review.md` #3 (a broken secrets file quoted into stdout and the report) | fix `c9212f98`
  - 2026-11-15 | thin-check | `M6-06-review.md` F1 (a typed secret lands in plaintext in the window's durable outbox) | fix `0d68b87d`
  - 2026-11-16 | thin-check | `plugin-deps-review.md` (the `plugins.deps` answer carried a plugin's raw failure message; now only `"failed"`, with a probe that plants a token and a path) | fix `a8f0fa54`

## L-016 · A snapshot that proves a folder was not changed records every item's kind, content hash and link target
- Rule: a test that proves a folder (for example the 2.x folder after an import) was not changed snapshots every item,
  not just regular files: its kind (file, folder, symlink), a content hash for each file, and the target for each
  symlink (links are not followed). The test has two mutation checks that the snapshot catches: creating an empty
  folder in the folder, and rewriting a file with the same bytes. Fixture files get an old fixed mtime, so a rewrite
  always shows in the snapshot.
- Why: the M6-10b snapshot compared only sizes and mtimes, so a same-size rewrite with restored mtime went unseen; the
  M6-09 snapshot listed only regular files, so an empty folder or a link added to the 2.x root passed (mutant M3).
- Tags: 2.x, import, tests
- Status: open · days 1 of 3 (2026-11-15)
- Evidence:
  - 2026-11-15 | thin-check | `M6-10b` fix check (snapshot compared size and mtime, not content) | fix `dd6823ac`
  - 2026-11-15 | thin-check | `M6-09-review.md` F1 (snapshot skipped folders and symlinks; mutant M3 survived) | fix `c833a081`

## L-017 · A batched mutation check starts from a passing baseline and rebuilds `out/` before tests that run the built core
- Rule: the L-010 batch harness first runs the selected tests once with no mutant, and a failing baseline voids the whole batch (nothing is "killed"; fix the baseline, run again). It runs `npm run build` (or the plugin's own build) after applying each mutant and again
  after restoring it, whenever any selected test reads `out/` (for example `desktop/test/unit/note-cards-core.test.ts`
  through `CoreHarness`, or `desktop/builtin-plugins/botling.deps/test/frame.test.ts`, which reads the prebuilt
  `out/…/ui.js`). A mutant whose only killer test reads `out/` and was not rebuilt is reported as "not evaluated",
  never as "survived" or "killed".
- Why: the harness edits `src/`, but those tests run the built output, so without a rebuild they never see the mutant.
  The mutant looks like it survived (or is judged wrongly): M13 (drop the `files` grant check at `host-events.ts:290`)
  in the duel-apis re-check, and R6 and R7 in the plugin-deps review.
- Tags: test, build
- Status: proposed → CS-09 (days 10: 2026-11-16, 2026-11-18, 2026-11-21, 2026-11-22, 2026-11-30, 2026-12-02, 2026-12-04, 2026-12-10, 2026-12-14, 2026-12-15)
- Evidence:
  - 2026-11-16 | thin-check | `.bot/artifacts/v3-m7/duel-apis-review.md` Re-check (M13 judged without a rebuild) | log `.bot/remote-test-logs/20261116-200436-6786-7cea257e.log`
  - 2026-11-16 | thin-check | `.bot/artifacts/v3-m7/plugin-deps-review.md` (R6 and R7, `frame.test.ts` reads prebuilt `out/…/ui.js`)
  - 2026-11-18 | thin-check | (no review file; chat of 11-18 11:14) a mutation batch of 27 checks for the Opus redo reported all of them caught, but its baseline run (no mutant) already failed on an assertion the test rig cannot satisfy, so no result counted; the batch was run again after the fix | fix `c998df9c`, merge `410dcd3e`
  - 2026-11-21 | thin-check | (no review file; commit messages) two batches started from a failing baseline: the long-output run was void because main's reply budget already failed (4,706 against 4,700), and the compact chrome batch's copy had no built core `out/` | fixes `d044f4f84`, `001dac43a`, removal `d26a87f0d`
  - 2026-11-22 | thin-check | (no review file; commit messages) the board-manual-summary batch (run 20261122-230725) started from a failing baseline and was void | removal `86aedd830`
  - 2026-11-30 | thin-check | (no review file) `.bot/remote-test-logs-review/20261130-234110-56454-19cf7149.log` (inline visuals review batch, 23:41): the no-mutant baseline in the copy failed (190 tests, 1 failed in the copy; the host run shows 4 failed: `main-v3-content-protocol`, `plugin-kernel-goldens`, `plugins-view-tiles` and the batch test itself), so "mutation results void" and no mutant was evaluated; the golden failure was fixed by `ea1c662e1`, a fix for the other two was not identified | fix `ea1c662e1` (partial)
  - 2026-11-30 | thin-check | (no review file) `.bot/remote-test-logs/20261130-235052-71249-6c307372.log` lines 106–111 (inline visuals fix-round batch): the no-mutant baseline failed (`plugin-kernel-goldens`), so the batch test refused to run and nothing was evaluated | fix `ea1c662e1` (golden regenerated; no rerun of that batch found)
  - 2026-12-02 | thin-check | (no review file) `.bot/artifacts/arch-review/progress/F8-review-probes/batch-output.txt` and `F8-fix.md` (F8 Electron startup review batch, remote run `20261202-041243-58516-bf1ed4e5`, 04:13: related tests passed 50 of 50, but the probe baseline failed P5 and the lint baseline reported 1 problem, so the batch test stopped with "baseline failed; batch void" and 0 of 50 mutants were evaluated) | fix `13e73b831` (the fix round rebuilt a passing baseline: 53 tests, probes 11 of 11, lint ok), merge `c103d4060`
  - 2026-12-02 | thin-check | `.bot/artifacts/arch-review/progress/P3-0.md` and `.bot/remote-test-logs/20261202-024622-10852-31440570.log` (P3-0 review batch: related baseline 410 of 410 passed, but the review probe baseline had 1 of 17 failing (`each cards.* row has the same access words and the same params schema verdicts`), so kill judgement used only the other probes) | fix `854f7b5ce` (replay 22 of 22 killed from a 434/434 baseline, log `20261202-031404-56627-764a9c4e.log`)
  - 2026-12-02 | thin-check | `.bot/artifacts/arch-review/progress/P11.md` and `.bot/remote-test-logs/20261202-033437-82577-c3ea4c9e.log` (P11 review batch: related baseline 63 of 63 passed, probe baseline 2 of 17 failing (Z11 dangling link, Z16 hash cost timing), excluded from kill judgement) | fix `9649e1e35` (baseline 68 tests passed, 8 of 8 listed mutants killed, log `20261202-034238-92219-a292fbe5.log`)
  - 2026-12-02 | thin-check | `.bot/remote-test-logs/20261202-031650-61598-057a5490.log` (W7 review batch: related baseline 117 of 117 passed, probe baseline 3 of 23 failing, `a stale source is dropped and still consumed` and two server resume probes; the log prints "PROBE BASELINE FAILURES (excluded from kill judgement)" and survivors S2 to S5, S7 and H2 to H5 are logged `probes=(only baseline failures)`, so their probes could not judge them; F6 to F9 survived related tests and probes alike) | fix `4af196f31` (subject match only; the survivor list was not read in full and no rerun of this batch was found)
  - 2026-12-04 | thin-check | `.bot/artifacts/workflow-6CCC257A-107F-8C2A-82F5-F7A346367914/s2-review-report.md` §2.4 (the mobile review's batch baseline failed once on the `iat: now + 1` flake, so the whole batch was void and no mutant was evaluated) | fix `3e1f7cdcf` (branch `b4d/s2-core-mobile`, integration branch `1c824a168`, not on main)
  - 2026-12-04 | thin-check | `.bot/artifacts/workflow-6CCC257A-107F-8C2A-82F5-F7A346367914/s2-rereview-r2-report.md` §2.2 (the replay baseline on `da5ad8669` failed 1 of 800, a wrong expected value in the cutover test, so the harness stopped before any of 94 mutants; fixed in `b961c9960` and the replay was left to the next stage) | fix `b961c9960` (branch `b4d/s2-core-mobile`, integration branch `1c824a168`, not on main)
  - 2026-12-10 | thin-check | (no review file; `.bot/archive/2026-12.md` line 18484) review of the delayed-chart height fix: with the one remote run spent, the mutation batch did not start because the wrapper command was wrong ("baseline build failed"), so none of 7 mutants was judged; a real-Chromium probe also did not run (missing system library on the test host); the review report said so and the coordinator relayed it | no fix; batch not rerun
  - 2026-12-10 | thin-check | (no review file; `.bot/archive/2026-12.md` line 18276) the fix round of the chart quality card: its 6 mutation checks did not run because the path setting was wrong; the re-review ran them | fix `309276edd`
  - 2026-12-14 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 23011, 23025) plugin host load review: the cached-card mutants did not run in the first round (the reviewer's path was wrong); in the fix round 2 failed new tests voided the 29-mutant batch under CS-09, so one more run had to be granted | fixes `dc000cdbe`, merge `ace429886`
  - 2026-12-15 | thin-check | (no review file; `.bot/archive/2026-12.md` line 25658, commit message of `acb0bea3f`) every-tab preview fix round: 2 tests failed (one looked for upper-case text where the output is lower-case, one radio id drove the fixture's height), so the baseline was void and 20 mutants were not evaluated | fix `acb0bea3f`, merge `aeb114b15`

## L-018 · App code never hard-codes a fix for a component's inner look; ask Maintainer to change the component
- Rule: when something inside a component frame looks wrong in the chat (padding, spacing, alignment, colors, sizes of
  what the component draws), the app side (Web/src, `chat/*.css`, `message-body.ts`) does not add an offset, a negative
  margin, an override or a magic number to compensate. Components belong to Maintainer: ask it (a `<component>` request,
  with the context, for example "inside a worker card, no box around it") to change the component or the shared
  component layout so it fits that context. The app may only pass a context signal that already exists (for example the
  `componentTokens` hook); it does not invent a new one for this. A reviewer rejects a CSS rule or a test assertion that
  encodes a component's inner measurement.
- Why: a number copied from a component into the app (here "components draw up to ~12px padding") breaks without any
  test failing when the component changes (compact 8px and narrow 10px components were already off by 2–4px), and it
  puts a component's look in two places owned by different parties.
- Tags: ui, web, components
- Status: open · days 1 of 3 (2026-11-18)
- Evidence:
  - 2026-11-18 | rework | `bot/card-style-1b`: worker card with no box and no title showed the component's data about 12px in from the reply text; the review fix pulled the frame out by a hard-coded `--card-inset: 12px` (negative margins on `.worker-card-body > .component`) | the owner rejected it ("talk to Maintainer, do not hard-code"); added in `7b9ae771`, removed in the commit after `2b00e152`

## L-019 · Text a parser or mover takes out of a reply stays visible when its target is missing
- Rule: when a tag handler, a mover or a report holder removes text from a reply (`<pin-say>`, a held worker report, a
  redo's first drawing), the text goes to a place the user can see before it leaves the old one. If its target is not
  there (no open question, no line to move, no run left, the next turn failed or was retried), the text stays where it
  was. Text inside the tag keeps its own edges (a code span or fence at the start or end of a body is not trimmed away
  by a mask).
- Why: a `<pin-say>` answer vanished from the chat and the card when no question was waiting, when two questions were
  open, and when its body ended in a code span; a worker report held for a Monitor was lost to a failed wake turn or an
  API retry; a redo that ended with no report replaced the first drawing with nothing.
- Tags: ui, wire, test
- Status: promoted → CS-14 (days 3 of 3: 2026-11-17, 2026-11-18, 2026-12-04)
- Evidence:
  - 2026-11-17 | rework | `v3-pin-area-review.md` F1 (answers matched to the wrong question; an answer with no open question was dropped) | fix `b5b1587c`, merge `ad3d3af9`
  - 2026-11-17 | rework | `v3-pin-area-3-review.md` F2 (a `move="yes"` answer with no line to move vanished) | fix `8eddac9f`
  - 2026-11-17 | thin-check | `pin-copy-review.md` F1 F1b (a code span at the start or end of a `<pin-say>` body disappeared from chat and card; the implementer had deleted the assertion that guarded it, `f984deeb`; mutant K3 survived) | fix `a4d7316d`, merge `93df86ad`
  - 2026-11-18 | rework | (no review file; commit messages) a held good report lost to a failed wake turn or an API retry; a wake turn's output reached no run | fix `2e1bba6b`, `0ea2a290`, merge `99d59ba5`
  - 2026-11-18 | rework | (no review file; commit message) an Opus redo that ends with no report dropped the first drawing | fix `1c7cae5f`, merge `410dcd3e`
  - 2026-12-04 | rework | (no review file; commit `67e91021b` diff and tests) the workflow summary lived only on the card, and reopening a finished workflow reset the card, so the summary left the chat history; it is now also kept in the completion notice (and copied into an older notice on reopen), and the test "opens a persisted completed workflow and sends the follow-up with its original history" covers it | fix `67e91021b`

## L-020 · A wait limit inside another is shorter than the outer one, and its default is measured on the real call
- Rule: a deadline that sits inside another (a plugin's budget inside the core's hook deadline, a grace timer inside a
  run) is smaller than the outer one, counted from the same start, and re-checked after every `await` (L-008). Its
  default is checked against at least three real calls on a loaded machine (not a fake). When the thing waited for is
  still working, its result ends the wait, not the timer.
- Why: the Pin area waited 8 s for a small model while the core gave up at 5 s, so the status block went missing and a
  ghost turn appeared in the card; the fix set 3.5 s, but the real call took 3.5 to 5.5 s, so every line waited about
  4 s and was never sorted; a 30 s grace timer ended a Monitor run while its wake turn was still working.
- Tags: wire, ui, test
- Status: open · days 4 by date (2026-11-17, 2026-11-18, 2026-12-03, 2026-12-15); not proposed again: the deadline-inside-deadline part has 2 days (2026-11-17, 2026-12-15) and the result-ends-the-wait part has 2 days (2026-11-18, 2026-12-03), the 2026-12-04 rejection only struck the old wording, and the 2026-12-15 line is an inference from the fix's design (no timeout was seen)
- Evidence:
  - 2026-11-17 | rework | `pin-routing-review.md` F1 (plugin 8 s against core 5 s), then re-review R1 (3.5 s default, 0 of 4 real calls under it) | fix `bb09b9de`, `3520c12d`, merge `c1a0185a`
  - 2026-11-18 | rework | (no review file; commit message) a Monitor's wake turn that outlasts the 30 s grace was cut off | fix `0ea2a290`, merge `99d59ba5`
  - 2026-12-03 | rework | (no review file; commit `2af0f7fea`, first on `fix/agy-prompt-unlimited` and `bot/board-snapshot-workflow-m1`; the same patch reached main on 2026-12-08 as cherry-pick `fe042b625`) the Antigravity `session/prompt` call ended a turn that was still working after a fixed 30 minutes; it now waits for the ACP reply or the closed transport, and the test advances a fake clock by 31 minutes with no timer left. This was a deadline in the code, found by the author, not a production timeout seen failing | fix `2af0f7fea`, on main as `fe042b625`
  - 2026-12-15 | rework | (no review file; `.bot/archive/2026-12.md` line 25510) every-tab preview review (inferred from the fix, no timeout was observed): the card preview has 10 s in all and took one picture; with 16 pictures for a card with nested tabs it could time out with nothing back on a loaded Mac; the fix stops at 6 s, returns what it has and caps memory at 8 MB | fix `ee504a354`, merge `aeb114b15`

## L-021 · Plugin code that starts calling an app feature updates the declared list and the goldens that print it, in the same commit
- Rule: when a built-in plugin's code starts to call an app feature (`api.*`, `ccb.*`) or adds a setting or a prompt
  text, update its declarations in `app-features.ts` and the affected kernel and settings DOM goldens in the same commit.
  Include the `app-features` test and verify the dependency board shows the declared feature membership.
- Why: the built-in feature scan fails only on the merged bundle; the Pin area and Note declared lists were each
  behind their bundle by several features, and Catch-up's was missing `ccb.draw.component`.
- Tags: build, test
- Status: open · days 2 of 3 (2026-11-17, 2026-11-18); an earlier draft rule for it, numbered CS-19 on 2026-12-12, was reverted before review and never entered main (the number now belongs to the L-027 rule): its third day was not the same mistake (the tickets private request row missing from `plugin-requests-table.test.ts` is a new feature's own test row, and the stale Terminal permission expectation is a changed declaration; neither is an undeclared call to an app feature), so both are on the watch list
- Evidence:
  - 2026-11-17 | thin-check | (chat of 11-17 03:25: `app-features` failing on main) `botling.note` called `api.bots.send` and `botling.pin-area` several features it did not declare | fix `4ec5eb71`, `5233a90a`, `535a806d`
  - 2026-11-18 | thin-check | (no review file; commit message) Catch-up's viewer draw was not declared; the built-bundle feature scan failed | fix `42b30bc6`
  - 2026-11-18 | rework | the component studio feature-list change required repinning the dependency board from 24 areas and 66 features to 23 and 63 | fix `28df63a1f`

## L-022 · Check changed TypeScript contracts before hand-off
- Rule: use the pre-merge remote typecheck in CS-06 for non-trivial TypeScript contract changes. Check every import, type name,
  union, nullable and optional field the change touches (`node desktop/scripts/where.mjs --exports <file>`, or read the
  type), also in test files and fixtures. A test that needs an untyped module uses the repo's way
  (`// @ts-expect-error`), not a new module declaration. The reviewer samples the same list.
- Why: the typecheck errors turned up after merges, one fix commit each: a missing import (three times), a union
  that lacked a value the code writes (`TraceData.by`), a nullable id, a storage type that asked for more than it
  needs, an untyped test dependency fixed twice, an import name that clashed with an export of the same file.
- Tags: build, test
- Status: promoted → CS-06 (days 20: 2026-11-16, 2026-11-17, 2026-11-18, 2026-11-19, 2026-11-20, 2026-11-21, 2026-11-22, 2026-11-26, 2026-11-27, 2026-11-28, 2026-12-01, 2026-12-02, 2026-12-04, 2026-12-06, 2026-12-07, 2026-12-08, 2026-12-09, 2026-12-10, 2026-12-14, 2026-12-15) · pre-merge remote typecheck adopted in CS-06 on 2026-11-26
- Evidence:
  - 2026-11-16 | bad-merge | (no review file; commit messages) a line id can be null in `shell-fallback.test.ts`; the layout store's storage type asked for more than get and set | fix `c42bd5c5`, `81625739`
  - 2026-11-17 | bad-merge | `board-empty-plus-review.md` F1 (`subagent: true` is a type error, found by reading); `TraceData.by` lacked "app" ("typecheck failed after the merge"); `phase3a.spec` missed an import and the prompt helper's profile types | fix `860007e0`, `7ae93822`
  - 2026-11-18 | bad-merge | (no review file; commit messages) untyped `jsdom` declared as a module, then redone the repo's way; a missing `RemoteWorkerHost` import; type errors in two tests; an import that clashed with `message-body`'s own `chevron` export | fix `f3c5082a`, `af91bb3f`, `c32bb21d`, `e768eabe`, `3d3dfcc4`
  - 2026-11-18 | bad-merge | (no review file; commit messages) the pin-area model split forgot to import what its halves share (`SuggestView`, `suggestView`, `viewOf`); a test still called a setter that was gone | fix `517161238`, `7a735034f`
  - 2026-11-19 | bad-merge | (no review file; commit message) the agy helper test imported `build.mjs` without types for its new exports (`AGY_HELPER_BUNDLE_DIRS`, `placeAgyHelper`) | fix `d2edbb238`
  - 2026-11-20 | bad-merge | (no review file; commit messages) the merge confirmation of M3+M2 found type errors in source and four tests (`ownSkill` read `c.skills` through a Record, a `promptSection` kind, a spy callback type, `Stub.commandGuide`'s parameter, `slot.tool`); a symbol key against `Record<string, unknown>` in an engine-layer test | fix `4248d69e4`, `fd58c19f8`
  - 2026-11-20 | bad-merge | (no review file; commit messages) post-merge strict TS errors in the M8 unit tests, and a post-merge typecheck fix for M5+M6+M7 | fix `3eebc6447`, `3d9c3b7dd`, merge `84787fd84`
  - 2026-11-21 | bad-merge | (no review file; commit message) `title-bar.test.ts` passed TopBar's children outside the props object (TS2769), found only by the final typecheck | fix `bb1731ecb`
  - 2026-11-22 | bad-merge | (no review file; commit message) the board-summary test used `closest(...)` untyped so tsc rejected `.hidden` ("the typecheck found it after the merge") | fix `cb48b52d3`, merge `c46544e70`
  - 2026-11-26 | rework | Claude opt-in transport (nullable MCP fields went to optional configuration slots; production and fixture code also used Promise.withResolvers outside the ES2023 target) | fixes `07aadb333`, `c34eca69b`
  - 2026-11-27 | thin-check | `20261127-004708-58623-e65cb5c1.log` lines 74–82 (the PDF import test called includes on an absent esbuild metafile original field; the revision uses the resolved path and guards the optional original) | failing revision `e65cb5c1`, fix `9fa2cc6fb`
  - 2026-11-27 | thin-check | `20261127-034703-75638-70d4b640.log` line 8 (`cold-report.ts(55,69)`: a `string | null` revision passed where `string` is required) | failing revision `70d4b6401`, fixes `0f54f7d01`, `386f985d9`
  - 2026-11-28 | thin-check | `20261128-171710-92031-f1966764.log` line 8 (`test/fixtures/chat-edge.ts(38,7)`: fixture `startedAt` was a string where `SubagentHeaderView` needs a number) | failing revision `f1966764b`, fix `bbfc00e1e`
  - 2026-11-27 | thin-check | `20261127-123650-44898-3cd5c019.log` lines 8–9 (`worker-provider-routing.test.ts(52,23)`: the fixture called `new Bot(...)` without the required `BotOptions.prompts` callback) | failing revision `3cd5c0197`, fix `b85fdd907`
  - 2026-11-27 | thin-check | `20261127-124623-58885-27beb80f.log` lines 8, 10, 12 (`agent-registry.ts(172,3)`: the host kind union was wider than `AgentHostKind`; `worker-provider-routing.test.ts(46,7)` and `(126,80)`: `WorkerCoreFactory` not assignable to the test's factory type) | failing revision `27beb80fb`, fix `a7f1b1a9f`
  - 2026-11-27 | thin-check | `20261127-144632-1077-3c32996a.log` line 8 (`workers.ts(338,7)`: an unset Antigravity target model typed `string | null | undefined` where `string | null` is required) | failing revision `3c32996a2`, fix `d0aae8457`
  - 2026-12-01 | bad-merge | (no review file) `.bot/remote-test-logs/20261201-015313-70230-fc784c1e.log` (typecheck on `fc784c1ec`, 01:53: `inline-chart-labels.test.ts(4,23)` TS7016, no declaration file for `jsdom`); main took `fc784c1ec` through `b3f8839dc` at 01:55:42 and the one-line `@ts-expect-error` fix `35cb89108` landed at 01:56:00 (merge `50f9c4be9`, 01:56:39), so main held the red commit from 01:55:42 until the fix merge at 01:56:39 | fix `35cb89108`, merge `b3f8839dc`, `50f9c4be9`
  - 2026-12-02 | bad-merge | (no review file) `.bot/remote-test-logs/20261202-023151-88942-ba2baf57.log` lines 4–9 (typecheck on merge `ba2baf57f` of b4d/P12 on main: `plugin-manifest-golden.test.ts(148,19)` TS2345, the staged golden fixture object did not match the parameter type) | fix `c468782b7`
  - 2026-12-04 | thin-check | `.bot/artifacts/workflow-6CCC257A-107F-8C2A-82F5-F7A346367914/s1-fix-r1-summary.md` (typecheck on `9ea9df2f9`: `server-chat-write.test.ts(271)` TS2352, a test stub cast to the class `BotContext`, which has private members, was not comparable; `s1-rereview-r1-report.md` §4 checked the narrowed cast by hand) | failing revision `9ea9df2f9`, fix `8121d77bb` (branch `b4d/s1-messages-truth`, integration branch `1c824a168`, not on main)
  - 2026-12-04 | thin-check | `.bot/artifacts/workflow-6CCC257A-107F-8C2A-82F5-F7A346367914/s3-impl-summary.md` (typecheck-only on `5de7172bb`: `graph.ts(10,28)` TS2307, Report still imported `Point` from the moved `./sketch`; the related test run on the same revision had 98 test files passed and 1 skipped) | failing revision `5de7172bb` (a test-run revision on no branch; it differs from `64196254c` only in that import), fix `64196254c` (branch `b4d/s3-plugin-host`, integration branch `1c824a168`, not on main)
  - 2026-12-06 | thin-check | (no review file; coordinator archive `.bot/archive/2026-12.md` lines 12020–12023, the Phase A Claude Sonnet review of 2026-12-06 02:32, finding B2, CS-06; line 12082 says it was fixed) `core-v5/src/workers/scoped.ts` lines 36, 44 and 51 used the undeclared type `Tx` (it must be `Transaction`), and `service.ts` kept an unused `type Tx`; read from the archive and the `29c6dde7e` diff, not re-run | fix `29c6dde7e` (on main)
  - 2026-12-06 | thin-check | (no review file) `.bot/remote-test-logs/20261206-221638-28874-c245250a.log` (typecheck on `c245250a6`: `v5-adapter/commands.ts(164,34)` TS2345, the send effort was a plain string where the contract wants its own list) and `.bot/remote-test-logs/20261206-225149-81137-d615ed0a.log` (typecheck on `d615ed0a`: 8 errors in `commands.ts`, among them an import of `PilotRoutineRows` where the contract exports `pilotRoutineRows`, `AttachmentView` used as a type, and `Answer` where `Promise<Answer>` is wanted); caught by the pre-merge typecheck, before merge | fix `14efaeaf3` (for the first; the commit that fixes the second error set was not identified, and no later typecheck log of it was read)
  - 2026-12-06 | thin-check | (no review file) `.bot/remote-test-logs/20261206-040418-35967-7ea223dd.log` (typecheck on `7ea223dd8` on branch `feat/core-v5-phase-c`: `src/renderer/pilot/research.tsx(112,71)` TS2345, a click handler re-read `payload.evidence` and lost the union narrowing; the same commit's test run `20261206-040407-35566-7ea223dd.log` had passed; archive line 12251: the fix round's remote test allowance was spent, so the worker asked before running again). Caught before the merge: main's reflog goes from `c82c60d42` straight to a fast-forward to `53c26680e` at 04:08 | fix `53c26680e` (log `20261206-040521-37430-53c26680.log`: typecheck PASS; the post-merge log `20261206-040853-41478-53c26680.log` also passes)
  - 2026-12-06 | thin-check | (no review file) `.bot/remote-test-logs/20261206-134640-38851-3b3df409.log` (typecheck on `3b3df4096`, on branch `design-duel/20261206-bc7b90` and not on main: 8 errors in `renderer/pilot/index.tsx` and `rail.tsx`, string where `Mark` is wanted, an `undefined` target) | fix `ac842e6e4` (log `20261206-134717-39400-ac842e6e.log`: typecheck PASS)
  - 2026-12-07 | thin-check | (no review file) `.bot/remote-test-logs/20261207-000129-80164-1c279090.log` (typecheck on `1c279090`: 6 errors in `v5-adapter/v5-exclusives.ts` lines 144–146, virtual-plugin lists whose object types did not match the declared list types); caught by the pre-merge typecheck, before merge | fix not identified (the next run on the same feature, `feea418eb`, log `20261207-000315-82655-feea418e.log`, is a test run; no later typecheck log was read)
  - 2026-12-07 | thin-check | (no review file) `.bot/remote-test-logs/20261207-200641-74346-a799b377.log` (typecheck on `a799b377e`: 2 errors in `v5-adapter-html-render.test.ts`, an untyped `jsdom` import and an implicit `any`; L-022 already names the repo's way for an untyped test dependency); caught before merge | fix `4593e90c2` (log `20261207-200906-77600-4593e90c.log`: typecheck PASS)
  - 2026-12-08 | rework | (no review file; `.bot/archive/2026-12.md` lines 14602, 15114) the one typecheck of the v5 Note and third-party fix rounds found 3 and 8 errors in test fixtures | fixes `fd00773a9`, `4b6afce48`
  - 2026-12-09 | rework | (no review file; `.bot/archive/2026-12.md` lines 15992, 16000) with the test host unreachable, two branches passed read-only review and then failed typecheck: 20 errors on `616537af6`, 1 on `90b81f8a0` | fixes `2eb76e7b3`, `6a1c19a63`, merges `9fb823c32`, `c8db482f1`
  - 2026-12-10 | bad-merge | (no review file; `.bot/archive/2026-12.md` line 16809; remote log `.bot/remote-test-logs/20261210-011843-7821-420fe825.log`) main was fast-forwarded to `420fe8255` and the final confirmation failed typecheck (TS2322 in the new `html-render-transport.test.ts`), so no test ran and nothing was built; no pre-merge typecheck of that fix-round commit was found among the logs read | fix `792b5971e` (log `20261210-012101-11426-792b5971.log`: typecheck PASS)
  - 2026-12-10 | rework | (no review file; commit subjects) chart branches needed several type-only commits after hand-off: `Promise.withResolvers` is not in the ES2023 lib, an incomplete placement fixture, an untyped jsdom bridge and an untyped card fixture in the height tests | fixes `e50613860`, `d377c2b82`, `1277f11de`, `0978b1480`
  - 2026-12-10 | rework | (no review file; `.bot/archive/2026-12.md` lines 19533, 19597) the first state of the Core v5 removal failed typecheck and went to review with that stated; the review passed once the follow-ups were in | fix `a9f92985f`
  - 2026-12-14 | rework | (no review file; commit subjects) typecheck errors fixed one commit each: the normalized HTML input needed an explicit type for optional file access, and remote v1 tests read gateway call results before narrowing them | fixes `b12802dde`, `efaee65ae`
  - 2026-12-15 | rework | (no review file; commit subjects) a type imported from a module its index does not re-export, a retried reply read before narrowing, and a worker preset's efforts typed too narrowly with `agyModel` made non-nullable | fixes `7ebd04c13`, `d3838daa9`, `65fe54ee6`

## L-023 · A sentence in a prompt or brief that names an ability is true for every engine that receives it
- Rule: a sentence in a bot prompt, worker brief or guide that names a tool, script, block kind or ability is checked
  against every engine, head configuration and project that gets it (Claude, Codex, Antigravity, a worker, Maintainer, a
  harmless or Workflow-planning head, a project without the repo's scripts). A sentence true for one is sent only to that one, or reads "when you have X". Each such sentence has
  a probe test per engine profile.
- Why: bot prompts told Codex main to use file tools it does not have, told the others about an Antigravity-only
  handoff, and told workers without inline blocks to use them; a worker brief hard-wired `where.mjs` for workers that
  run in other projects, which wasted a turn.
- Tags: test
- Status: promoted → CS-18 (days 3 of 3: 2026-11-16, 2026-11-18, 2026-12-10; the independent Sonnet review of this branch on 2026-12-12 checked the evidence lines and the rule text and approved them; promoted 2026-12-12 per lessons-retro §5)
- Evidence:
  - 2026-11-16 | rework | (no review file; chat of 11-16 02:24) the saved-tokens brief told workers to use `where.mjs`, which does not exist in other projects; sent back | (no hash in the chat)
  - 2026-11-18 | rework | (no review file; commit messages) the prompts said what each engine can do: agy handoff is agy only, Codex main has no file tools, Maintainer's editor call per transport, the report page rule names no inline blocks | fix `c5b24cd3`, `1f4f6e33`, `977be72b`, merge `9bbb7cef`, `5b0489c0`
  - 2026-11-18 | rework | (no review file; commit messages) a no-lookup sentence covered kinds with no example; an example title said another share than its data | fix `94b3b1e4`, `d6cebdbd`
  - 2026-12-10 | rework | (no review file; review report of `932c84523`, lighter findings) the shared v2 prompt told every coordinator to draw with `html_render`, while by the reviewer's reading of the code a harmless Claude head and a Workflow-planning head do not get the tool; the sentence now reads "When `html_render` is available" | fix `420fe8255` (on main)

## L-024 · A test that depends on the runner pins that fact, and a fix for one runner is checked against all of them
- Rule: a test that uses a temp root, a unix socket path, the platform, the shell or a clock states the fact it
  depends on instead of reading it from the machine: the socket path is measured against the 103-byte macOS limit with
  the longest name the test makes (a path made longer by a real-path fold counts), the platform and shell are passed in
  (`shell()` pinned per platform), and a golden recorded on one OS folds only on that OS. When a test is changed to
  pass on one runner, the same change is checked for macOS, Linux and Windows before it is committed.
- Why: `testRoot` in the botlingd harness was changed three times in one night: a real path (so `/var` equals
  `/private/var`), then back, then a short `/tmp` root, because each real-path fix made every socket 8 bytes longer and
  put six botlingd tests over the 103-byte limit; the zsh fold hid a `shell()` regression on Linux; 12 macOS CI tests
  failed on socket length alone.
- Tags: test, build
- Status: open · days 2 of 3 (2026-11-19, 2026-11-26)
- Evidence:
  - 2026-11-19 | rework | (no review file; commit messages, CI runs of the day) the macOS-runner differences fixed, then the fix lengthened the sockets, then undone; zsh fold limited to darwin; Windows-portable `cardScriptCommand` and `cardPictures` | fix `507174003`, `27c0aafc3`, `46f4bf8d6`, `826ee854c`
  - 2026-11-19 | rework | (no review file; commit messages) the macOS runner again: the swap-outbox property ran 10,000 seeds on push and timed out (set to 2,000 on every event), the clone tests needed a temp folder that can clone | fix `315cbbf1b`, `909bfef78`
  - 2026-11-26 | thin-check | Antigravity ACP subprocess fixture (the runtime launches the POSIX shebang directly; the fixture test originally also selected Windows) | fix `8ce858d70`

## L-025 · A workflow that repeats a step of `ci.yml` copies its environment, and a test compares the two
- Rule: a new or changed workflow (release, nightly) that runs a step `ci.yml` already runs (typecheck, `npm ci` for the
  relay, the heap size, timeouts) takes the same environment, install steps and job limits, or says in a comment why it
  differs. A job that is only a gate (plan, release check) never has `continue-on-error`. A release candidate is not
  re-running what CI already ran green on the same commit; the plan job requires that green run. The workflow's steps
  are tested by running the checker (`release-check.test.mjs`).
- Why: the first v3 tag build died in `npm run typecheck` (out of the default heap, exit 134) because only `ci.yml` had
  `NODE_OPTIONS=--max-old-space-size=6144`; twelve tests failed because `release.yml` never installed the relay's
  dependencies; the full unit suite on the release runner took 65 minutes of a 75-minute limit; a `continue-on-error` in
  the plan job would have let `needs: plan` pass on a failed plan.
- Tags: build
- Status: open · days 2 of 3 (2026-11-18, 2026-11-19)
- Evidence:
  - 2026-11-18 | rework | (no review file; commit messages) CI got the macOS typecheck heap, relay deps and job timeouts; the Antigravity helper pin failed on a runner with another Xcode | fix `12896c576`, `0fdb17b3c`
  - 2026-11-18 | rework | (no review file; commit message) the v3.2.3 tag build: the release typecheck ran out of memory (`release.yml` lacked the heap `ci.yml` had) | fix `2f776b9a5`
  - 2026-11-19 | rework | (no review file; commit messages) the same tag build: relay deps missing for `test:unit`, a 65-minute suite, plan job without the green-CI check and with `continue-on-error` | fix `630ad1ffa`, `697aca52b`, `27c0aafc3`

## L-026 · A golden is read for its content before it is pinned, and a value used at module load is defined before its first use
- Rule: after a golden is recorded (by the change that adds it or a re-record), the author reads the recorded text once
  for `undefined`, `[object Object]`, empty sections and placeholders, and the test that pins it states what must
  appear in it. A constant that another constant uses at module load is declared above the user (a `const` read before
  its line is a temporal-dead-zone error or an "undefined" in a template string).
- Why: the M4 Claude app-tools golden was recorded while `ROUTINES_DETAIL` was not yet initialised, so the golden held
  the word "undefined" and the test happily matched it; only the remote run's received text showed the module-load error.
- Tags: test
- Status: open · days 1 of 3 (2026-11-20)
- Evidence:
  - 2026-11-20 | thin-check | (no review file; commit messages) `ROUTINES_DETAIL` was defined after `APP_TOOLS` (load-order error found by the remote run); the golden recorded earlier ended in "undefined" | fix `903b5e460`, `ce8f6b243`

## L-027 · A speed shortcut (skip, delta, optimistic update) names the state it leaves out, and a test makes that state matter
- Rule: a change that makes something faster by skipping work, sending only a difference or showing the result before
  the answer comes back lists in its note what that shortcut does not carry (the component list, a worker's state, a
  value the echo holds), and has a test in which exactly that state changes during the shortcut. A snapshot that omits
  a field means "unchanged", never "empty".
- Why: the start-up re-projection skipped unchanged workers and crash-cut workers stayed "running"; the bot switch
  snapshot that sent the component list only when its version changed could empty the renderer's list; the optimistic
  tab pick was undone by an unrelated `settings.updated` echo.
- Tags: ui, wire, test
- Status: promoted → CS-19 (days 3 of 3: 2026-11-18, 2026-11-19, 2026-12-10; the independent Sonnet re-review of this branch on 2026-12-12 verified the rule and its three days and approved it; promoted 2026-12-12 per lessons-retro §5; the number CS-19 was reused because the earlier L-021 draft with that number never entered main)
- Evidence:
  - 2026-11-18 | rework | (no review file; commit messages) the start-up re-projection skipped unchanged workers and the review found crash-cut workers stayed "running" | fix `97bdfe17`, from `1a7135ac`
  - 2026-11-19 | rework | (no review file; commit messages) the switch snapshot that leaves the component list out emptied the renderer's list; probes for the epoch in the version and a library event during the snapshot | fix `5d0e2f5c9`, from `120488d0d`
  - 2026-11-19 | rework | (no review file; commit messages) the optimistic main tab pick: an unrelated `settings.updated` holding the old value dropped the picks on their way; the newest echo must answer the older picks too | fix `679842187`, `c02706b41`, from `262331390`
  - 2026-12-10 | rework | (no review file; `.bot/archive/2026-12.md` lines 19758, 19785) the bot switch no longer re-read everything: a deleted bot stayed in the sidebar (the full re-read used to clear it), a turn that ended in the gap after the read showed "running", a restore from backup showed the old state, and a failing new read command failed the whole switch | fix `b478e7017`, `41f0796b5`, from `2fb475cde`, `d6791ab5f`

## L-028 · Code that depends on which files sit beside which bundle folder gets a test that derives the folders from the build inputs
- Rule: when a bundle reads a file from its own folder (a helper, a data file), a test derives the list of bundle folders
  from the build inputs (the entry points in `build.mjs`) and checks that every folder holds every file it needs in
  the build output; a test that runs from the source tree does not count.
- Why: `build.mjs` placed the Antigravity helper only beside `out/server/`, but the packaged `out/main-v3` bundle
  reads it from its own folder, so every Botling 3 build failed Antigravity validation ("Bundled Botling helper is
  missing"); the tests ran from the source tree and passed.
- Tags: build, test
- Status: open · days 2 of 3 (2026-11-19, 2026-12-15)
- Evidence:
  - 2026-11-19 | thin-check | (no review file; commit messages) `build.mjs` placed the Antigravity helper only beside `out/server/`, but the packaged `out/main-v3` bundle reads it from its own folder: every Botling 3 build failed Antigravity validation ("Bundled Botling helper is missing"); the tests ran from the source tree | test `9919f49fd`, fix `c3f260099`, `d2edbb238`
  - 2026-12-15 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 26491, 26496; commit message of `519943d24`) after-the-fact review of the report plugin removal (P1): the folder the packaged and the development app read the chat diagram files from had no test; a wrong path would draw no Mermaid or chart in the packaged app without an error; `chatVisualDir()` is now tested against the folder electron-builder's `extraResources` builds | fix `519943d24`, merge `0764f7ea1`

## L-029 · A size cap on a hand-over is checked against the largest real input, and a refused hand-over is retried or shown, never left blank
- Rule: when a wire or store caps what it takes (page size, message size), a test feeds it the largest real input (the
  library's biggest component page, not a toy string) and checks it passes; when a hand-over is refused or lost, the
  receiver retries or shows the reason, and a test makes the hand-over fail once and checks the visible result.
- Why: the editor wire refused any component page over 200 000 characters, but the library's inline-chart page alone is
  about 214 000; `nativeChat.post` returned false, the frame never got a page and stayed a blank box that the chat page
  counted as built. Failure paths then needed two more fixes (a failed reload dropped the page, two hand-overs at once).
- Tags: wire, ui, components, test
- Status: open · days 2 of 3 (2026-11-20, 2026-12-08)
- Evidence:
  - 2026-11-20 | thin-check | (no review file; commit messages) component pages over 200 000 chars refused and never loaded, no retry, blank frame; then a frame that could not be handed over showed nothing, and a failed reload dropped the old page | tests `39fd24870`, fixes `fcf9b4fd9`, `56d33d2ba`, `277eaa11d`, merge `aa603388a`
  - 2026-12-08 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 14150–14153, 14386) a plugin page too large to hand over stayed at the loading text with no error | fix `48d6a8b6e` (a line over 4 MB still cannot be attributed to a request ID: pending `load` requests are kept, and every pending non-`load` request fails), merge `57c6aa5d8`

## L-030 · UI code that relies on a CSS token, class or event checks that it exists on the surface where it runs
- Rule: a style or script that reads a custom property (`--hover`), toggles on a class (`.hovered`), waits for an
  event, or depends on a stylesheet another page supplies must be checked against the page or file it ships in (the chat
  page, the Board, a native view, a standalone exported file), not the page where it was first seen. A test loads the real stylesheet or mounts the real component for that surface; a token added to one
  surface is listed in the token test of every surface that reads it.
- Why: the compact chat CSS used `--hover`, which the chat page does not define (it reads `--chip`), and the card
  toolbar's figure bars waited for a `.hovered` class that only Board tiles, pins and floats set, so they never
  appeared in the chat; `tokens.test` also did not know the three new chat spacing tokens; the former report plugin's standalone diagram SVG (its `--diagram` command; the plugin was removed on 2026-12-15) came out without the CSS and fonts that the report page normally supplies.
- Tags: ui, web, test
- Status: promoted → CS-16 (days 5: 2026-11-21, 2026-11-22, 2026-12-06, 2026-12-10, 2026-12-12; seen after promotion on 2 days (2026-12-10, 2026-12-12); proposed again 2026-12-06 after the first proposal `c0fc68d8f` was reverted in `f6fa842bd` because its Check named only `<style>` and `@font-face`; independent Opus review passed 2026-12-06; the rule wording was widened on 2026-12-06 to cover a stylesheet a standalone file needs)
- Evidence:
  - 2026-11-21 | thin-check | (no review file; commit messages) `--hover` used where the chat page reads `--chip`; the card toolbar's bars followed a `.hovered` class the chat never sets; the new spacing tokens were missing in `tokens.test` | fixes `85bca7648`, `15c630ea6`, `fc45371f5`
  - 2026-11-22 | thin-check | (no review file; commit messages) the Chat style icon's tooltip sat on `.qs-current`, which the opacity-0 select covers, so it never showed; the sticky question row's opaque ground hid the `.row.flash` it covers | fixes `4d2997a1a`, `3f5b4abc0`, merge `119f66578`
  - 2026-12-06 | thin-check | (no review file; archive lines 11344–11352, Claude Sonnet review of 00:32, blocker B1) `core-v5/plugins/report/cli/build-cli.ts` `--build-report --diagram` called `renderDiagram()` directly, so the standalone SVG lacked the `<style>` (`DIAGRAM_CSS` + handwriting + math CSS) that the page embedding it supplies, and came out as unstyled black shapes; the fix adds `renderStandaloneDiagram` and widens `report-file.test.ts` with `<style>` and `@font-face` assertions | fix `020a0b19f` (on main)
  - 2026-12-10 | rework | (no review file; `.bot/archive/2026-12.md` lines 16849, 16866, 16927) the inline `html_render` card was packaged and installed without being looked at in the app; its wrapper inherited the generic component page's dark default, so on a light chat a transparent chart sat on a near-black canvas with dark blue text (contrast 1.46:1), and the owner flagged it | fix `e2fd7ce57` (branch `bot/inline-chart-color`, not on main; its check is the manual `desktop/test/manual/html-render-colors.cjs`, `53079e2f8`)
  - 2026-12-12 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 22281, 22327) research tickets redesign review: the ticket stylesheet had no token for Antigravity, so its mark took Codex's colour; the fix registers `--agy` in `Web/src/tokens.css` and `Web/test/tokens.test.ts`. The same run showed `--orange`, read by the inline cards in `Web/src/chat/08-inline-cards.css`, was not in `tokens.test.ts` (the commit that added it was not traced) | fixes `4255ca3a3`, `5d65e5050`, merge `a971dd71d`

## L-031 · A busy or pending state names every way it ends, and a test drives each one
- Rule: code that shows "busy", "waiting" or holds a report until something answers lists in its note every way the
  wait ends (answer, dropped, stale on arrival, failed, limit reached, process gone) and has a test that drives each
  one to the idle or final state. A limit is checked by its own timer, not only when some other event happens to run.
- Why: a summary press whose summary the plugin dropped stayed busy and then said "failed"; the 120 s limit was read
  only while the page sorted, so an unanswered press kept spinning; a summary already stale on arrival answered
  nothing; a worker that ended its turn with a background command running was reported done and its real report went
  to nobody.
- Tags: ui, test
- Status: proposed → CS-13 (days 12: 2026-11-18, 2026-11-22, 2026-11-26, 2026-11-28, 2026-12-04, 2026-12-05, 2026-12-06, 2026-12-08, 2026-12-10, 2026-12-12, 2026-12-14, 2026-12-15)
- Evidence:
  - 2026-11-18 | rework | (no review file; commit messages) the Monitor report fix: a timer cut off a wake turn that was still working, then a held report was lost to a failed turn or an API retry | fixes `0ea2a290`, `2e1bba6b`, `128a112a`, merge `99d59ba5`
  - 2026-11-22 | rework | (no review file; commit messages) a worker's background command ended the turn as completed and the wake turn went to nobody; the live row said "not delivered yet" for a command | fixes `52b31cefc`, `a473b01fa`, merge `4381b1fc7`
  - 2026-11-22 | rework | (no review file; commit messages) board-manual-summary review: a dropped summary left the press busy then "failed", the 120 s limit was never read without a sort, a stale-on-arrival summary answered nothing | fixes `83d36d0ff`, `1ea86b791`, merge `5891db974`
  - 2026-11-26 | rework | native Claude worker (a verified command could complete without a terminal report; reconciliation now handles expiry, late report, stop and supersession for that command) | fix `db87048fe`
  - 2026-11-28 | rework | (no review file; commit message and diff) source preview over the native transport: a request the transport refused to send left the run busy; it now settles so the press can send again, and a test drives both chat transports | fix `bbfc00e1e`
  - 2026-12-04 | rework | (no review file; commit `67e91021b` diff and tests) a workflow finish tool stopped its own calling head before its receipt returned, so the caller's turn could not end normally; the receipt is now acknowledged on the live caller once, a retry shares it, and a chat send waits behind a turn with a finish pending (`current.workflowFinish`); tests "drains workers and acknowledges finish on the live caller once" and "checks the parent is still active after draining the workers" | fix `67e91021b`
  - 2026-12-04 | rework | (no review file; commit `e4f74a793` diff, branch only) a Workflow Start that failed before anything was dispatched left the approved plan in `ready` with no way out; it now returns to `pending` so the user can revise or confirm again (same day as the entry above, so the day count stays 5) | fix `e4f74a793`, merge `cca2a1d9a` (`bot/board-snapshot-workflow-m1`, not on main)
  - 2026-12-05 | rework | (no review file; commit `e6727ba24` diff, tests in `core-v5/test/daemon.test.ts` and `fixtures/engine.mjs`) the Antigravity ACP adapter awaited `session/prompt` with no end for "the process exited during the turn", so a dead engine left the turn pending; it now races the request against the process group's exit and fails the turn | fix `e6727ba24` (on main)
  - 2026-12-06 | rework | (no review file; commit messages `0ca6fe4d8`, `8ec3a989a`) Core v5 permission switch: the first fix put changed projects back only after a known failure; the next round listed a project for rollback before its change goes out, so an uncertain end (502, dropped socket) is put back too; an approval card closed by a change notice is corrected to "Answered elsewhere" when Core v5 then refuses the decision (409/404) | fix `8ec3a989a`, from `0ca6fe4d8`
  - 2026-12-06 | rework | (no review file; archive lines 12927–12939) hot-reload review B1: a local Core that had exited non-zero made `stop()` rethrow the same error each time, and `pool.close()` cached its rejected promise for ever, so "restart Core" and "restart app" stayed dead; the test log of an earlier state of the fix (`20261206-162946-82536-bae8db4e.log`, 1 test failed: the rejected shutdown promise was not reused) is for a commit that is on no branch | fix `186f6c459`, merge `d1d77914b`
  - 2026-12-08 | rework | (no review file; `.bot/archive/2026-12.md` lines 15482, 15486) after "Stop now" every later hand-off was silently dropped until restart; a hand-off whose result turn failed left the progress row on screen | fix `90b81f8a0`, merge `c8db482f1`
  - 2026-12-10 | thin-check | (no review file; review report of `932c84523`, lighter findings) the `html_render` card's read had no end for a reply that could not be decoded: `atob` threw and the card waited out its 15 s timeout, and the chat-frame side had no test | fix `420fe8255` (on main, `html-render-transport.test.ts`)
  - 2026-12-10 | rework | (no review file; `.bot/archive/2026-12.md` lines 20162, 20707, 20719) updater: the old app was reopened during the copy, so the new build never came up and the install rolled back after 120 s; the first fix still left the user with no app when an install failed (the old version was put back but not reopened) and had dropped two older clean-up steps | fixes `ebd65b8f4`, `b0052efb5`, merge `5fc26b3da`
  - 2026-12-12 | rework | (no review file; `.bot/archive/2026-12.md` lines 21777, 21809) research tickets: a ticket could stay "sending" for ever when the app died mid-send (no retry button), a send that failed at once stayed "unsure" instead of "failed", and a lock left by a killed worker was never cleared | fixes `e5888655e`, `1d52c5799`, merge `2ba19432d`
  - 2026-12-10 | rework | (no review file; `.bot/archive/2026-12.md` lines 18302, 18345, 18384) the forwarding channel of an `@` request: it closed after a progress line, woke nobody on stop, cancel or restart, sent a false "no result" on hot update, and lost the channel of a turn that a restart interrupted | fixes `5cf05d99b`, `55bc369f5`
  - 2026-12-12 | rework | (no review file; `.bot/archive/2026-12.md` line 21864) the worker report digest on unmerged `bot/ticket-digest`: for Claude a report stayed "sending" for ever after a stop before the reply, an API error at the start or an app crash, and a main bot that never started made the reports resend without limit | follow-up commits `0001cbb44`, `57ef6c475` (no review of them found)
  - 2026-12-12 | rework | (no review file; `.bot/archive/2026-12.md` lines 21910, 21929) worker report digest re-review: a transient API failure was retried at once, so the retry limit ended before the failure could pass; it now waits the first API retry delay before resending, and a report that runs out of attempts notifies the one who gave the task | fix `8af15a435`, merge `6c2fa0b22`
  - 2026-12-12 | rework | (no review file; `.bot/archive/2026-12.md` lines 22281, 22344) research tickets redesign review: before the first list arrived the tab showed "no tickets yet"; it now shows "loading", a load failure shows the error and retries, and only a known empty list shows the first-use screen | fix `4255ca3a3`, merge `a971dd71d`
  - 2026-12-14 | rework | (no review file; `.bot/archive/2026-12.md` line 23011) plugin host load: when a plugin could not load, the pinned card stayed on "updating…", and once the retries ran out nothing tried again until a restart (now a slow retry every 60 s and a failed state that keeps the old data) | fixes `a952c31ef`, `bee50f61b`, merge `ace429886`
  - 2026-12-15 | rework | (no review file; `.bot/archive/2026-12.md` line 25970) research tickets in-place reply: if the main bot failed halfway the report stayed dimmed for good, and with two replies pending the answer was written to the wrong one | fix `0cf685490`, merge `20d562653`

## L-032 · Verify an external CLI's file-discovery and path-containment contract against the real binary, not only unit tests of our own writer
- Rule: when Botling writes config, skill or profile files for an external runtime or CLI (Claude, Codex, Antigravity
  ACP), verify the exact layout, filename and symlink/containment rules against the real binary (or its pinned source)
  and record that probe in the card note; unit tests that only assert what our own writer emitted do not prove the
  runtime reads it.
- Why: `writeAgySkills` (`8154bf918`) wrote `<GEMINI_HOME>/config/skills.json` and unit tests passed for 19 days while
  Antigravity ACP 1.4.3 never read `skills.json` at all — its `resolve_skills_paths` scans
  `<GEMINI_HOME>/config/skills/<skill>` one level deep and `make_safe_view_file` rejects symlinks whose realpath escapes
  `GEMINI_HOME`, so every plugin skill was silently missing on Antigravity heads and workers.
- Tags: fs, test
- Status: open · days 1 of 3 (2026-11-24)
- Evidence:
  - 2026-11-24 | thin-check | (no review file; commit messages, remote-test log `.bot/remote-test-logs/20261124-153635-95581-9a835720.log`) `writeAgySkills` (`8154bf918`) wrote `config/skills.json` instead of materialized real files under `<GEMINI_HOME>/config/skills/<skill>`, and unit tests only asserted `skills.json`; all plugin skills were undiscovered by ACP 1.4.3 until materialized | test `9a835720e`, fix `3bce0d238`

## L-033 · Confirm the old process group has exited before handing its work to a replacement
- Rule: keep the retiring process group tracked until exit is confirmed. A test holds a descendant alive during shutdown and checks that the replacement starts only after the group exits.
- Why: sending the stop signal or observing the direct child close can leave descendants alive while a queued turn or another engine starts.
- Tags: wire, test
- Status: promoted → CS-15 (days 3: 2026-11-25, 2026-11-26, 2026-12-04)
- Evidence:
  - 2026-11-25 | rework | Claude SDK stop (the direct child could close first; the fix keeps the group in the ledger and the next turn queued until exit is confirmed) | fix `9d68e902b`
  - 2026-11-26 | rework | Codex T3 engine handoff (switching engines needed to wait for the retiring Codex group; the handoff test exercises this path) | fix `f8fd79af4`
  - 2026-12-04 | rework | (no review file; commit `e4f74a793` diff and its tests, branch only) Antigravity Workflow planner handover: Start waited only `terminate(1_000)` and `planner.running`, so the execution turn could start while the planner's ACP group was still exiting; it now waits for the exit notification and `groupConfirmedGone`, refuses `ensureHead` while the planner retires, and tests hold execution until ACP reports exit and keep a plan revisable after a timed-out Start once the group is confirmed gone | fix `e4f74a793`, merge `cca2a1d9a` (`bot/board-snapshot-workflow-m1`, not on main)

## L-034 · A new command or stored field is tested through the real entry: the dispatch table, a reload from disk, the real producer of its input
- Rule: a new command is sent through the table that routes it (scopes and routes), not by calling the core method; a
  new stored field is read back by a store rebuilt from disk; a migration step that needs a map or a file from an
  earlier step is tested with that step's real output.
- Why: tests that called the core directly passed while the tab-bot menu would fail in the app and the tab binding was
  lost on restart; the Board migration's Main-bot merge did nothing because the real importer's map had no such id.
- Tags: wire, import, test
- Status: open · days 2 of 3 (2026-12-08, 2026-12-09)
- Evidence:
  - 2026-12-08 | thin-check | (no review file; `.bot/archive/2026-12.md` line 14482) the 5 old Main pin cards would not have been merged by a real import: the importer's map did not contain the new Main bot id | fix `b6aee6ef9`, merge `57c6aa5d8`
  - 2026-12-09 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 16000, 16036–16037) `tabs.list` and `tabs.bind` were in neither `COMMAND_SCOPES` nor `COMMAND_ROUTES`, and the binding was not written on save; two read-only reviews passed both over | fix `2eb76e7b3`, merge `9fb823c32`

## L-035 · A rewrite of a flow keeps every guard and clean-up step of the code it replaces, or says which it drops
- Rule: a change that rewrites or reorders an existing flow (an installer, a delivery path) lists the guards and clean-up steps of the old code and shows where each one went; a step that is dropped on purpose is named in the note. A test covers each guard that moved.
- Why: the updater's first fix did not reopen the old app when an install failed and removed two forced-close steps; the worker report digest rewrite dropped the check that refuses to write when a bot's chat file cannot be read.
- Tags: test
- Status: promoted → CS-20 (days 3: 2026-12-10, 2026-12-12, 2026-12-15); the 2026-12-14 case left out (see the watch list)
- Evidence:
  - 2026-12-10 | rework | (no review file; `.bot/archive/2026-12.md` lines 20719, 20735) installer review: after a failed install the old app was restored but not reopened, two forced-close steps were gone, and a lost connection to Botling could crash the background program | fix `b0052efb5`, merge `5fc26b3da`
  - 2026-12-12 | rework | (no review file; `.bot/archive/2026-12.md` line 21877) worker report digest review: the guard "do not write when the bot's chat file cannot be read" was lost in the rewrite, and deleted program notes had to be put back | follow-up commits `0001cbb44`, `57ef6c475` (no review of them found; branch not merged)
  - 2026-12-15 | rework | (no review file; `.bot/archive/2026-12.md` lines 25823, 25945) default worker review: the rewritten tool description dropped the sentence that tells a bot to use only the models of its engine, in both the Claude and agy versions; it was put back | fix `199373982`, merge `355920348`

## L-036 · A new default, auto-detection or clean-up rule is tried against the data that already exists, not only a blank or fresh state
- Rule: a change that adds a default, an auto-detect or a retention rule lists the fields and markers it reads and shows, with a test built from real or recorded existing data, what it does for a record that predates it (a saved legacy value, a folder with no end marker). A rule that would act on none of the existing records, or on a wrong one, is a finding.
- Why: the Antigravity runtime auto-detect worked only when the saved path was empty, so users with a saved legacy path stayed on the old version; the ACP worker folder clean-up required an "ended" marker that none of the 704 existing folders had, so it would have removed none, and the review found it only by looking at the real folders.
- Tags: test
- Status: open · days 2 of 3 (2026-11-24, 2026-12-14); CS-21 proposed 2026-12-15 and reverted (`2432e5f99`) at the first review: the 2026-12-15 case, a newly written TeX parser reading prices as formulas, is a fault in the new parser and not a rule meeting data that predates it, so it is not a third day (watch list)
- Evidence:
  - 2026-11-24 | thin-check | (no review file; commit message of `062444c94`) `agyRuntimeChoice` in `3026cc80c` auto-detected the user-level agy binary only when `agyAcpPath` was empty, leaving users with a saved managed 1.4.3 path on 1.4.3 and Settings copy naming only 1.4.3 | fix `062444c94`
  - 2026-12-14 | rework | (no review file; `.bot/archive/2026-12.md` lines 22587, 22589, 22609) ACP worker WAL and folder clean-up review (FIX FIRST): the 704 existing worker folders had no "ended" marker, so the 14-day rule would have cleaned none; the re-review's calculation on the real data found only 4 of 704 older than 14 days (archive line 22609) | fixes `dfe5ab380`, `d7d49779c`, merge `0b453fc61`

## L-037 · A clean-up names the exact things it may remove, and a dry run that lists anything else stops it
- Rule: a clean-up job (worktree or registration removal, a retention rule, a folder sweep) names every target it may remove by id or path and removes only those, never with a global `prune`. It reads both stdout and stderr of its dry run and stops when the dry run mentions anything outside its list. A retention rule keeps one record of each state it must not remove, and a test shows it stays.
- Why: the finished-agent age limit retired idle workers that could still be followed up; a worktree clean-up judged only the stdout of its dry run, missed an out-of-scope stale registration on stderr, and its later global prune removed it (branches and commits were unchanged, but unsaved files in that folder could not be confirmed).
- Tags: fs, test
- Status: open · days 2 of 3 (2026-11-21, 2026-12-14)
- Evidence:
  - 2026-11-21 | rework | (no review file; commit message) the finished-agent age limit retired idle workers that could still be followed up | fix `cb38ad176`
  - 2026-12-14 | thin-check | (no review file; `.bot/archive/2026-12.md` lines 22637, 22639) 04:00 worktree clean-up: the dry run had already listed a stale registration outside its scope, the script read only stdout, then ran a global prune that removed it; nothing was rebuilt | fix none (registration not rebuilt)

## L-038 · A new or changed plugin declaration updates every test row, golden and pinned expectation that lists plugins or declarations, in the same commit
- Rule: a commit that adds a built-in plugin, a plugin request or a permission searches the tests and goldens that print the plugin list, the request table or the declared permissions (for example `plugin-requests-table.test.ts`, `builtin-plugins.test.ts`, the manifest-errors and settings-slots DOM goldens) and updates them in the same commit; the final confirmation after the merge is not where this is first found. Different from L-021 (a call to an app feature that was never declared).
- Why: the private ticket delivery request had no row in the requests table test and the Terminal declaration test still pinned the old value (found only after the merge); the tickets plugin was added to main without its entry in two DOM goldens, which stayed stale for three days until the report plugin removal regenerated them.
- Tags: test, components
- Status: open · days 2 of 3 (2026-12-12, 2026-12-15)
- Evidence:
  - 2026-12-12 | bad-merge | (no review file; `.bot/archive/2026-12.md` line 21830, diff of `045b75ff8`) the private ticket delivery request had no row in `plugin-requests-table.test.ts`, and `builtin-plugins.test.ts` still expected the old Terminal declaration; both found only in the final confirmation after the merge | fix `045b75ff8`, merge `2ba19432d`
  - 2026-12-15 | bad-merge | (no review file; commit message of `be4a361bf`) the manifest-errors and settings-slots DOM goldens never had `botling.tickets` (added in `5c9425c8d` on 2026-12-12); regenerated with the report plugin removal | fix `be4a361bf`, merge `0764f7ea1`

## Watch list (seen once, not a lesson yet)

- A resume of an already-settled worker run left its sidebar row dismissed: the same-run restart segment did not reopen the row, and only a review probe failed (`.bot/remote-test-logs/20261201-010505-63346-3025c239.log` PROBE-1, fix `d2fd529b3`, 2026-12-01). Becomes a lesson if a second reopen case is missed.
- Plugin names matched by prefix: a `write` plugin `my` could run `my.plugin`'s commands
  (`M5-15-review.md` F2, fix `912d34c5`). Becomes a lesson if a second name-prefix bug shows up.
- One helper copied into three files (`isPackagedElectron()`, `M6-07c-review.md` F3, fix `e7580d9d`).
- Merging an old branch whose history held private host names, then resetting main (2026-11-15, chat of 17:35;
  `bot/v3-remote-test-clean` was merged instead). Becomes a lesson if a merge brings private strings in again.
- A speed shortcut that skips state it must still report: now L-027 (second case 2026-11-19).
- A fix for a failing assertion that deletes it instead of finding the cause (`f984deeb`, 2026-11-17; the assertion
  guarded L-019). Recorded under L-019; a second deleted assertion makes it a lesson of its own.
- Rebuilding a path from its nearest existing ancestor cut a character: `realFolder` dropped the first letter of a
  missing part under `/` (2026-11-17, fix `f04de7ff`; moved off L-001 at the second review, since resolving with
  `realpathSync.native` would not have prevented it). A second off-by-one in path joining makes it a lesson.
- Repository counts in tests: L-011 records the stale line count on 2026-11-19. L-021 records the dependency-board repin on 2026-11-18. The semantic-assertion change in `90c95f81b` replaced those board totals with registry membership checks under CS-04.
- A cleanup or retention rule that removes more than it should: now L-037 (second case 2026-12-14; first case `cb38ad176`, 2026-11-21).
- A status check written twice in two places that disagree on order: `groupOf` checked attention before done, and
  `sub-bot-nav` had its own filter (2026-11-20, fixes `d4b50abf5`, `817406d76`, merge `dd175d398`). Becomes a lesson if a
  second duplicated status check drifts.
- A check that throws must cover, not reveal: the overlay area of the title-bar hover that threw or was not finite left
  native views uncovered (2026-11-21, fix `7e57614ac`). Counted for L-009 only if a second overlay or layout check
  fails open.
- Test edits to follow a UI change that were never run: the e2e specs for the compact chrome ("unverified: e2e runs in
  the pre-release full suite", `cff2ebc30`) and the chrome probes "written by reading the code; not run"
  (`e9b692e80`, 2026-11-21). Becomes a lesson if the pre-release run finds one of them broken.
- A new kind of entity must be checked against every list that enumerates entities: the /discuss room was an `agent.targets` candidate, took `agent.move`, appeared in the @ names and briefed the main bot when closed (2026-11-23, fixes `3da89cbfe`, `20804add6`, `f169ee039`). Becomes a lesson if a second new entity kind (an ephemeral or hidden bot) leaks into a list.
- A fix that depends on a value Chromium or Electron derives indirectly: `outerWidth / innerWidth` for the page zoom broke with a docked DevTools and was replaced by `webFrame.getZoomFactor()`; the traffic-light rules were also not limited to macOS (2026-11-22, fix `41371eb90`). Becomes a lesson if a second platform or environment value is derived from another number.
- A mutation batch that stops at the tree check because the worktree holds an untracked `node_modules` link (2026-11-22, `0d67831ae`). Becomes a lesson if a second harness setup failure of this kind voids a batch.
- Auto-detection or a new default tested only with blank settings misses existing persisted legacy values: second case 2026-12-14, now L-036 (first case `agyRuntimeChoice`, `3026cc80c`, fix `062444c94`, 2026-11-24).
- A gate API whose callback runs even when its companion predicate returns `false` trips callers that assume the predicate gates the callback: `UnifiedMcpAggregator` (`4270b0c96`) called `checkApproval` whenever supplied even when `requireApprovalFor` returned `false`, so `T3AgyHead` and `T3AgyWorkerAdapter` (`b4a9eb8b0`) hung or denied auto-allowed built-in Botling MCP tools on their first remote-test run (`.bot/remote-test-logs/20261125-025623-81273-b4a9eb8b.log`, 2026-11-25, fix `4dc683911`). Becomes a lesson if a second two-callback gate API splits allow/deny rules across callers.
- A per-sample startup budget (`startup-budget.test.ts`, limit 2080 ms per sample) failed twice on 2026-12-02. First, on main commit `b5d2abebb`: 2325.78 ms (`.bot/remote-test-logs/20261202-014311-52682-b5d2abeb.log`). Second, in a review batch run (`.bot/remote-test-logs-review/20261202-014014-41468-f18be5ba.log`): lines 12–15 compare branch and base, two rounds each with three samples per round, totals 2112–2194 ms, every sample above the 2080 ms limit, so the base measured the same as the branch; lines 63 and 78–79 show the budget test failing at 2148.6454 ms. The comparison shows the limit is exceeded on base and branch alike in these runs; it does not by itself show why, and no product action was taken. Kept apart from L-014 (not counted there). Separately, the P12 warm-up `botlingd did not stop cleanly (SIGTERM)` (`P12.md` line 18) is an unresolved harness observation, not a latency sample.
- A test fixture whose size mock gave a wrong reading: the drag-resize test for the docked workflow chat started with two mocks, a prototype-wide `getBoundingClientRect` of 900 wide and a child-column mock of 380. The first run `6ae6285e3` (a reproduction test before the fix, by design) failed on a missing `separator`, before any size assertion ran. The second run, of the implementation `6a92c2a2a`, got `440px` where `460px` was expected (`.bot/remote-test-logs/20261203-213746-19256-6a92c2a2.log`, 2026-12-03). `2f760d762` changed the one mock to answer per element (child 380, everything else 520), so the expected value is always `460px`; the integration test `93e61518e` then passed (`20261203-215848-44749-93e61518.log`). Test-only fix, the implementation was right. Low severity, seen once. Becomes a lesson if a second size mock causes a wrong reading.

- A shared chat row cannot say which head owns the authorization state for a card, so a guard has to ask every head: in the mobile card-scope check the app-callback maps were registered on the primary head (F1 reproduction: `bot.appNotice` forwards to the primary) while the check looked at the partner's maps and got an empty map, so a bot with a partner head gave `reply` where a single-head bot refused; a partner head can also offer picks (`offerPicks`, test T3 in `s2-rereview-r1-report.md`), so the owner differs by card kind and the check must not assume either head (`s2-review-report.md` F1, fix `3e1f7cdcf`, 2026-12-04). Recorded for L-009 as a missing value that allowed, and for L-010 as an unprotected guard. Becomes a lesson if a second guard has to find which head owns a card or row's state.
- Two spellings of one id must not collide: step ids were cut at 200 characters and collided (`461fa987f`), then hashed (`01a728fe8`, Codex review of 2026-12-06 22:12), then a raw id that looked like an encoded one (`#` plus a hash) could still equal it, and the short and long namespaces had to be told apart (`31e008c39`, review of 22:17; archive lines 13827–13831). Three rounds on one day (2026-12-06). Becomes a lesson if a second encoding scheme lets raw and encoded values collide on another day.
- A test that pins a default or a behaviour is updated with the change, and one that relies on a default pins it: `core-pilot.test.ts` expected a PATCH body without `permissionMode` after `8ac123aa3` made `workspace-write` the default (`.bot/remote-test-logs/20261206-210142-14085-8ac123aa.log`, 1 failed; the next run `20261206-210202-14631-e41a8c96.log` passes); `core-pilot-surfaces-ui.test.ts` expected three links where the sidebar commit (log `20261206-191426-29189-19dfd2a9.log`, 1 failed; the fix is in `d91c871bb`, whose log `20261206-191502-30517-d91c871b.log` passes) adds a fourth; three single-slot worker tests had to be pinned with `maxConcurrency: 1` after a review (`3247e8b28`, archive line 13531; no failing log was read). All 2026-12-06; the failing runs were caught before merge. Becomes a lesson on a second day.
- A grant wider than it needs: `workspace-fs` effects could write `.bot/routines.cron` and so leave the plugin's own folder; narrowed to `.bot/plugins/<pluginId>/` after review (`097718458`, archive line 13560, 2026-12-06). Also in the same review round: a `Notification` object not kept, so a click did nothing after garbage collection (`5b1c57482`, archive line 13543). Each seen once; become lessons on a second case.
- A mutation-check harness committed into the product branch (v5 Note, removed in `29540e24b`, 2026-12-08). A second one makes it a lesson.
- An identity compare of an object that a refresh replaces refused a valid approval (v5 Board, fix `b6aee6ef9`, 2026-12-08).
- `html_render` documents have no deletion path: `html-render-<id>.json` stays on disk after the chat is cleared (review of `932c84523`, 2026-12-10, seen by search, no fix). Becomes a lesson if a second per-reply file is left behind.
- A permission change turned a capability on where the host had no handler: Note cards could "save" and the value was thrown away (review of `plugin-perms`, fix `dbeb64f55`, 2026-12-11). Seen once.
- A migration let a new default delete a binding the user had set (tab arrangement review, fixed in `652fba3bd`, 2026-12-11). Seen once.
- A new plugin request without a row in the requests table test, and a permission change that left its pinning test red (2026-12-12, fix `045b75ff8`): now L-038 (second case 2026-12-15).
- `/chart` code added a sentence that told the model to pick a recipe, against the skill's own "design freely", and lessons agreed in chat were to be written into the app's copy of a skill, which an update overwrites (review of the chart skill, `.bot/archive/2026-12.md` line 19171, 2026-12-10). Seen once.
- A new preview warning ("the text grows when the chart is widened") fired on charts that re-lay out instead of scaling; 3 false positives reproduced in review (`.bot/archive/2026-12.md` line 20630, 2026-12-10, fix `320fc71f2`). Seen once.
- A page chose an engine icon by guessing from a worker's name, and showed the wrong engine when the guess failed (research tickets redesign review, `.bot/archive/2026-12.md` line 22281, fix `4255ca3a3`, 2026-12-12). Seen once.
- A synchronous WAL write-back at worker exit could stall the app for a fraction of a second to seconds on a large WAL; large ones are now deferred (ACP worker clean-up review, `.bot/archive/2026-12.md` line 22587, fix `d7d49779c`, 2026-12-14). Seen once; becomes a lesson if a second exit or quit path does a large synchronous job.
- Two Web colour tests were not run in two tries of the final confirmation of the tickets redesign (`.bot/archive/2026-12.md` lines 22347, 22351, 2026-12-12); a changed test setting ran them and they passed (lines 22357–22359). Recorded in L-011 as "not run"; a lesson if a second final confirmation misses a test folder.
- The every-tab preview was first tested only on a simplified sample card; run on the real kit sample, two inner tab pages were never captured and 7 of 8 pictures were duplicates (`.bot/archive/2026-12.md` lines 25296, 25510, fix `ee504a354`, 2026-12-15). Becomes a lesson if a second feature for real components is first tried only on a toy fixture.
- A worker's note says a failing test "was already failing on main" without running it there: the default worker review judged it from logs and history only (`.bot/archive/2026-12.md` lines 25573, 25823, 2026-12-15). The same claim for the report plugin removal was checked by its review and was true (`.bot/archive/2026-12.md` line 26503). Becomes a lesson if one of those claims turns out wrong.
- A merge into main before the independent review: the report plugin removal merged (`0764f7ea1`) and the coordinator named it a break of the process; the after-the-fact review at 03:01 found no fault in the product code, only test gaps (`.bot/archive/2026-12.md` lines 26465, 26491), which are recorded in L-010, L-011 and L-028. Seen once; becomes a lesson if a merge before review happens again.
- A new data format that the previous built-in plugin cannot read: with Developer mode off the app falls back to the old built-in tickets plugin, which cannot open tickets written with in-place replies (`.bot/archive/2026-12.md` line 25792, 2026-12-15). Seen once; the answer was to ship it with the next build.
- Research tickets "remember the last place" passed review with three gaps the tests missed: the reading-mode scroll was not restored, a quick switch lost the save, and a late read overwrote what the user did first (`.bot/archive/2026-12.md` line 25877, fix `26f3fe585`, merge `1b2f2c4c8`, 2026-12-15). Seen once; the last two are L-031-like (an end state) and would be counted there if a second case shows up.
- A new parser or detector misreading ordinary text: typesetting TeX in `html_render` cards read `$5 到 $10。$x$` as one formula and lost it (`dd7dd35f8`, probe `ef7fe8bb5`, fix `9c9ac7569`, 2026-12-15). Seen once; a fault of the new parser, not of old data (a rejected third day for L-036). Becomes a lesson if a second new text parser fails on plain text.
- A rewrite deleted the note that lists a state machine's flag writers: `4710217ea` took out the M7-S58 note in `restart.ts` and `fd4479357` put it back (review of the plugin reload queue hold fix, `.bot/archive/2026-12.md` line 23233, merge `6c9b8ecb8`, 2026-12-14). The note is out of date as a documentation case, not a guard; kept off L-035. Seen once.
