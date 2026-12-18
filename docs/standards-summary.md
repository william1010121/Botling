# Standards summary (paste into every implementer and reviewer handoff)

Breaking a hard rule is FIX FIRST. Full rule text (Why, Check): `docs/code-standards.md`. Read it, and the
`docs/LESSONS.md` lessons, only for the tags your card touches: fs, wire, ui, grant, import, test, merge, secret, build,
web, components. Before merging: `cd desktop && npm run lint:premerge` says which gates the diff needs (merged tree,
typecheck, mutation batch); the coordinator runs it with `--gate` and the evidence.

Hard rules (`[machine]` = a script holds it; the rest a reviewer reads):
- **CS-01** [wire, grant] A key that comes from data: `Object.hasOwn` or a `Map` before `obj[key]`.
- **CS-02** [grant, wire] A check that lets an action go ahead (grant, hash, membership, switch, target exists) is made again where the action happens, after every `await` since the check (`lint:premerge` lists those awaits); a test changes the state during that `await` and expects a refusal.
- **CS-03** [machine; test] A boundary diff (security, authorization, file-write/symlink/path, persistence, network/RPC protocol) merges only with a `desktop/scripts/mutation/run.mjs` result: baseline passed, every mutant killed. Survivors go in that log and the review, not in LESSONS. Implementers write the tests; the reviewer runs the batch.
- **CS-04** [machine; merge, test] Before merging, merge main into the branch and run the related tests of both sides on that merged commit (a file already red on main is left out and named in the review). A cause that breaks one test (moved file, golden, plugin or declaration list, id format, count) is fixed in every test in the same commit.
- **CS-06** [machine; build, test] A TypeScript contract change (export, signature, interface, union, nullable) passes one `remote-test.sh <sha> --typecheck-only` before merge. Never `tsc` on the Mac. A test of an untyped module uses `// @ts-expect-error`.
- **CS-08** [test] A test waits for the event it needs, never a fixed delay, a count or an earlier marker (fixed delays: `test-hygiene` lint); timing tests loop 10× inside one remote run.
- **CS-10** [wire] Test the largest schema-valid payload at a frame boundary.
- **CS-11** [ui, wire] Replaying the same logical action (retry, double tap, reopen) has its effect once.
- **CS-12** [grant, fs, wire] A missing or invalid authorizing input refuses the protected operation.
- **CS-14** [ui, wire] Text a handler, mover or reset takes off one surface stays visible somewhere.
- **CS-15** [wire, test] A replacement process, head or turn starts only after the old process group's exit is confirmed; a test holds the old group alive and asserts the new work waits.
- **CS-16** [ui, web] A style, font, script or event a UI output relies on is shown to work on the surface that delivers it (a standalone export opened on its own, without its host page); a string match is not enough.
- **CS-17** [fs] A file another party can change is read through one opened descriptor that was checked (regular file, size cap, same dev:ino); an escaping symlink, a folder or a FIFO is refused without blocking; never check a path and then read the path again.
- **CS-18** [test] A prompt or brief sentence that names a tool, script, block kind or ability reaches only recipients that have it, or says "when available".
- **CS-19** [ui, wire] A speed shortcut (skip, delta, optimistic) names what it leaves out, and a test changes exactly that; a snapshot that omits a field means "unchanged", never "empty".
- **CS-20** [test] A rewritten flow lists the guards and clean-up steps of the code it replaces and where each went; a dropped one is named; a moved guard has a test. In a prompt or tool description, a sentence that limits what the model may do or choose counts as a guard.
- **CS-22** [wire, ui] A refused or lost hand-over (size cap, failed post, error answer) shows a reason or retries, never a blank, a stuck loading text or an empty list; a test makes it fail once.
- **CS-24** [fs, test] A change that makes an external CLI (Claude, Codex, Antigravity) read a file, apply a setting or use a tool shows the real binary doing it in the card note, not only a unit test of what we wrote or sent.
- **CS-25** [wire, test] A stored or wire field that is added or removed is read by a reader that skips what it does not know; the test feeds a record from the other build and the list still loads.

Gone (ids never reused): CS-05, CS-07, CS-21, CS-23 never landed; CS-09 → CS-03; CS-13 → advice (L-031).

Checklist (answer each in the note's "Standards check": done / n/a):
1. Paths: compare `fs.realpathSync.native` results (nearest existing ancestor for a new path; plus dev:ino for `/System/Volumes/Data`), never typed strings or the JS `realpathSync`. (L-001)
2. Writes: stage beside the target, `O_NOFOLLOW` / `"wx"`, fstat = same dev:ino, one same-parent rename; never follow a symlinked folder without a visited set. (L-002, CS-17)
3. Outside text (peer, user, row, file name): one clean line, control characters escaped, before a prompt, log or terminal. (L-004)
4. Secrets never in error text, reports, logs or an outbox: name the file, not its contents. (L-015)
5. Size limits count JSON-escaped UTF-8 bytes with the header; test the largest legal input. (L-005, CS-10)
6. An outside id used as a path part passes `/^[A-Za-z0-9_-]{1,64}$/` first. (L-006)
7. Fail closed: a throw, null, missing value or timeout refuses; never "allowed" or a skipped check. (L-009, CS-12)
8. Every guard you add has a test that fails when it is removed (CS-03 checks boundary guards by mutation); a packaged-only path gets a test that simulates packaged mode. (L-013)
9. Test budget (AGENTS.md): implementing ≤ 2 `remote-test.sh` runs, review 1, fix 1, re-review 0; related test files only; no `--typecheck` on test runs; never rerun to be sure; over the limit, stop and report.
