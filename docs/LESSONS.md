# Lessons (the nightly "mistake book")

Every night a worker looks back at the day's commits and reviews and writes down what went wrong, so the same
mistake is not made a fourth time. The procedure is in [`lessons-retro.md`](lessons-retro.md). Hard rules that came
out of this file are in [`code-standards.md`](code-standards.md); handoffs paste only
[`standards-summary.md`](standards-summary.md).

This file holds the rules. Every evidence line, the full history of each status, the long run notes and the watch
list are in [`lessons-evidence.md`](lessons-evidence.md) (moved there on 2026-12-15, nothing dropped).

Last run: 2026-12-19T03:01+0800 · main `abd1708bf` · details under "Runs" in `lessons-evidence.md`

## What goes in

Three kinds of mistakes, one category per evidence line:

| Category | Means | Typical signal |
|---|---|---|
| `rework` | fixed, then reworked | a re-review or third review, a follow-up branch, a fix that brought a new finding |
| `bad-merge` | should not have merged | main or a batch fails after the merge, a revert, a batch sent back |
| `thin-check` | verification too thin | a vacuous assertion, a skipped or flaky test, a bug reachable only in a case the tests never ran, "not verified" in a note |

A mutant that survives a mutation batch is **not** a lesson and gets no evidence line: it goes in the mutation log
and the review, and CS-03 keeps the branch from merging until it is killed.

## Entry format

Here (rules only):

```markdown
## L-NNN · <one-line rule>
- Rule: what to do, concrete enough that a reviewer can check it.
- Why: what broke (or would have) when it was not done.
- Tags: fs, wire, ui, grant, import, test, merge, secret, build, web, components (the ones that apply)
- Status: open · days 1 of 3 (2026-11-15)
- Evidence: 1 line(s) on 1 day(s), last 2026-11-15 ([archive](lessons-evidence.md))
```

In `lessons-evidence.md`, under the same heading, one line per finding:
`  - <date> | <category> | <review file or source> (what happened) | fix <commit>, merge <commit>`.

- **Days** = the number of distinct dates in the lesson's evidence lines in the archive (Asia/Taipei; the date of the
  review or commit, not the night the retro ran). The `Evidence:` line here is recounted from the archive each run.
- **Status** is one of `open · days N of 3 (dates)`, `proposed → CS-nn`, `promoted → CS-nn (date)`,
  `folded → CS-nn` (merged into another rule; new cases count for that rule's lesson), `advice` (a demoted or retired
  rule: kept as guidance, never proposed again unless the owner asks).
