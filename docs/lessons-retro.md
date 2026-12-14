# Nightly lessons retro

The procedure one worker follows each night to record the day's mistakes, propose a hard rule when a lesson has
earned it, and re-evaluate the rules that are due. It takes about 15 minutes. Any engine and model may run it (the
nightly routine hands it to one app-managed worker). It needs no judgment beyond matching findings to lessons: every
count is checked by a script, and a promotion or retirement lands only after a second worker checks it (§5, §6).

**File layout (since 2026-12-15).** Do not follow an older prompt or memory that puts evidence in `LESSONS.md`:

| File | Holds | The retro |
|---|---|---|
| [`lessons-evidence.md`](lessons-evidence.md) | every evidence line, each lesson's status history, the run notes ("Runs"), the watch list | appends here |
| [`LESSONS.md`](LESSONS.md) | per lesson: Rule, Why, Tags, Status and one `Evidence:` count line; the one-line `Last run:` cursor | updates counts, statuses, the cursor; adds new lessons |
| [`code-standards.md`](code-standards.md) | the hard rules in full and the table "Hard rules and the checks that hold them" | proposes, re-evaluates, retires |
| [`standards-summary.md`](standards-summary.md) | one line per live hard rule and the short checklist; pasted into every handoff (≤ 8,000 bytes) | keeps in step with the rules |

The retro writes only these four files. It never changes code, `AGENTS.md` or the review files, and never commits
to main. `node desktop/scripts/lint/rules/standards-docs.mjs` (no dependency install needed) fails when an evidence
line lands in `LESSONS.md`, a lesson heading is missing from the archive, a lesson's `Evidence:` count is wrong, the summary misses or keeps a wrong rule
line, or the summary grows past 8,000 bytes. Run it before each commit.

## 1. Set up

- Date `D` = today in Asia/Taipei (`TZ=Asia/Taipei date +%F`).
- Base: `main`. If an earlier lessons branch is not merged into main yet
  (`git branch --no-merged main --list 'bot/*lessons*'`), start from the newest of those instead, so the counts carry
  over, and say so in the report.
- A worktree and branch for tonight (`bot/v3-lessons-D`, or the name the assignment gives). No `link-deps.sh`, build
  or tests are needed.
- Window: from the `Last run:` time in `LESSONS.md` to now. A missed night is not lost: the window covers every day
  since the last run.

## 2. Read

Everything in the window, from the main checkout (its `.bot/` folder is not tracked by git; the main checkout is the
first path `git worktree list` prints):

1. Commits on main and every other branch:
   `git log --all --since='<Last run>' --format='%h %ad %s' --date=iso-local`, then the full message of anything
   whose subject has `review fix`, `re-review`, `follow-up`/`followup`, `Revert`, `fix`, `stale`, `broken` or
   `flaky`. Merge messages carry the card and the review verdict.
2. The chat archive `.bot/archive/YYYY-MM.md` for the window (review verdicts, FIX FIRST findings, failing final
   confirmations); review files under `.bot/artifacts/` when one exists.
3. Test logs `.bot/remote-test-logs/` and `.bot/remote-test-logs-review/` for the window: failing runs, and for
   boundary merges whether a clean mutation log exists (see "Find").

## 3. Find

| Category | Look for |
|---|---|
| `rework` | a second or later review of the same card, a follow-up branch, a finding introduced by a fix, a fix that was only half done |
| `bad-merge` | main or a batch failing after a merge, a revert, a batch sent back, a fix for tests "broken since" a merge, a merge that skipped a gate `npm run lint:premerge -- --gate` would have required |
| `thin-check` | vacuous assertions, flaky or skipped tests, a bug reachable only in a case the tests never ran (case-insensitive disk, packaged app, largest input), "not verified" in a note |

- **A surviving mutant is not a lesson.** It belongs in the mutation log and the review, and CS-03 keeps the branch
  from merging until it is killed. Record nothing for it. Only a boundary diff that **merged** without a clean
  mutation log is evidence (`bad-merge` under L-010).
- Skip findings that are only wording or info level, unless the same thing keeps coming back.
- To check what a merge needed: `cd desktop && node scripts/premerge-check.mjs --base <merge>^1 --head <merge>^2`.

## 4. Write

For each finding:

1. **Match first.** If an existing lesson's rule would have prevented it, append one evidence line under that
   lesson's heading in `lessons-evidence.md`, after its last evidence line:
   `  - <date> | <category> | <source> (what happened, a few words) | fix <hash>, merge <hash>`.
   The date is the date of the review or commit (Asia/Taipei), not tonight. A finding that matches a `folded → CS-nn`
   lesson goes under the lesson that rule came from (the one named in the rule's heading). If the rule needs to be a
   little wider to cover it, widen the wording in `LESSONS.md` and keep the id.
2. **Otherwise add a lesson** `L-NNN` (next free number): in `LESSONS.md` the heading, Rule, Why, Tags, Status
   (`open · days 1 of 3 (date)`) and the `Evidence:` count line; in `lessons-evidence.md` the **same heading word for
   word** (in id order, before `## Watch list`), then `- Evidence:` and the line. At most 10 new lessons a night; prefer
   medium-or-worse findings and repeats. A pattern seen once at low severity goes on the watch list (bottom of
   `lessons-evidence.md`) instead.
3. **Recount** every lesson you touched from its archive lines: in `LESSONS.md` set
   `- Evidence: N line(s) on D day(s), last YYYY-MM-DD ([archive](lessons-evidence.md))` and, for an `open` lesson,
   `- Status: open · days D of 3 (date, date, …)`. The `standards-docs` check in step 6 recounts every lesson and
   prints the line to write when a count is wrong. A status change with a reason gets one line under the lesson's
   heading in the archive (`- Status D: <what changed and why>`).
4. Verify every hash you wrote: `git cat-file -e <hash>^{commit}` must succeed. Verify every file you named exists.
   No secrets, IP addresses, host names, emails or home paths in the files.
5. **Run notes:** add one bullet at the top of "Runs" in `lessons-evidence.md` (window, refs read, what was recorded,
   what was not verified; after §6, add each re-evaluation verdict as `CS-nn <verdict> <ratio>` in commit 3). Set the cursor in `LESSONS.md` to one line:
   `Last run: <TZ=Asia/Taipei date +%Y-%m-%dT%H:%M%z> · main <hash> · details under "Runs" in lessons-evidence.md`.
6. `node desktop/scripts/lint/rules/standards-docs.mjs` prints 0 findings.

Commit 1, on the retro branch: `lessons: retro D (N new, M updated)`.

## 5. Propose promotions

A lesson whose status is `open` and whose days reach 3 is a candidate. `advice` and `folded` lessons are never
proposed. A candidate is proposed only with **one** of:

- **a mechanical check**: a lint rule (`desktop/scripts/lint/rules/`), a test file, or a check of
  `npm run lint:premerge`, that exists or that the proposal names as a card for the coordinator (with what it would
  match); or
- **a reason no script can hold it**: one sentence saying why the rule is semantic (for example "which input authorizes
  an action is not visible in the text"), written as the `Held by` cell with the tag `[review]`.

A candidate with neither stays `open`; the report says "needs a check". Then:

1. Add `## CS-nn · <rule>   (from L-NNN, proposed D)` to "Hard rules" in `code-standards.md` with `Why:` (citing the
   evidence dates) and `Check:`. `nn` is the next number never used: tombstones (`## CS-nn · → …`) count as used. Keep
   the rule as narrow as the evidence: a hard rule is FIX FIRST for everyone.
2. Add its row to "Hard rules and the checks that hold them": `Held by`, `Re-evaluate` = D + 14 days
   (`date -j -v+14d -f %F D +%F` on the Mac, `date -d 'D + 14 days' +%F` on Linux), the tag.
3. Add `- **CS-nn** [tags] <one line>` to `standards-summary.md`. The summary must stay ≤ 8,000 bytes; shorten another
   line if it would not.
4. Set the lesson's status to `proposed → CS-nn`.

Commit 2 (one per promotion), on the same branch: `lessons: propose CS-nn from L-NNN`.

The proposal lands only after **a second worker** (not the retro worker; any engine) checks it: the evidence lines are
real and are the same mistake, the rule is right and not wider than the evidence, the check or the reason holds. On a
pass the coordinator changes "proposed" to "promoted" in the heading and the lesson's status to `promoted → CS-nn
(date)`, then merges. On a fail the commit is reverted on the branch, the lesson goes back to `open`, and the id gets a
tombstone `## CS-nn · → L-NNN: never landed (proposed D, reverted at its review <hash>)`.

## 6. Re-evaluate rules that are due

Every promoted rule is re-evaluated **2 weeks after promotion** (the `Re-evaluate` column), with the before/after
share method of the lessons impact analysis (2026-12-15). Run:

```
node desktop/scripts/lessons-share.mjs --date D
```

It splits each rule's evidence (its lesson plus lessons `folded` into it) at the promotion date, or at the date a
script took the rule over ("held by a script YYYY-MM-DD" in the heading), and compares the rule's share of all
evidence lines before and after, with a 95% interval. A rule held by the pre-merge gate counts only `bad-merge` lines
(the mistakes that got past the gate). For each rule marked `(due)`:

| Verdict | Then |
|---|---|
| `effect` (interval below 1) | keep; `Re-evaluate` = D + 28 days |
| `inconclusive` | keep; `Re-evaluate` = D + 14 days. At the third inconclusive result in a row a `[review]` rule counts as `no effect` (earlier verdicts: search "Runs" in `lessons-evidence.md` for the rule id) |
| `no effect` (ratio ≥ 1 with a line after the split) | **propose retirement** (below) |
| `too early` | leave the date |

Retirement proposal (commit `lessons: retire CS-nn (no effect)`): replace the rule with a one-line tombstone
`## CS-nn · → L-NNN (advice): retired D (ratio R [low–high] after N days; was: <short rule>)`, delete its row in the
checks table, move its summary line to the "Gone" line of `standards-summary.md`, and set the lesson's status to
`advice · retired from CS-nn on D`. A rule with a `[check: …]` tag is retired only together with a note saying whether
its lint rule or test stays (a check that still catches real mistakes stays even when the written rule goes). The
second worker checks the numbers (re-run the script) and the coordinator merges, as for a promotion; the owner's
decision of 2026-12-15 made this the standing procedure. Ids are never reused.

Commit 3 (if anything changed): `lessons: re-evaluate D (kept …, retire …)`.

## 7. Report

Never merge or push. The coordinator merges the branch into main. Report in at most 6 lines:

1. Branch and commit(s), hashes.
2. New lessons: id and one-line rule each.
3. Lessons with new evidence and their day counts; the most repeated mistake of the window.
4. Promotion proposals (`CS-nn` from `L-NNN`, with its check or reason), "needs a check" candidates, or "none".
5. Re-evaluations: each due rule's ratio, interval and verdict; retirement proposals.
6. Anything not read or not verified (a missing log, an unknown hash).
