# Code standards

Read this before you write or review code. It has two parts:

1. **Hard rules.** Breaking one is FIX FIRST in review, with no exceptions.
2. **Common-mistakes checklist.** Every implementer and reviewer handoff includes it word for word, and every
   implementation note answers each item in a "Standards check" section (done / not applicable). Review files say
   "Standards: checked" or "Standards: broken (<items>)".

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

## CS-03 · Every guard a change adds has a test that fails when the guard is removed; a surviving mutant is FIX FIRST   (from L-010, promoted 2026-11-18)
Why: Mutation batches at review found unprotected guards on all four days: nine guards in M5-07b (2026-11-15), 1 of 16 in the install check (2026-11-16), 6 of 44, 6 of 35 and 7 unprotected guards on the Pin area cards (2026-11-17), and a dozen probes written for survivors on 2026-11-18.
Check: The reviewer's one-connection batch (L-010); every survivor is either killed by a probe in the fix round or named an equivalent mutant in the review with the reason.

## CS-04 · A change that moves or splits a source file, re-records a golden or shared fixture, or changes an id format or a count (and a fix for a test such a change broke) searches every test that reads that file, fixture or value and fixes them in the same commit   (from L-011, promoted 2026-11-18)
Why: main went red after M7-S30b moved a line out of the file a test's allowlist named, and four more tests read the old file after the splits (2026-11-16); the re-recorded `plugins-list` golden broke `renderer-plugin-feed` and `m7-surfaces-2x` and the same fixture was fixed in three more commits (2026-11-17); the minted-id change of 2026-11-15 broke five tests after the first fix repaired two.
Check: The reviewer runs `grep` for the moved path, the fixture name or the changed value across all test files (`desktop/test`, `desktop/builtin-plugins/*/test`, `Web`), and every hit is in the diff or named as unaffected.

## CS-06 · Before hand-off, every import a change adds or renames is checked against the file that exports it, and every value written into a typed field is checked against that field's type (a union, a nullable); a test for an untyped module uses `// @ts-expect-error`   (from L-022, promoted 2026-11-18)
Why: `tsc` runs only in the final confirmation, so these errors surfaced after merges, one fix commit each: a nullable line id and a storage type (2026-11-16), a missing union value (`TraceData.by`) and missing imports (2026-11-17), an untyped `jsdom` fixed twice, a missing type import and an import name clash (2026-11-18).
Check: The implementer's "Standards check" lists the added imports looked up with `node desktop/scripts/where.mjs --exports <file>` and the typed fields written; the reviewer re-reads the added imports and those writes.

## CS-08 · A test that waits on a timer, a process or a log waits for the event it needs (a gate file, the log line itself), never a fixed delay, a count, or a marker that comes before the event, and asserts the promised result, not a side effect that appears at a varying time   (from L-014, proposed 2026-11-22)
Why: the two-server test failed in 2 of 16 runs on a wrong side-effect assertion (2026-11-15); CI flakes came from a fake task that ended after 0.6 s, and a count taken once instead of waiting for the log line (2026-11-19); the botlingd prune test waited for a marker that comes before the pruned line (2026-11-21).
Check: The reviewer reads every wait in the new test and names the event it waits for; a test that starts servers, waits on timers or races processes is looped 10 times inside one `remote-test.sh` run (on the host), not as 10 runs.

## CS-09 · A batched mutation check starts from a passing no-mutant baseline (a failing baseline voids the batch), and rebuilds `out/` after applying each mutant before tests that read the built core   (from L-017, proposed 2026-11-22)
Why: a batch of 27 checks reported all caught while its baseline already failed (2026-11-18); mutants judged without a rebuild of `out/` looked like survivors (2026-11-16); the compact chrome batch's copy had no built core `out/`, so its baseline failed (2026-11-21).
Check: The review's batch script runs the selected tests once with no mutant first and stops when that fails; the reviewer reads the baseline line of the result, and a mutant whose only killer reads `out/` is reported "not evaluated" unless `npm run build` ran after applying it.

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
11. Tests: every guard has a test that fails when it is removed; the implementing worker only writes
    the tests and runs the related test files, it does NOT run a mutation check (the reviewer does it once,
    as one batch, see L-010); each fix commit brings its own probe test; timing or two-process tests repeat their 10 runs inside one remote-test run (loop on the host), not as 10 runs;
    packaged-only branches get a test that simulates packaged mode. (L-010, L-012, L-013, L-014)
12. Before review: merge your base (main or the open batch) so the review sees the merged tree; the related tests of
    both sides run once on it, inside your budget of at most 2 remote-test runs (no `--typecheck`); the one full
    typecheck run happens after the merge into main. When a test breaks for a cause, fix every test with that
    cause. Over the budget: stop and report. (L-011)
13. Test budget: at most 1–2 `remote-test.sh` runs per step (implementing 2, review 1, fix 1, re-review 0),
    only related test files, no `--typecheck`; one full `--typecheck` confirmation after the merge into main,
    then build. Never rerun to be sure. (AGENTS.md "Test budget")
```

Hand-offs also paste every hard rule above (none yet) and the one-line rules of the lessons whose tags match the
card (`fs`, `wire`, `ui`, `grant`, `import`, `test`, `merge`, `secret`, `build`).