- A `promoted` or `folded` lesson keeps only its heading, one `Status` line (with the CS id and its Tags) and its
  `Evidence` line: the rule text is the CS rule (the lesson's own Rule and Why before 2026-12-15 are in git history).
- Promotion, re-evaluation and retirement: [`lessons-retro.md`](lessons-retro.md) §5. Only the owner (or the
  coordinator bot on the owner's word) removes a hard rule.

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
- Evidence: 5 line(s) on 2 day(s), last 2026-12-06 ([archive](lessons-evidence.md))

## L-002 · Symlink-safe file access: stage beside, `O_NOFOLLOW`, dev:ino, one rename
- Rule: a write into a folder someone else can change stages next to the target (same parent), opens with
  `O_NOFOLLOW` / `"wx"`, checks after open that `fstat` is a regular file with the same dev:ino as `lstat`, and ends
  with one rename inside the same parent. A folder walk never follows a symlinked folder without a visited set. Reads:
  CS-17 in [`code-standards.md`](code-standards.md) (writes, uploads and caches stay here).
- Why: a symlink can be swapped in between the check and the write; `rename` and `copyFileSync` follow it. Today this
  let a bot redirect the requester's writes outside `<dest>`, copy outside files into the trusted `imported/` area,
  and reach `server.db`.
- Tags: fs, import
- Status: promoted → CS-17 for the read case only (2026-12-07)
- Evidence: 11 line(s) on 6 day(s), last 2026-12-08 ([archive](lessons-evidence.md))

## L-003 · Look up keys that come from data with `Object.hasOwn`
- Status: promoted → CS-01 (2026-11-18) · rule text: CS-01 in [`code-standards.md`](code-standards.md) · Tags: wire, grant
- Evidence: 3 line(s) on 3 day(s), last 2026-11-17 ([archive](lessons-evidence.md))

## L-004 · Clean outside text before it reaches a prompt, briefing, report, log or terminal
- Rule: names, row contents, file names and other text from a peer, a user or a file become one clean line
  (`botName()` or the same rules), control characters escaped (`\xNN`), quoted with `JSON.stringify` when quoted.
- Why: a newline in a peer bot's name wrote an `(App: …)` line into the main bot's briefing; a file name with a line
  break forged report lines and an ESC sequence reached the terminal; a quote inside an item closed the quoting.
- Tags: wire, ui, import
- Status: open · days 2 of 3 (2026-11-15, 2026-11-17)
- Evidence: 4 line(s) on 2 day(s), last 2026-11-17 ([archive](lessons-evidence.md))

## L-005 · Size limits count JSON-escaped UTF-8 bytes, header included
- Status: promoted → CS-10 (proposed 2026-11-27, enforced as FIX FIRST since; heading fixed 2026-12-15) · rule text: CS-10 in [`code-standards.md`](code-standards.md) · Tags: wire
- Evidence: 7 line(s) on 5 day(s), last 2026-12-08 ([archive](lessons-evidence.md))

## L-006 · An id from outside passes a strict pattern before it becomes a path part
- Rule: test `/^[A-Za-z0-9_-]{1,64}$/` (or a stricter id type) before building a path from an outside id; `.` and
  `..` must fail. Schema types such as `RowKey` and `ContractId` are not path-safe.
- Why: a peer row `bot:..` made the inbox path point one level up; the main bot's own `inbox.md` was read, sent to the
  peer and emptied.
- Tags: fs, wire
- Status: open · days 1 of 3 (2026-11-15)
- Evidence: 1 line(s) on 1 day(s), last 2026-11-15 ([archive](lessons-evidence.md))

## L-007 · A retry, a duplicate or a double tap acts once
- Status: promoted → CS-11 (proposed 2026-11-27, enforced as FIX FIRST since; heading fixed 2026-12-15) · rule text: CS-11 in [`code-standards.md`](code-standards.md) · Tags: ui, wire
- Evidence: 7 line(s) on 6 day(s), last 2026-12-09 ([archive](lessons-evidence.md))

## L-008 · Check authority and state again at the moment of use
- Status: promoted → CS-02 (2026-11-18) · rule text: CS-02 in [`code-standards.md`](code-standards.md) · Tags: grant, wire
- Evidence: 21 line(s) on 10 day(s), last 2026-12-16 ([archive](lessons-evidence.md))

## L-009 · A check that errors, or meets a missing value, refuses
- Status: promoted → CS-12 (proposed 2026-11-27, enforced as FIX FIRST since; heading fixed 2026-12-15) · rule text: CS-12 in [`code-standards.md`](code-standards.md) · Tags: grant, fs, wire
- Evidence: 12 line(s) on 7 day(s), last 2026-12-14 ([archive](lessons-evidence.md))

## L-010 · Every guard has a test that fails when the guard is removed
- Status: promoted → CS-03 (2026-11-18; held mechanically since 2026-12-15 by `npm run lint:premerge` and the mutation harness) · rule text: CS-03 in [`code-standards.md`](code-standards.md) · Tags: test
- Evidence: 71 line(s) on 24 day(s), last 2026-12-18 ([archive](lessons-evidence.md))

## L-011 · Run both sides' related tests on the merged tree before merging, and sweep a cause across all tests
- Status: promoted → CS-04 (2026-11-18; rewritten 2026-12-15 as "run the related tests on the merged result", held by `npm run lint:premerge`) · rule text: CS-04 in [`code-standards.md`](code-standards.md) · Tags: merge, test
- Evidence: 57 line(s) on 27 day(s), last 2026-12-18 ([archive](lessons-evidence.md))

## L-012 · A fix commit gets its own probe tests and a fresh mutation check
- Status: folded → CS-03 (2026-12-15: the fix round re-runs the survivors with `run.mjs --only-survivors`, and `lint:premerge` refuses a log with anything left alive) · rule text: CS-03 in [`code-standards.md`](code-standards.md) · Tags: test
- Evidence: 26 line(s) on 14 day(s), last 2026-12-15 ([archive](lessons-evidence.md))

## L-013 · A branch that runs only in the packaged app gets a test that simulates packaged mode
- Rule: when code behaves differently when packaged (`app.isPackaged`, Electron fuses, `ELECTRON_RUN_AS_NODE`,
  `process.execPath`), add a unit test that drives the packaged branch without starting Electron or opening windows
  Code that runs inside an Electron process (botlingd, the plugin host's utility process) and reads a `.asar` path uses
  `original-fs`: Electron's `node:fs` answers a folder of size 0 whose mtime is the clock, and plain-node tests never see it.
- Why: with the RunAsNode fuse off, `ELECTRON_RUN_AS_NODE=1` is ignored, so packaged `botlingd` would have started
  the app itself instead of its plugin host and PDF job; the branch's 39 tests passed.
- Tags: build, test
- Status: open · days 2 of 3 (2026-11-15, 2026-11-17) · notes in the archive
- Evidence: 2 line(s) on 2 day(s), last 2026-11-17 ([archive](lessons-evidence.md))

## L-014 · A timing or two-process test passes many runs in a row before hand-off
- Status: promoted → CS-08 (proposed 2026-11-22, enforced as FIX FIRST since; heading fixed 2026-12-15; the fixed-delay part is held by `test-hygiene`) · rule text: CS-08 in [`code-standards.md`](code-standards.md) · Tags: test
- Evidence: 15 line(s) on 12 day(s), last 2026-12-18 ([archive](lessons-evidence.md))

## L-015 · Secret bytes never reach error text, reports, logs or a durable queue
- Rule: an error about a secrets file names the file, not its contents (no raw parser message); a secret typed in a
  window is never written in plaintext to an outbox, log or report.
- Why: a broken `plugin-secrets.json` put part of a sealed token into stdout and `import-report.md` through Node's
  JSON error text; a plugin token typed in the window was fsynced in plaintext to the window's outbox.
- Tags: secret, import
- Status: open · days 2 of 3 (2026-11-15, 2026-11-16)
- Evidence: 3 line(s) on 2 day(s), last 2026-11-16 ([archive](lessons-evidence.md))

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
- Evidence: 2 line(s) on 1 day(s), last 2026-11-15 ([archive](lessons-evidence.md))

## L-017 · A batched mutation check starts from a passing baseline and rebuilds `out/` before tests that run the built core
- Status: folded → CS-03 (2026-12-15; was CS-09: the mutation harness enforces the passing baseline and the rebuild) · rule text: CS-03 in [`code-standards.md`](code-standards.md) · Tags: test, build
- Evidence: 17 line(s) on 10 day(s), last 2026-12-15 ([archive](lessons-evidence.md))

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
- Evidence: 1 line(s) on 1 day(s), last 2026-11-18 ([archive](lessons-evidence.md))

## L-019 · Text a parser or mover takes out of a reply stays visible when its target is missing
- Status: promoted → CS-14 (2026-12-04) · rule text: CS-14 in [`code-standards.md`](code-standards.md) · Tags: ui, wire, test
- Evidence: 6 line(s) on 3 day(s), last 2026-12-04 ([archive](lessons-evidence.md))

## L-020 · A wait limit inside another is shorter than the outer one, and its default is measured on the real call
- Rule: a deadline that sits inside another (a plugin's budget inside the core's hook deadline, a grace timer inside a
  run) is smaller than the outer one, counted from the same start, and re-checked after every `await` (L-008). Its
  default is checked against at least three real calls on a loaded machine (not a fake). When the thing waited for is
  still working, its result ends the wait, not the timer.
- Why: the Pin area waited 8 s for a small model while the core gave up at 5 s, so the status block went missing and a
  ghost turn appeared in the card; the fix set 3.5 s, but the real call took 3.5 to 5.5 s, so every line waited about
  4 s and was never sorted; a 30 s grace timer ended a Monitor run while its wake turn was still working.
- Tags: wire, ui, test
- Status: open · days 4 by date (2026-11-17, 2026-11-18, 2026-12-03, 2026-12-15) · notes in the archive
- Evidence: 4 line(s) on 4 day(s), last 2026-12-15 ([archive](lessons-evidence.md))

## L-021 · Plugin code that starts calling an app feature updates the declared list and the goldens that print it, in the same commit
- Rule: when a built-in plugin's code starts to call an app feature (`api.*`, `ccb.*`) or adds a setting or a prompt
  text, update its declarations in `app-features.ts` and the affected kernel and settings DOM goldens in the same commit.
  Include the `app-features` test and verify the dependency board shows the declared feature membership.
- Why: the built-in feature scan fails only on the merged bundle; the Pin area and Note declared lists were each
  behind their bundle by several features, and Catch-up's was missing `ccb.draw.component`.
- Tags: build, test
- Status: open · days 2 of 3 (2026-11-17, 2026-11-18) · notes in the archive
- Evidence: 3 line(s) on 2 day(s), last 2026-11-18 ([archive](lessons-evidence.md))

## L-022 · Check changed TypeScript contracts before hand-off
- Status: promoted → CS-06 (2026-11-18; owned by the pre-merge `--typecheck-only` gate since 2026-11-26, checked by `npm run lint:premerge` since 2026-12-15) · rule text: CS-06 in [`code-standards.md`](code-standards.md) · Tags: build, test
- Evidence: 34 line(s) on 21 day(s), last 2026-12-16 ([archive](lessons-evidence.md))

## L-023 · A sentence in a prompt or brief that names an ability is true for every engine that receives it
- Status: promoted → CS-18 (2026-12-12) · rule text: CS-18 in [`code-standards.md`](code-standards.md) · Tags: test
- Evidence: 5 line(s) on 4 day(s), last 2026-12-17 ([archive](lessons-evidence.md))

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
- Evidence: 3 line(s) on 2 day(s), last 2026-11-26 ([archive](lessons-evidence.md))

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
- Evidence: 3 line(s) on 2 day(s), last 2026-11-19 ([archive](lessons-evidence.md))

## L-026 · A golden is read for its content before it is pinned, and a value used at module load is defined before its first use
- Rule: after a golden is recorded (by the change that adds it or a re-record), the author reads the recorded text once
  for `undefined`, `[object Object]`, empty sections and placeholders, and the test that pins it states what must
  appear in it. A constant that another constant uses at module load is declared above the user (a `const` read before
  its line is a temporal-dead-zone error or an "undefined" in a template string).
- Why: the M4 Claude app-tools golden was recorded while `ROUTINES_DETAIL` was not yet initialised, so the golden held
  the word "undefined" and the test happily matched it; only the remote run's received text showed the module-load error.
- Tags: test
- Status: open · days 1 of 3 (2026-11-20)
- Evidence: 1 line(s) on 1 day(s), last 2026-11-20 ([archive](lessons-evidence.md))

## L-027 · A speed shortcut (skip, delta, optimistic update) names the state it leaves out, and a test makes that state matter
- Status: promoted → CS-19 (2026-12-12) · rule text: CS-19 in [`code-standards.md`](code-standards.md) · Tags: ui, wire, test
- Evidence: 4 line(s) on 3 day(s), last 2026-12-10 ([archive](lessons-evidence.md))

## L-028 · Code that depends on which files sit beside which bundle folder gets a test that derives the folders from the build inputs
- Rule: when a bundle reads a file from its own folder (a helper, a data file), a test derives the list of bundle folders
  from the build inputs (the entry points in `build.mjs`) and checks that every folder holds every file it needs in
  the build output; a test that runs from the source tree does not count.
- Why: `build.mjs` placed the Antigravity helper only beside `out/server/`, but the packaged `out/main-v3` bundle
  reads it from its own folder, so every Botling 3 build failed Antigravity validation ("Bundled Botling helper is
  missing"); the tests ran from the source tree and passed.
- Tags: build, test
- Status: open · days 2 of 3 (2026-11-19, 2026-12-15)
- Evidence: 2 line(s) on 2 day(s), last 2026-12-15 ([archive](lessons-evidence.md))

## L-029 · A size cap on a hand-over is checked against the largest real input, and a refused hand-over is retried or shown, never left blank
- Rule: when a wire or store caps what it takes (page size, message size), a test feeds it the largest real input (the
  library's biggest component page, not a toy string) and checks it passes; when a hand-over is refused or lost, the
  receiver retries or shows the reason, and a test makes the hand-over fail once and checks the visible result.
- Why: the editor wire refused any component page over 200 000 characters, but the library's inline-chart page alone is
  about 214 000; `nativeChat.post` returned false, the frame never got a page and stayed a blank box that the chat page
  counted as built. Failure paths then needed two more fixes (a failed reload dropped the page, two hand-overs at once).
- Tags: wire, ui, components, test
- Status: promoted → CS-22 (2026-12-17; the refused-hand-over half; the size half is held by CS-10) · rule text: CS-22 in [`code-standards.md`](code-standards.md) · days 3 (2026-11-20, 2026-12-08, 2026-12-16)
- Evidence: 3 line(s) on 3 day(s), last 2026-12-16 ([archive](lessons-evidence.md))

## L-030 · UI code that relies on a CSS token, class or event checks that it exists on the surface where it runs
- Status: promoted → CS-16 (2026-12-06) · rule text: CS-16 in [`code-standards.md`](code-standards.md) · Tags: ui, web, test
- Evidence: 6 line(s) on 6 day(s), last 2026-12-16 ([archive](lessons-evidence.md))

## L-031 · A busy or pending state names every way it ends, and a test drives each one
- Rule: code that shows "busy", "waiting" or holds a report until something answers lists in its note every way the
  wait ends (answer, dropped, stale on arrival, failed, limit reached, process gone) and has a test that drives each
  one to the idle or final state. A limit is checked by its own timer, not only when some other event happens to run.
- Why: a summary press whose summary the plugin dropped stayed busy and then said "failed"; the 120 s limit was read
  only while the page sorted, so an unanswered press kept spinning; a summary already stale on arrival answered
  nothing; a worker that ended its turn with a background command running was reported done and its real report went
  to nobody.
- Tags: ui, test
- Status: advice · demoted from CS-13 on 2026-12-15 (its share of all evidence was 3.8× higher after promotion than before; lessons impact analysis of 2026-12-15). Not proposed again unless the owner asks
- Evidence: 21 line(s) on 13 day(s), last 2026-12-16 ([archive](lessons-evidence.md))

## L-032 · Verify an external CLI's contract (the files it discovers, how it applies the settings we send) against the real binary, not only unit tests of what we write or send
- Rule: when Botling writes config, skill or profile files for an external runtime or CLI (Claude, Codex, Antigravity
  ACP), or sends it settings over its protocol (model, effort), verify the exact layout, filename and
  symlink/containment rules, or what the runtime does with each setting and in which order, against the real binary
  (or its pinned source) and record that probe in the card note; unit tests that only assert what our own writer
  emitted or what we sent do not prove the runtime reads or applies it that way. The same holds when a prompt tells the
  runtime's model to use the runtime's own tool on our files (a Grep, a read): probe what that tool really finds.
- Why: `writeAgySkills` (`8154bf918`) wrote `<GEMINI_HOME>/config/skills.json` and unit tests passed for 19 days while
  Antigravity ACP 1.4.3 never read `skills.json` at all — its `resolve_skills_paths` scans
  `<GEMINI_HOME>/config/skills/<skill>` one level deep and `make_safe_view_file` rejects symlinks whose realpath escapes
  `GEMINI_HOME`, so every plugin skill was silently missing on Antigravity heads and workers.
- Tags: fs, test
- Status: promoted → CS-24 (2026-12-19) · rule text: CS-24 in [`code-standards.md`](code-standards.md) · days 3 (2026-11-24, 2026-12-17, 2026-12-18)
- Evidence: 3 line(s) on 3 day(s), last 2026-12-18 ([archive](lessons-evidence.md))

## L-033 · Confirm the old process group has exited before handing its work to a replacement
- Status: promoted → CS-15 (2026-12-05) · rule text: CS-15 in [`code-standards.md`](code-standards.md) · Tags: wire, test
- Evidence: 3 line(s) on 3 day(s), last 2026-12-04 ([archive](lessons-evidence.md))

## L-034 · A new command or stored field is tested through the real entry: the dispatch table, a reload from disk, the real producer of its input
- Rule: a new command is sent through the table that routes it (scopes and routes), not by calling the core method; a
  new stored field is read back by a store rebuilt from disk; a migration step that needs a map or a file from an
  earlier step is tested with that step's real output.
- Why: tests that called the core directly passed while the tab-bot menu would fail in the app and the tab binding was
  lost on restart; the Board migration's Main-bot merge did nothing because the real importer's map had no such id.
- Tags: wire, import, test
- Status: open · days 2 of 3 (2026-12-08, 2026-12-09)
- Evidence: 2 line(s) on 2 day(s), last 2026-12-09 ([archive](lessons-evidence.md))

## L-035 · A rewrite of a flow keeps every guard and clean-up step of the code it replaces, or says which it drops
- Status: promoted → CS-20 (2026-12-15) · rule text: CS-20 in [`code-standards.md`](code-standards.md) · Tags: test
- Evidence: 3 line(s) on 3 day(s), last 2026-12-15 ([archive](lessons-evidence.md))

## L-036 · A new default, auto-detection or clean-up rule is tried against the data that already exists, not only a blank or fresh state
- Rule: a change that adds a default, an auto-detect or a retention rule lists the fields and markers it reads and shows, with a test built from real or recorded existing data, what it does for a record that predates it (a saved legacy value, a folder with no end marker). A rule that would act on none of the existing records, or on a wrong one, is a finding.
- Why: the Antigravity runtime auto-detect worked only when the saved path was empty, so users with a saved legacy path stayed on the old version; the ACP worker folder clean-up required an "ended" marker that none of the 704 existing folders had, so it would have removed none, and the review found it only by looking at the real folders.
- Tags: test
- Status: open · days 2 of 3 (2026-11-24, 2026-12-14) · notes in the archive
- Evidence: 2 line(s) on 2 day(s), last 2026-12-14 ([archive](lessons-evidence.md))

## L-037 · A clean-up names the exact things it may remove, and a dry run that lists anything else stops it
- Rule: a clean-up job (worktree or registration removal, a retention rule, a folder sweep) names every target it may remove by id or path and removes only those, never with a global `prune`. It reads both stdout and stderr of its dry run and stops when the dry run mentions anything outside its list. A retention rule keeps one record of each state it must not remove, and a test shows it stays.
- Why: the finished-agent age limit retired idle workers that could still be followed up; a worktree clean-up judged only the stdout of its dry run, missed an out-of-scope stale registration on stderr, and its later global prune removed it (branches and commits were unchanged, but unsaved files in that folder could not be confirmed).
- Tags: fs, test
- Status: open · days 2 of 3 (2026-11-21, 2026-12-14)
- Evidence: 2 line(s) on 2 day(s), last 2026-12-14 ([archive](lessons-evidence.md))

## L-038 · A new or changed plugin declaration updates every test row, golden and pinned expectation that lists plugins or declarations, in the same commit
- Status: folded → CS-04 (2026-12-15: the same mistake, a change whose expectations live in other tests found only after the merge) · rule text: CS-04 in [`code-standards.md`](code-standards.md) · Tags: test, components
- Evidence: 2 line(s) on 2 day(s), last 2026-12-15 ([archive](lessons-evidence.md))

## L-039 · A frame nested in a sandboxed plugin panel stays opaque: measure it with a hash-pinned script and postMessage
- Rule: before planning to read or size a child frame from a plugin panel (`contentDocument`, same-origin auto-height), check the panel's own sandbox: the panel runs in `sandbox="allow-scripts"` (`PLUGIN_SANDBOX`, `desktop/src/renderer/plugin-sandbox-frame.tsx`) and sandbox flags pass down, so a nested frame with `allow-same-origin` still has an opaque origin and `contentDocument === null`. Give the child `sandbox="allow-scripts"` only, a CSP `script-src 'sha256-…'` that allows just your own measurer script (placed after the CSP `<meta>`, the content's scripts and `on*` attributes still stripped), and have the parent accept its `postMessage` only when `event.source === frame.contentWindow` and `event.origin === "null"`, with the value checked (finite, non-negative, clamped).
- Why: the Tickets report frame's auto-height was planned as same-origin and could not work in the app (the panel's sandbox made the nested frame opaque); it was found only while implementing, and the report had to be redesigned around a hashed measurer.
- Tags: web, ui
- Status: open · days 1 of 3 (2026-12-16)
- Evidence: 1 line(s) on 1 day(s), last 2026-12-16 ([archive](lessons-evidence.md))

## L-040 · A test never writes to the real home or the running app's files: every path a test-started Core or botlingd writes comes from an option the harness points at a temp folder
- Rule: a Core, botlingd or helper started by a test writes only under folders the test owns. A feature that writes outside the data folder (the user's home, `~/.local/share`, a shim on `PATH`) takes that location from an option (`CoreOptions.htmlMcpHome`, an env var) that only the real app sets to the real path; a Core without it writes nothing there, and a test with `HOME` pointed at a temp "real home" shows the harness leaves it untouched.
- Why: after the Gemini app connection became always on (`0bf302bee`), every test-started Core or botlingd wrote `~/.local/share/botling/html-mcp.json` and its shim and removed the json at stop, which broke the running app's Gemini connection on the Mac and littered the Linux test host's home.
- Tags: test, fs
- Status: open · days 1 of 3 (2026-12-16)
- Evidence: 1 line(s) on 1 day(s), last 2026-12-16 ([archive](lessons-evidence.md))

## L-041 · Data written by one build is read by another: a reader skips what it does not know instead of refusing the whole list or stream, and a test feeds it a record from the other build
- Rule: when a stored record or a wire entry gains or loses a field, assume the other side may be another build (the installed app and a checkout's agent, a built-in plugin and its hot-update override). The reader keeps or skips an unknown field or record and goes on; one bad item never fails the whole list, and a refused frame is never retried from the same cursor for ever. The change's test feeds a record written by the other build (with the removed field, or the added one) and checks the list still loads.
- Why: tickets with in-place replies (2026-12-15) and then with short titles (2026-12-16) showed the whole ticket list as "invalid" in the built-in plugin whenever Developer mode was off; an installed botlingd that still wrote Workflow fields made the phone agent's strict entry check refuse the batch, say bye and redial from the same cursor once a second, so the phone's bot list never loaded.
- Tags: wire, import, test
- Status: promoted → CS-25 (2026-12-19) · rule text: CS-25 in [`code-standards.md`](code-standards.md) · days 3 (2026-12-15, 2026-12-16, 2026-12-18)
- Evidence: 4 line(s) on 3 day(s), last 2026-12-18 ([archive](lessons-evidence.md))

## L-042 · A change that takes a tool, permission or path away from a role lists every feature that role used it for, and keeps, moves or drops each one by name
- Rule: before removing a tool, a permission or a readable path from a role (a coordinating head, a worker kind, a plugin), list what that role uses it for today: skills and the CLIs they run, attachments, plugin commands, prompts that name it. For each, the change keeps it (a narrow allow), moves it (to a worker or an app tool) or drops it on purpose and says so in the note; a test drives each kept or moved feature through the narrowed role.
- Why: taking Bash and outside reads from every coordinating head (2026-12-17) silently stopped the research-ticket CLI and Finder attachments for the Claude project head; the review found both, the user had to decide each, and the branch waited hours for a second round.
- Tags: grant, test
- Status: open · days 2 of 3 (2026-12-17, 2026-12-18)
- Evidence: 3 line(s) on 2 day(s), last 2026-12-18 ([archive](lessons-evidence.md))
