# Code standards

Read this before you write or review code. It has four parts:

1. **Hard rules.** Breaking one is FIX FIRST in review, with no exceptions.
2. **Common-mistakes checklist.** Every implementer and reviewer handoff includes it word for word, and every
   implementation note answers each item in a "Standards check" section (done / not applicable). Review files say
   "Standards: checked" or "Standards: broken (<items>)".
3. **Mechanical checks.** The rules a script enforces (`npm run lint`, `npm run lint:report`), with the baseline rule.
4. **Structure rules and the four report fields.** S1–S10 and the Reuse / Adds-Removes / Exit / Docs fields every
   report carries.

Related architecture policies:
- Engine boundaries & capability flags: [`engine-contract.md`](engine-contract.md) (new features go through Botling MCP; no engine-specific hacks in core).
- Built-in plugin & distributed surface tiers: [`plugin-tiers.md`](plugin-tiers.md) (Tier 1 active core vs Tier 2 maintenance-frozen).

Where these come from: [`LESSONS.md`](LESSONS.md), the nightly mistake book ([`lessons-retro.md`](lessons-retro.md)).

## Hard rules

Rules arrive here only by promotion: a lesson in `LESSONS.md` seen on 3 different days becomes a
`CS-nn` rule, and a second worker checks every promotion before it lands. Only the owner (or the coordinator bot on
the owner's word) removes a rule.

## CS-01 · Look up a key that comes from data with `Object.hasOwn` (or a `Map`) before `obj[key]`   (from L-003, promoted 2026-11-18)
Why: `constructor`, `__proto__` and `toString` pass id patterns and resolve to built-ins: a prototype-key `via.codeHash` wedged the queue (2026-11-15), `grants[codeHash]` from a stored row needed `Object.hasOwn` (2026-11-16), and `claudeHint` returned the `Object` function for a model id `constructor` (2026-11-17).
Check: A reviewer greps the diff for `[` lookups on data-keyed objects; a test passes `constructor` and `__proto__` as the key.

## CS-02 · A check that decides whether an action may go ahead (a grant, a code hash, membership, a switch, the target still existing) is made again where the action happens, after every `await` between the check and the action   (from L-008, promoted 2026-11-18)
Why: A check only at the start let later changes through: a crash restart ran code edited after the grant, a revoked module kept running (2026-11-15); a plugin removed during a download was still installed, a revoked row was revived, a bundle id was not rechecked on the press, and a cancel/send race kept `stopped` in the file (2026-11-16); a switch read once at send still moved a line after it was turned off (2026-11-17).
Check: The reviewer lists each `await` in the changed code that follows such a check and reads whether the check is repeated after it; a test changes the state during the `await` (a revoke, a switch off, a removal) and expects a refusal.

## CS-03 · Every boundary guard a change adds has a test that fails when the guard is removed; mutation checks run ONLY on boundary changes, where a surviving mutant is FIX FIRST   (from L-010, promoted 2026-11-18; scoped 2026-11-26)
Scope: Mutation checks (`desktop/scripts/mutation/run.mjs` / manual mutant probes) are REQUIRED **only** when a diff modifies **security, authorization/permissions, file-write/symlink/path-containment, persistence/data-integrity, or network/RPC protocol boundaries**. General UI, CSS, copy/prompts, layout, docs, and non-security plugin changes are **exempt** from mutation checks (targeted unit/behavioral tests suffice).
Why: Mutation batches found real unprotected guards at security and protocol boundaries, while running mutation batches on routine UI/CSS/prompt/plugin edits consumed ~30% of test and queue time without commensurate safety value.
Check: For boundary changes, the reviewer runs the one-connection batch (L-010); every survivor on a boundary guard is either killed by a probe in the fix round or named an equivalent mutant in the review with the reason. For exempt changes, mark CS-03 / mutation check `n/a (non-boundary)`.

## CS-04 · A change that moves or splits a source file, re-records a golden or shared fixture, or changes an id format or a count (and a fix for a test such a change broke) searches every test that reads that file, fixture or value and fixes them in the same commit   (from L-011, promoted 2026-11-18)
Why: main went red after M7-S30b moved a line out of the file a test's allowlist named, and four more tests read the old file after the splits (2026-11-16); the re-recorded `plugins-list` golden broke `renderer-plugin-feed` and `m7-surfaces-2x` and the same fixture was fixed in three more commits (2026-11-17); the minted-id change of 2026-11-15 broke five tests after the first fix repaired two.
Check: The reviewer runs `grep` for the moved path, the fixture name or the changed value across all test files (`desktop/test`, `desktop/builtin-plugins/*/test`, `Web`), and every hit is in the diff or named as unaffected. Prefer semantic assertions over brittle source-text, line-count, or byte-hash snapshots when adding or updating tests.

## CS-06 · Before merging non-trivial TypeScript signature, export, interface, union, or nullable changes, run `desktop/scripts/remote-test.sh <sha> --typecheck-only` once on the Linux host (never local `tsc` on the Mac); a test for an untyped module uses `// @ts-expect-error`   (from L-022, promoted 2026-11-18; pre-merge gate restored 2026-11-26)
Why: Deferring `tsc` entirely until post-merge confirmation and relying on manual `where.mjs` eyeballing let type errors reach `main` on 7 separate days (missing imports, missing union values like `TraceData.by`, nullable ids, untyped DOM queries, strict test typing), each requiring a post-merge fix commit.
Check: Keep `tsc` off the Mac. For any branch that changes non-trivial TypeScript signatures, exports, shared types/interfaces, or unions/nullables (including in tests), run `desktop/scripts/remote-test.sh <sha> --typecheck-only` once before merge (short-queue slot, warm incremental `.cache/tsc`) and cite the passing run in the handoff; pure docs/CSS/copy changes mark CS-06 `n/a`. The single post-merge final confirmation (`remote-test.sh <sha> --typecheck <all related test files>`) still verifies the merged tree once before building.

## CS-08 · A test that waits on a timer, a process or a log waits for the event it needs (a gate file, the log line itself), never a fixed delay, a count, or a marker that comes before the event, and asserts the promised result, not a side effect that appears at a varying time   (from L-014, proposed 2026-11-22)
Why: the two-server test failed in 2 of 16 runs on a wrong side-effect assertion (2026-11-15); CI flakes came from a fake task that ended after 0.6 s, and a count taken once instead of waiting for the log line (2026-11-19); the botlingd prune test waited for a marker that comes before the pruned line (2026-11-21).
Check: The reviewer reads every wait in the new test and names the event it waits for; a test that starts servers, waits on timers or races processes is looped 10 times inside one `remote-test.sh` run (on the host), not as 10 runs.

## CS-09 · When a batched mutation check is run (boundary changes under CS-03), it starts from a passing no-mutant baseline (a failing baseline voids the batch), and rebuilds `out/` after applying each mutant before tests that read the built core   (from L-017, proposed 2026-11-22)
Why: a batch of 27 checks reported all caught while its baseline already failed (2026-11-18); mutants judged without a rebuild of `out/` looked like survivors (2026-11-16); the compact chrome batch's copy had no built core `out/`, so its baseline failed (2026-11-21).
Check: The review's batch script runs the selected tests once with no mutant first and stops when that fails; the reviewer reads the baseline line of the result, and a mutant whose only killer reads `out/` is reported "not evaluated" unless `npm run build` ran after applying it.

## CS-10 · Exercise the largest schema-valid payload at a frame boundary   (from L-005, proposed 2026-11-27)
Why: A legal call-in exceeded its frame and the chunk test used only four payload bytes (2026-11-15). A full-size feedback image blocked a queue (2026-11-18). The chat.send test exceeded the schema's character cap before reaching frame validation (2026-11-27).
Check: For a changed framed payload limit, construct an input at the schema maximum, including expansion from escaping or encoding where applicable. Show that it passes schema validation and reaches the frame check, then assert the intended send, split or refusal.

## CS-11 · Replaying the same logical action produces its effect at most once   (from L-007, proposed 2026-11-27)
Why: A duplicate slot reply notified its caller twice (2026-11-15). Reopening a grant dialog sent the same Allow twice (2026-11-16). A consumed lifecycle UUID could enter the command queue on replay (2026-11-26).
Check: Exercise the changed handler twice with the same logical action, including across reopen or command advancement when that is a supported replay path. Count the resulting sends, notifications or queued commands.

## CS-12 · Refuse a protected operation when an input needed to authorize or confirm it is missing or invalid   (from L-009, proposed 2026-11-27)
Why: A missing data-directory argument silently bypassed a path check (2026-11-15). A local command with the wrong origin bypassed its machine-only refusal (2026-11-16). Fresh-session setup allowed dispatch before native session identity was confirmed (2026-11-25).
Check: For a changed authorization or confirmation input, pass a missing or invalid value through the action entry point and assert the operation is refused. Supply the valid input through the same entry point and assert the authorized operation runs.

## CS-13 · When a worker turn or command ends with report delivery pending, test how delivery or failure is resolved   (from L-031, proposed 2026-11-27)
Why: A failed or retried wake turn lost a held report (2026-11-18). A background command ended the worker turn before its report could be delivered (2026-11-22). A native command could complete without a terminal report (2026-11-26).
Check: End the turn or command while delivery is pending, including before a report exists when that path is supported. Verify the specified delivery, recovery or failure. When a late report can arrive, exercise it before and after the wait ends and check which attempt receives it.

## CS-14 · Text that a handler, mover or reset takes off one surface is kept where the user can still see it   (from L-019, promoted 2026-12-04)
Why: A `<pin-say>` answer vanished with no open question (2026-11-17). A held worker report was lost to a failed or retried wake turn (2026-11-18). A finished workflow's summary lived only on a card that reopening reset (2026-12-04).
Check: For a changed tag handler, mover, report holder or state reset that removes or replaces text, drive the path where its target is missing or the state is reset (no open question, failed turn, reopen) and assert the text is still visible in the chat history or on its old surface.

## CS-15 · A replacement process, engine head or turn starts only after the old process group's exit is confirmed   (from L-033, promoted 2026-12-05)
Why: A Claude SDK stop could see the direct child close while descendants were still alive and a queued turn started (2026-11-25). Switching engines handed work over before the retiring Codex group had exited (2026-11-26). A Workflow planner handover waited only for `terminate` to resolve, so the execution turn could begin while the planner's ACP group was still exiting (2026-12-04).
Check: For a changed stop, retire or handover path, add a test that keeps the old group (or its exit notification) alive and asserts the replacement work does not start; then let the exit be confirmed and assert the replacement work is allowed. Test timeout recovery (what stays retryable when confirmation never arrives) only where that path defines one. A reviewer reads that test.

## CS-16 · A style, font, script or event that a UI output relies on is verified to take effect on the surface where it is delivered, including a standalone exported file opened on its own, without its host page   (from L-030, promoted 2026-12-06)
Why: The compact chat CSS used `--hover`, which the chat page does not define, and the card toolbar waited for a `.hovered` class the chat never sets (2026-11-21). A tooltip sat under an opacity-0 select and a sticky row's ground hid the flash it covers (2026-11-22). The former report plugin's standalone diagram SVG (its `--diagram` command, removed with the plugin on 2026-12-15) was written without the CSS and fonts the report page supplies, so it came out unstyled (2026-12-06, `020a0b19f`).
Check: For a changed UI output, name the surface that delivers it and verify there, independently of the page that produced it, that what it depends on is present and has its effect: the real stylesheet or component is loaded for a page surface; a standalone exported file is opened on its own and its dependencies (styles, fonts, scripts, events) are shown to apply (for the diagram SVG: its own `<style>` and `@font-face` are present and the glyphs and shapes render styled). A string match for a declaration is not enough on its own. The reviewer opens the produced output on that surface.

## CS-17 · A file that someone else can change is read through one opened descriptor that is checked, never checked by path and then read by path   (from L-002, promoted 2026-12-07)
Why: A build step read an inlined image by path after a `realpath` containment check, so the file read could differ from the one checked, and a folder or FIFO named like an image threw or blocked the build (2026-11-30, `bab05cab9`). The Core v5 plugins bridge read plugin manifests with `JSON.parse(readFileSync(path))` after a path check, and a review asked for a real-folder check and `O_NOFOLLOW` (2026-12-06, `17e5e6335`). The v3 web file route opened a FIFO without `O_NONBLOCK` and did not re-check the folders on the way after the open (2026-12-07, `4baf9846e`).
Check: For a changed read of a file under a folder another party can change (a plugin folder, an inlined asset), the reviewer confirms these results, whatever way the code gets them: the bytes come from one file descriptor, not from the path a second time; that descriptor is shown to be a regular file, within the size cap, and the very node (dev:ino) that was checked inside the root; a link or a swapped folder on the way that leads outside the root, or that makes the read node differ from the checked one, is refused (a link that stays inside the root may be refused or followed); and opening a FIFO or a folder under the file's name does not block and is refused. A test supplies a symlink that leads outside the root, a folder and a FIFO under the file's name and expects a refusal without blocking. A different, equally strong way of getting these results (for example a descriptor-relative open) is accepted. A `readFileSync(path)` after a check of the same path is a finding. The three commits in Why each fixed a part of this, none all of it. Writes, uploads and caches are not covered by this rule; they stay under L-002 until three days of evidence show the same mistake there.

## CS-18 · A prompt or brief sentence that names a tool, script, block kind or ability reaches only recipients that have it, or is conditional on having it   (from L-023, promoted 2026-12-12)
Why: A worker brief told workers in other projects to run `where.mjs`, which only this repo has (2026-11-16). Bot prompts told engines about abilities they did not have: file tools for Codex main, an Antigravity-only handoff, inline blocks for workers without them (2026-11-18). The shared prompt told every coordinator to draw with `html_render`, which some heads do not get (2026-12-10, `420fe8255`).
Check: For an added or changed sentence of this kind, the reviewer lists who receives it (engine, head or worker kind, restricted heads, projects without the repo's scripts). Where a recipient lacks the ability, a test renders that recipient's text and asserts the sentence is absent, or the sentence itself says "when X is available". The reviewer reads the sentence or that test.

## CS-19 · A change that speeds something up by skipping work, sending only a difference or showing a result early names what the shortcut does not carry, and a test changes exactly that state   (from L-027, promoted 2026-12-12)
Why: The start-up re-projection skipped unchanged workers and crash-cut workers stayed "running" (2026-11-18, `97bdfe17`). The bot switch snapshot that left the component list out emptied the renderer's list, and an optimistic tab pick was undone by an unrelated settings echo (2026-11-19, `5d0e2f5c9`, `679842187`). The faster bot switch stopped re-reading everything, so a deleted bot stayed in the sidebar, a turn that ended in the gap showed "running", and a restore from backup showed the old state (2026-12-10, `b478e7017`).
Check: For a change of this kind the reviewer reads the note for the list of what the shortcut leaves out (a deleted item, a change that lands between the read and the first event, a restore, an unrelated echo) and finds a test in which each of those changes during the shortcut. A snapshot that omits a field is read as "unchanged", never "empty".

## CS-20 · A change that rewrites or reorders an existing flow (an installer, a restart path, a delivery path, a tool description) lists the guards, clean-up steps and invariant notes of the code it replaces and shows where each went; a step dropped on purpose is named in the note, and a test covers each guard that moved   (from L-035, proposed 2026-12-15)
Why: The updater's first fix did not reopen the old app after a failed install and dropped two forced-close steps (2026-12-10); the worker report digest rewrite lost the check that refuses to write when a bot's chat file cannot be read, and deleted program notes had to be put back (2026-12-12); the restart queue rewrite deleted the note that lists the restart flag writers (2026-12-14); the rewritten default worker tool description lost the sentence that limits a bot to its engine's models (2026-12-15).
Check: For a change of this kind the reviewer diffs the removed lines of the old flow, lists each guard, clean-up step and invariant note in them, and finds either the line that now holds it or a sentence in the note that drops it on purpose. A test fails when a moved guard is taken out (CS-03 applies where it is a boundary guard).

## CS-21 · A new default, auto-detection or clean-up rule is run against records and text that predate it and look like its marker (a saved legacy value, a folder with no end marker, a price before a formula), not only against blank or fresh input   (from L-036, proposed 2026-12-15)
Why: The Antigravity runtime auto-detect acted only when the saved path was empty, so users with a saved legacy path stayed on the old version (2026-11-24); the worker folder clean-up needed an "ended" marker that none of the 704 existing folders had, so it would have removed none (2026-12-14); typesetting `$…$` in cards turned ordinary text with prices into one KaTeX error (2026-12-15).
Check: For a change of this kind the reviewer reads the note's list of the fields, markers and delimiters the rule reads, and finds a test built from real or recorded existing data, or from existing text that only looks like the marker, with the result the rule gives for it. A rule that acts on none of the existing records, or on a wrong one, is FIX FIRST.

Format of a rule:

```markdown
## CS-01 · <one-line rule>   (from L-NNN, promoted YYYY-MM-DD)
Why: what broke when it was not followed (with the lesson's evidence dates).
Check: how a reviewer or a test verifies it (the helper to use, the test to write).
```

## Common-mistakes checklist

Paste this block into every implementer and reviewer handoff. It collects the mistakes that keep coming back in
reviews; the lesson ids point at the evidence in `LESSONS.md`.

```text
Before you say "done" (mistakes found in reviews since 2026-11-15; answer each in your note's
"Standards check" as done or n/a; reviewers check each one):
1. Paths: compare real paths from fs.realpathSync.native (nearest existing ancestor for a new path),
   never typed strings or the JS realpathSync (it keeps the case you typed). Mac volumes are
   case-insensitive, /var is /private/var, /System/Volumes/Data is a firmlink that even .native does
   not fold: also compare dev:ino, or fold that prefix (realPath() in import/run.ts), before a path
   becomes a key or a hash. Path tests pass under the default macOS temp folder. (L-001)
2. Symlink-safe files: stage beside the target (same parent), open with O_NOFOLLOW / "wx", after
   open require fstat = regular file with the same dev:ino as lstat, one same-parent rename at the
   end; reads anchor dev:ino after open; never follow a symlinked folder without a visited set. (L-002)
3. Keys from data: Object.hasOwn(obj, key) or a Map before obj[key] ("constructor", "__proto__",
   "toString" pass id patterns). (L-003)
4. Text from a peer, a user, a row or a file name: one clean line (botName()), control characters
   escaped, quotes via JSON.stringify, before it reaches a prompt, a briefing, a report, a log or the
   terminal. (L-004)
5. Secrets: never in error text, reports, logs or a durable outbox; name the file, not its
   contents. (L-015)
6. Sizes: limits count JSON-escaped UTF-8 bytes with the header room, against the right constant;
   test the largest legal input (CJK, newlines, longest path). (L-005)
7. Ids from outside used as a path part: /^[A-Za-z0-9_-]{1,64}$/ first; "." and ".." must fail.
   (L-006)
8. UI and retries: a double tap, a retry, Back or Review never sends twice (in-flight guard in a
   ref; a retry reuses the same request id and choice); a duplicate reply is dropped. (L-007)
9. Authority at use: a check that decides whether an action may go ahead (a grant, a code hash,
   membership, a switch, the target still existing) is made again where the action happens (each
   chunk, crash restart, hot swap, revoke), after every await between the check and the action.
   (L-008, CS-02)
10. Fail closed: a check that throws, a null / unknown / missing value, missing config, a timeout
    or a failed send refuses; never 500, "allowed" or a skipped check. (L-009)
11. Tests: every boundary guard has a test that fails when it is removed; the implementing worker
    only writes the tests and runs the related test files, it does NOT run a mutation check. At
    review, a single-connection mutation batch runs ONLY when the diff touches security,
    authorization/permissions, file-write/symlink/path-containment, persistence/data-integrity, or
    network/RPC protocol boundaries (general UI, CSS, copy/prompts, layout, docs, and non-security
    plugin changes are exempt; see CS-03 / L-010); each fix commit brings its own probe test; timing
    or two-process tests repeat their 10 runs inside one remote-test run (loop on the host), not as
    10 runs; packaged-only branches get a test that simulates packaged mode. (L-010, L-012, L-013, L-014)
12. Before review / merge: merge your base (main or the open batch) so the review sees the merged
    tree; run the related tests of both sides once inside your budget of at most 2 remote-test runs
    (no `--typecheck`). For non-trivial TypeScript signature/interface/export/type changes, also run
    `desktop/scripts/remote-test.sh <sha> --typecheck-only` once before merge (never local `tsc` on
    the Mac; CS-06 / L-022). When a test breaks for a cause, fix every test with that cause. Over
    the budget: stop and report. (L-011, L-022)
13. Test budget: at most 1–2 `remote-test.sh` runs per step (implementing 2, review 1, fix 1,
    re-review 0), only related test files, no `--typecheck` on routine test runs (plus 1 pre-merge
    `--typecheck-only` for non-trivial TS type/signature changes); one full `--typecheck` confirmation
    after the merge into main, then build. Never rerun to be sure. (AGENTS.md "Test budget")
```

Hand-offs also paste every hard rule above and the one-line rules of the lessons whose tags match the
card (`fs`, `wire`, `ui`, `grant`, `import`, `test`, `merge`, `secret`, `build`).

## Mechanical checks

Some rules are checked by a script instead of a reviewer's eyes. `desktop/scripts/lint/` has Node-only checks (no new
package; the `typescript` package that is already installed is loaded only for the advice rule) with a committed
baseline, `desktop/scripts/lint/baseline.json`. Today's code passes; a number can only go down.

Run it: `cd desktop && npm run lint` (about 3 s, allowed on the Mac: it is not `tsc`, it reads `git ls-files`). CI runs the
same command in the desktop job. It prints only regressions, one per line as `file:line rule message`, and exits 1.
`npm run lint -- --list <rule>` prints every finding of one rule; `--advice` also prints advice that never fails.

What each rule enforces (`desktop/scripts/lint/rules/`):

| Rule | Enforces |
|---|---|
| `layer-imports` | Direction `contract` ← `protocol` ← `core` / `server` / `fe-link` ← `main`, `main-v3`, `renderer`. No new edge from `core` to `renderer` / `main` / `main-v3` / `Web`, from `main*` to `renderer`, from `core/agent` to `core/bot` / `core/server` / `core/prompt-arch`, from `Web/src` to `desktop` except `desktop/src/contract/duration.ts` and `desktop/src/contract/cron.ts`, from a built-in plugin to `Web/src` / `Web/host` / `desktop/src` (use the plugin API), or from `desktop/src` into a plugin's `src`. Today's edges are the allowlist (one entry per file and target). Tests are not checked. |
| `sqlite-single-entry` | `node:sqlite` is imported only by the non-test files that do so today; `server/store/sqlite.ts` is the intended single entry. |
| `engine-name-ratchet` | Count of `=== "claude" / "codex" / "agy"` style comparisons, `case "codex":` and `instanceof <X>Head` in `core/bot`, `core/server` and the rest of `core` outside `core/agent` (`docs/engine-contract.md`: use the capabilities table). |
| `any-ratchet` | Count of `as any`, `as unknown as`, `: any`, `<any>` per area (`desktop/src`, `desktop/test`, `Web`, `builtin-plugins`). |
| `file-size` | A `.ts` / `.tsx` file under a `src` over 800 lines may not grow (its current length is the limit); no new file over 800. Lines over 200 characters: a file may not get more of them, a file with none stays at none. |
| `test-hygiene` | In `desktop/test/unit`: `new Promise(r => setTimeout(…` without a `// CS-08: fixed delay kept — <reason>` comment on the same or previous line (CS-08), `readFileSync(` of a path with `src/` (CS-04), both only down; `.only(` is always an error. |
| `effect-boundary` | `Effect.runPromise(` / `Effect.runSync(` outside `core/effect/`, and `Effect.sync(` (only down). |
| `dead-deps` | A dependency of `desktop/package.json` that nothing imports or names fails, unless it is already in the baseline (`d3-scale`, `d3-shape` and their `@types`). |
| `hasown-hint` | CS-01 advice only (`--advice`): `obj[key]` where `key` is a parameter named `id` / `key` / `name` / `hash` in a function with no `Object.hasOwn` / `.has(` guard. Never fails. |
| `risky-apis` | Counts per area, only down: `realpathSync(` without `.native` (checklist item 1), `.innerHTML =` / `.outerHTML =` / `insertAdjacentHTML(`, `eval(` / `new Function(`. |
| `startup-imports` | The entry files (`server/botlingd*.ts`, `core/main.ts`, `main-v3/main.ts`) add no new static value import (restart stays under 10 s); dynamic `import()` and `import type` are not counted. |
| `page-no-node` | Code that runs in a page (`desktop/src/renderer`, `Web/src`) has no `node:` / fs / path / os / child_process / electron import, no `process.<x>`, no `require(`; counts per file, only down. |
| `cron-single-parser` | Cron field splitting (`","` then `"/"`) in `Web/src` and `desktop/src` happens only in `desktop/src/contract/cron.ts`. |
| Wiring rules: `renderer-wiring`, `main-wiring`, `app-wiring`, `file-url`, `pure-files`, `bot-set-accessor` | Each guards wiring that tests used to read as source text (T2a/T2b): a precise text match on comment-stripped source, keyed by check name, failing at once (no baseline); see `desktop/scripts/lint/README.md` for each check. |
| `migrations` | The migration ledger `docs/migrations.md` / `scripts/lint/migrations.json`: an old form's count only goes down, a closed form stays gone, one unfinished migration per concept, owners named. |
| `lint:report` | Not a baseline rule: `npm run lint:report -- <file>` (`scripts/lint/check-report.mjs`) checks a worker report or progress file for the four fields (Reuse, Adds / Removes, Exit, Docs), S1–S10 answers, a card id on every temporary item and before → after numbers in Exit. Exits 1, one line per problem. |
| `doc-claims` | Every list item or table row between `<!-- rules -->` and `<!-- /rules -->` in `docs/engine-contract.md`, `docs/plugin-tiers.md` and this file carries `[check: <rule id or test file>]`, `[review]` or `[aspiration]`; a `[check: …]` must name a rule in `rules/` or a tracked test file; a backticked repo path must exist. `node scripts/lint/rules/doc-claims.mjs` prints "rules with a check / all rules". |

Baseline rule: **baseline numbers only go down.** After your work lowers a count, run `npm run lint:update` and commit
`baseline.json` with it; `--update` refuses to raise any number. A raise (`--allow-increase <rule>`) needs the
coordinator's word, quoted in the commit message. Prefer fixing the code; for a fixed delay in a test that cannot be
replaced, write the `// CS-08:` comment instead of raising the count. Counts are a text scan: a match inside a comment or
a string counts too.

Mutation checks (CS-03 / CS-09) have a fixed harness: `desktop/scripts/mutation/run.mjs` (see its README), for boundary
diffs only.

## Structure rules and the four report fields

Added 2026-12-01 (prevention practice 2). Every card in the cleanup passed review on its own diff, yet duplicated
helpers, adapters nobody deleted and proxy targets piled up, because no field of the handoff asked about them. The block
below goes into every implementer handoff after the common-mistakes checklist, word for word. Answer each line in your
note's "Structure check" as `done` or `n/a`. Rules that already have a lint rule can shrink to one line later.

```text
Structure rules (answer each in your note's "Structure check" as done / n/a):
S1. Reuse first. Before you write a helper longer than 15 lines, a parser, a protocol client,
    a retry loop, a pending-request map or a file-write routine: read the "Reuse" rows of this
    card, then search (where.mjs <name>; grep for the raw pattern). Report what you searched,
    what you found and what you used. If nothing fits and a second caller will need it, put it
    in the shared place.
S2. No third way. If the area has an open migration (docs/migrations.md), new code uses the
    NEW pattern only. Do not start another pattern. Do not wrap old code in the new form for looks.
S3. Adds / Removes. List every adapter, shim, mirror, compatibility branch, flag, duplicate
    type, dependency, table, wire message and doc you add. Each temporary one names its removal
    trigger and the removal card id. "A later card removes this" without a card id is FIX FIRST.
S4. Hubs are closed. Add no member to Core, Bot, CoreOptions, the top component of App.tsx or
    main.ts. A new collaborator declares the small interface it needs (interface XHost, at most
    8 members) and takes that, never the whole host.
S5. Boundaries. Plugins import only the plugin SDK. core imports nothing from renderer, main or
    Web. No new engine-name branch in core/bot or core/server: add a row to ENGINE_CAPABILITIES.
S6. A rule you write is a check you write. A normative line added to a docs/*.md contract
    carries [check: <lint rule or test>] or [aspiration].
S7. Names carry no generation. No v2 / v3 / v4 / new / old / legacy in a new path or identifier.
S8. Lint numbers only go down. `cd desktop && npm run lint` exits 0 before hand-off. Never raise
    a baseline; if the card cannot be done without a raise, stop and report.
S9. Tests assert behavior through the public entry. An assertion on source text, a line count
    or a private name is an architecture rule: write it as a lint rule, not a test.
S10. Exit. Report the card's outcome metric and its counter-metric as numbers (before / after).
```

`docs/migrations.md` is the migration ledger (card PV3) that S2 and S3 point at; the `migrations` lint rule checks S2. S1's 15 lines and S4's 8 members are starting values, not measured limits.

Narrow-interface cards (a collaborator takes `XHost = Readonly<Pick<…>>` instead of the whole `Core` / `Bot`): their
`remote-test.sh <sha> --typecheck-only` runs do not count toward the test budget; the one related-test run still counts
and `--typecheck` on a test run is still not allowed (user decision 2026-12-01).

### The four report fields

Every worker report (and its progress file) has these four sections, plus the "Structure check" that answers S1–S10.
Check a file with `cd desktop && npm run lint:report -- <file>` (`scripts/lint/check-report.mjs`; exit 1, one line per
problem). It fails when a section is missing or empty, when S1–S10 lack `done` / `n/a`, when a temporary item under
Adds has neither a card id nor `permanent: <reason>`, or when Exit lacks a before → after pair for both numbers.
`--json` prints the parsed fields; `--ledger` prints the temporary items as JSON rows for the migration ledger.

- **Reuse** — what you searched for before writing any helper longer than 15 lines, parser, protocol client, retry loop,
  pending-request map or file-write routine (`where.mjs <name>`, grep), what you found, what you used.
  Example: "Searched `where.mjs ndjsonLines` and grep `split("\n")` in `core/agent`; found `ndjsonLines` in
  `core/agent/ndjson.ts`; used it, wrote no new splitter."
- **Adds / Removes** — every adapter, shim, re-export, compatibility branch, flag, duplicate type, dependency, table,
  wire message and doc you added or removed. Each temporary one names its removal trigger and the removal card id.
  Example: "Adds: re-export of `foo` from `server.ts` (temporary; trigger: no caller imports it; removal card C14).
  Removes: the `bridge.ts` mirror."
- **Exit** — the card's outcome number and its counter-number, before / after.
  Example: "`host.` uses 42 → 0 and forwarding members in `server.ts` 12 → 12; file lines 944 → 480 and joined
  declarations 0 → 0."
- **Docs** — which rule documents, registers or tables your change made wrong, and whether you fixed them or listed them
  under "Needs".
  Example: "`docs/engine-contract.md` capability table row for `agy` fixed; `docs/plugin-tiers.md` unaffected."

### Four questions the reviewer adds

The review budget does not change: all four are answered by reading the diff, not by running more tests. A report
without the four sections and the "Structure check" is refused.

1. Does any function this diff adds already exist in the repo doing the same thing? (Check with the Reuse field and grep,
   not from memory.)
2. Is anything missing from Adds? Does every temporary item have a removal card id?
3. Was the Exit metric reached the lazy way? (For example: lines went down but forwarding lines went up.)
4. Does this diff make any rule document incorrect?

## Every written rule names its check

Added 2026-12-01 (prevention practice 1). A rule that only a document states does not hold: five days after the capability
document landed, engine-name branches in `core` went from 121 to 145. So a rule in `docs/engine-contract.md`,
`docs/plugin-tiers.md` or this file stands inside a `<!-- rules -->` … `<!-- /rules -->` region and ends with one tag:

- `[check: <lint rule id or test file>]` (several, comma-separated, are allowed; `rule-id/key` names one check of a rule);
- `[review]` — only a reviewer reading the diff can check it;
- `[aspiration]` — nothing checks it yet. Honest and allowed; it is not a rule anyone can be sent back for.

The `doc-claims` lint rule fails on an untagged item in a region, on a `[check: …]` that names no existing rule or test
file, and on a backticked repo path that is not on disk. The number "rules with a mechanical check / all rules" comes from
`node scripts/lint/rules/doc-claims.mjs`. A new normative line added to these docs carries its tag in the same commit (S6).

### Hard rules and the checks that hold them

Prose says what a rule means; this table says how it is held today. Advice-only lint output (`hasown-hint` for CS-01)
never fails, so it is not counted as a check.

<!-- rules -->
| Rule | Held by | Tag |
|---|---|---|
| CS-01 `Object.hasOwn` before `obj[key]` | reviewer greps the diff; `hasown-hint` only advises | [review] |
| CS-02 re-check authority after every `await` | reviewer lists the awaits | [review] |
| CS-03 a boundary guard has a test that fails without it | review-time mutation batch on boundary diffs | [review] |
| CS-04 moving a file or fixture: fix every test that reads it | `test-hygiene` flags `readFileSync` of a `src/` path in unit tests | [check: test-hygiene] |
| CS-06 typecheck only on the Linux host | reviewer reads the report | [review] |
| CS-08 wait for the event, never a fixed delay | `test-hygiene` flags a fixed-delay promise without a `// CS-08:` comment | [check: test-hygiene] |
| CS-09 mutation batch starts from a passing baseline | reviewer reads the baseline line | [review] |
| CS-10 largest schema-valid payload at a frame boundary | reviewer reads the test | [review] |
| CS-11 replaying an action has its effect at most once | reviewer reads the test | [review] |
| CS-12 refuse when an authorizing input is missing | reviewer reads the test | [review] |
| CS-13 test pending report delivery | reviewer reads the test | [review] |
| CS-17 read a file another party can change through one checked descriptor | reviewer checks the read against the CS-17 criteria and the refusal tests for an escaping symlink, a folder and a FIFO | [review] |
| CS-18 a prompt names an ability only to recipients that have it, or conditionally | reviewer lists the recipients and reads the sentence or the absence test | [review] |
| CS-19 a speed shortcut names what it leaves out and a test changes that state | reviewer reads the note's list and the test for each item | [review] |
| CS-20 a rewritten flow keeps or names every guard, clean-up step and invariant note it replaces | reviewer diffs the removed lines and finds each one's new home | [review] |
| CS-21 a new default, auto-detect or clean-up rule is run on records and text that predate it | reviewer reads the note's marker list and the test built from existing data | [review] |
<!-- /rules -->

### Structure rules and the checks that hold them

<!-- rules -->
| Rule | Held by | Tag |
|---|---|---|
| S1 reuse first | reviewer question 1 and the Reuse field | [review] |
| S2 no third way | `docs/migrations.md` ledger: the old form may not grow | [check: migrations] |
| S3 Adds / Removes with removal card ids | `lint:report` checks that a card id is named; the reviewer checks the list is complete | [review] |
| S4 hubs are closed | member counts of `Core`, `Bot`, `CoreOptions` may only go down | [check: hub-members] |
| S5 boundaries | import directions; engine-name comparisons in `core` | [check: layer-imports, engine-name-ratchet] |
| S6 a rule you write is a check you write | this rule | [check: doc-claims] |
| S7 names carry no generation | no rule yet | [aspiration] |
| S8 lint numbers only go down | CI runs `npm run lint`; a raise needs the coordinator's word in the commit | [review] |
| S9 tests assert behavior, not source text | no rule yet | [aspiration] |
| S10 Exit as before / after numbers | `lint:report` checks that the pairs exist; the reviewer checks they are not gamed | [review] |
<!-- /rules -->

### Further rules

<!-- rules -->
- Validation: Zod at wire, contract and file boundaries; Effect Schema only inside Effect pipelines. [check: migrations]
- A new golden uses vitest `toMatchFileSnapshot`, not a hand-rolled snapshot file. [aspiration]
- A test that needs seeded random numbers uses `test/helpers/prng.ts`, not its own generator. [aspiration]
- A new dependency is added only in a lockfile window (card S1 or B12), never inside a feature card. [review]
- A component's CSS lives next to the component. [aspiration]
- DEC-15: The desktop shell owns navigation, settings and dialogs. Its chat page owns rendering and composition. Plugins render in sandboxed frames. A new interactive chat block uses React. [review]
- The plugin kernel's service layer is frozen: no new service, no new layer. [review]
<!-- /rules -->

### Mechanical gates

| Rule | Proxy for | How it can be satisfied to the letter | Paired counter-metric | Retirement condition |
|---|---|---|---|---|
| `any-ratchet` | Type coverage at source and test call sites | Replace casts with checker suppression directives or unchecked declarations | Ratcheted counts of `@ts-expect-error` and `@ts-ignore` by area | A type-aware check covers equivalent escapes and suppressions |
| `app-wiring` | App integration paths stay connected | Keep the expected call in a branch that never runs | App behavior tests for each covered path | Each individual wiring check has an equivalent public-entry behavior test |
| `bot-set-accessor` | Bot state changes have explicit owners and operations | Move an implicit setter to another module or replace it with a direct write | State writes outside their owner | Bot state changes are structurally confined to their owners |
| `cron-single-parser` | Shell and server understand the same cron grammar | Implement a second parser using a different split sequence | Cron parity cases across clients and server | All callers import the shared parser and parity tests cover the supported grammar |
| `dead-deps` | Declared dependencies have real consumers | Mention a package in a comment or unused code | Dependencies reachable from build and runtime entry points | Dependency graph analysis covers runtime, build and test usage |
| `doc-claims` | Written rules point to live enforcement | Attach a valid check ID for a different behavior | Claim-to-check mismatches found in review | Checks and their corresponding claims are generated from shared definitions |
| `effect-boundary` | Effect execution stays at the lifetime boundary | Alias the execution function or hide it behind another wrapper | Effect execution sites found by import-aware analysis | Import-aware enforcement covers the same execution and wrapper cases |
| `engine-name-ratchet` | Engine differences flow through capabilities | Hide literals behind aliases or put a branch outside the scanned area | Engine-specific decisions outside capability declarations | A semantic check covers literals, aliases and equivalent decisions |
| `file-size` | Source files remain navigable and cohesive | Join declarations onto long lines to stay below the line cap | Ratcheted UTF-8 bytes per oversized file and long-line counts per area | A replacement catches size growth and line packing. Keep `check-move.mjs` by coordinator decision as a separate move-diff check |
| `file-url` | Pages cannot rely on local file URLs | Assemble the scheme from fragments | Actual local URL attempts and CSP behavior in page tests | Page-level tests cover local loads and enforce the relevant CSP policy |
| `gate-table` | Every loaded lint gate has an accountable, current description | Keep a row with outdated or generic content | Row-to-rule coverage and review of inaccurate descriptions | Gate documentation derives its rows from the rule registry |
| `hasown-hint` | Data-keyed lookups are safe against inherited keys | Rename the argument or add an unrelated guard | Prototype-key behavior test coverage | Semantic checks identify guarded lookups with actionable accuracy |
| `hex-colors` | Shared tokens own visual colors | Spell an equivalent literal with another CSS color syntax | Non-token color declarations across supported color formats | Token-aware style checking covers the same surfaces and equivalent values |
| `hub-members` | Core, Bot and CoreOptions remain narrow | Move members to forwarding helpers or pass the whole host through aliases | Hub forwarders and whole-host constructor counts | Structural type checks enforce narrow collaborator dependencies and hub member limits |
| `inner-html` | Renderer and Web do not inject untrusted HTML directly | Switch to another DOM insertion API | HTML insertion sites across APIs in `risky-apis` and sanitizer behavior tests | One HTML insertion gate covers all supported APIs and surfaces |
| `layer-imports` | Dependencies point toward lower layers and public contracts | Route a forbidden dependency through an allowed intermediate export | Transitive forbidden dependency paths | Resolved dependency graph checks cover indirect and direct paths |
| `main-wiring` | Startup ordering and main-process wiring hold | Retain text anchors without preserving runtime ordering | Lifecycle order and main startup behavior tests | Each individual wiring check has equivalent lifecycle coverage |
| `migrations` | Old forms disappear and each migration has an owner | Introduce a spelling the old-form counter misses | Old-form behavior and remaining consumers found in review | The ledger entry retires once the old form is absent and its replacement is enforced |
| `page-no-node` | Page code runs without Node privileges | Access a Node global through an alias or computed property | Browser startup and interaction with Node globals unavailable | Browser bundle enforcement and runtime tests cover the same dependencies |
| `plugin-name-literals` | Plugin identifiers come from the catalog | Construct the same identifier from fragments | Catalog bypasses found across use sites | Semantic checking requires catalog-backed plugin identifiers |
| `pure-files` | Browser-safe shared modules keep a safe import graph | Reach a forbidden dependency through a permitted module | Node dependencies in browser bundles | Resolved browser dependency checks enforce purity transitively |
| `raw-rename` | Durable files use the shared write path | Move the rename into an unrecognized wrapper | Direct persistence mutations outside the shared writer | Import-aware checking covers aliases and wrappers at persistence boundaries |
| `renderer-wiring` | Renderer integration and event flow hold | Preserve the expected spelling in an unused branch | Renderer behavior tests for integration and event outcomes | Each individual wiring check has equivalent public-entry coverage |
| `risky-apis` | A narrow set of risky primitives stays contained | Call the same primitive through an alias or a different API | Behavior tests and resolved call sites for each API family | Focused checks cover each family and its aliases |
| `sqlite-single-entry` | SQLite access stays behind the store boundary | Re-export SQLite from an allowed file | Consumers with access to raw SQLite outside the store | Resolved import checks enforce client access through the store API |
| `startup-imports` | Restart stays within the startup budget | Move equivalent startup work into an imported module or awaited dynamic import | Measured cold restart time and startup-budget test | Measured timing and dependency budgets catch eager work through indirect imports |
| `state-file-reads` | Persistent JSON reads use the state-file wrapper | Store the file contents in a variable before parsing | JSON state readers outside the wrapper | State reads all use the wrapper and a check covers split reads and parses |
| `swallowed-catch` | Operational errors are handled or explicitly accounted for | Add an inert statement to an empty catch | Lost errors observed in failure-path tests | Error-handling checks distinguish real handling from inert statements |
| `test-hygiene` | Tests finish on the right event and exercise behavior with full selection | Hide a fixed wait or source read behind a wrapper | Flake rate, source-text assertions and runner selection | Runner checks and semantic test analysis cover the same cases |
| `wire-message-count` | Protocol surface area stays deliberate | Add behavior to an existing tag or registry entry without adding a tag | Changed protocol capabilities and behavior per message tag | Protocol inventory and compatibility tests cover semantic changes as well as tag additions |
