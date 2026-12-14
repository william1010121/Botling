# Mutation harness

One fixed script for the CS-03 / L-010 mutation batch, so a reviewer does not hand-write one each time.
It enforces the baseline and rebuild part of CS-03 (formerly CS-09, L-017): a passing no-mutant baseline first, `out/` rebuilt around every mutant, survivors kept and re-runnable.
No dependency (StrykerJS is deferred).

```
node scripts/mutation/run.mjs <mutants.json> [--out <dir>] [--dry-run] [--only id,id]
node scripts/mutation/run.mjs --only-survivors <result dir> [--out <dir>]
options: --test-cmd "<cmd>"   default "npx vitest run" (the test files are appended)
         --build-cmd "<cmd>"  default "npm run build"
         --timeout <s>        per command, default 900
```

Run it from inside the checkout (`desktop/` or the repo root). It finds the git root itself; `file` and `tests` paths start at `desktop/`
(or at the root when there is no `desktop/package.json`; or at the JSON's `"cwd"`, a path relative to the root).

## Input

```json
{
  "tests": ["test/unit/safety-check.test.ts"],
  "build": true,
  "mutants": [
    { "id": "m1", "file": "src/core/agent/stream.ts", "find": "exact text, once", "replace": "text", "why": "the guard being probed" }
  ]
}
```

- `find` must match the file exactly once. Zero or several matches, a missing or untracked file, a path with `..`, or `find === replace` makes the mutant `invalid` (reported, never skipped silently).
- `build` defaults to `true`: leave it on whenever any selected test reads `out/` (tests that drive the built core through `CoreHarness`, plugin frame tests that read a prebuilt `ui.js`). Use `--build-cmd` for a plugin's own build.
- See `example.mutants.json` (a real batch against `stream.ts` and `safety-check.test.ts`).

## What a run does

1. Refuses a dirty git tree (tracked files; exit 2).
2. Baseline: build (if `build`), then the tests with no mutant. A failing baseline voids the batch: exit 2, every mutant `not-evaluated`, nothing is "killed".
3. Per mutant: apply it, build (if `build`), run the tests, record the verdict, restore with `git checkout -- <file>`, check the tree is clean, rebuild (if `build`) so `out/` never keeps a mutant.

| status | meaning |
|---|---|
| `killed` | tests failed (`killedBy: tests`) or the mutant did not build (`killedBy: build`, counted separately) |
| `survived` | tests passed with the mutant applied |
| `invalid` | `find` did not match once, or the file is bad |
| `not-evaluated` | could not be judged: test/build command missing (exit 126/127) or timed out, interrupted, or the batch stopped. Never count it as killed or survived; re-run it with `--only <ids>` |

Output (default `$TMPDIR/botling-mutation/<timestamp>`, or `--out`): `result.json`, `summary.md`, `survivors.json`, `logs/<id>.log`.
`result.json` and `summary.md` record the commit the batch ran on (`commit`); `lint:premerge` refuses a result without one, from a commit outside the branch, or older than a branch change to a boundary file.
`survivors.json` has the input format, so `--only-survivors <result dir>` re-runs exactly the survivors (after the fix round, CS-03).

Exit codes: `0` all killed · `1` a survivor, invalid or not-evaluated mutant · `2` refused (bad input, dirty tree, failing baseline, tree not restored) · `130` interrupted.

It always restores the file (try/finally, and on SIGINT/SIGTERM it kills the running test command, restores, writes the partial result). It never commits and never pushes.
A mutant must be judged on the checkout it ran in: do not run two batches in the same checkout.

`--dry-run` validates the JSON, the test paths and that each `find` matches once; it runs nothing (safe locally, any tree state):

```
node scripts/mutation/run.mjs scripts/mutation/example.mutants.json --dry-run
```

## Using it as a reviewer (one-connection rule)

Run it on the Linux test host in the same single ssh session as the review's other tests (`AGENTS.md` test budget):
check out the commit under review, `desktop/scripts/link-deps.sh`, write the mutants file, then

```
node scripts/mutation/run.mjs mutants.json --out ~/mutation-out/<card>
```

and copy `summary.md` back. Read the baseline line first. Never run the batch on the Mac (it runs the product tests).

## Scope (CS-03)

Only for boundary diffs: security, authorization/permissions, file-write/symlink/path containment, persistence/data-integrity, network/RPC protocol.
General UI, CSS, copy/prompts, layout, docs and non-security plugin changes skip it (`npm run lint:premerge` lists the boundary files a diff touches). Each mutant removes or weakens one guard the diff added (`why` names it).
The branch merges only with a result whose baseline passed and in which every mutant was killed, after the fix round's `--only-survivors` re-run: `npm run lint:premerge -- --gate --mutation-log <result dir or log> …` checks it. An equivalent mutant is taken out of the batch file and named in the review with the reason. Survivors are recorded in the result and the review, not in `docs/LESSONS.md`.

## Tests

`node --test scripts/mutation/run.test.mjs` uses only temp git repos and a fake test command (no vitest, no product code).
