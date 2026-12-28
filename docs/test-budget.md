# Test budget

Moved unchanged from `AGENTS.md` ("Desktop app (`desktop/`)").

- **Test budget (user decision 2026-11-16; updated 2026-11-26): run tests as little as possible; one full confirmation at the end.**
  - Final confirmation, once: after the branch is merged into main, one
    `desktop/scripts/remote-test.sh <sha> --typecheck <all related test files>`. Only if it passes, build.
  - Pre-merge lightweight typecheck (`CS-06` / `L-022`): when a branch changes non-trivial TypeScript signatures,
    exports, interfaces, unions, or nullables (including test files), run
    `desktop/scripts/remote-test.sh <sha> --typecheck-only` once before merge (uses the Linux host's short-queue slot
    and warm incremental `.cache/tsc`, replacing manual `where.mjs` eyeballing). Pure docs/CSS/copy changes skip it.
  - Every other step makes at most 1–2 `remote-test.sh` runs, never with `--typecheck`, only the related test files:
    implementing worker at most 2; review 1 (related tests; include the single-connection mutation batch in the same
    connection **only** when the diff touches security, authorization/permissions, file-write/symlink/path-containment,
    persistence/data-integrity, or network/RPC protocol boundaries — general UI, CSS, copy/prompts, layout, docs, and
    non-security plugin changes skip mutation checks, see `CS-03` / `L-010`); fix round 1; re-review none of its own
    (it reads the fix round's result). `npm run build` on the Mac does not count.
  - User decision 2026-12-01: for narrow-interface refactor cards (`XHost = Readonly<Pick<…>>`), `--typecheck-only` runs do not count toward the limits above.
  - Over the limit: stop and say so in your report; do not rerun. A run lost to an ssh drop or that returned no
    result does not count.
  - A check batch that came out void (baseline failed, wrong command, nothing evaluated) may be rerun once without asking (user decision 2026-12-24); a second failure is reported.
  - A `remote-test.sh` call answered from the memo (`remote-test: cached result from …`, nothing was run) does not
    count toward these limits; only real runs count, and a `--fresh` run is a real run.
- **No `test:changed`, `tsc` or `npm run typecheck` on the Mac** (the biggest CPU load, and it typechecks). Locally
  run only `npm run build` (fast). Typechecks run on the Linux test host via
  `remote-test.sh <sha> --typecheck-only` (pre-merge for non-trivial TS signature/type changes) and in the single
  post-merge final confirmation above.
