# Agent notes

- **Before writing or reviewing code, read `docs/standards-summary.md`** (every hard rule in one line, breaking one is FIX FIRST, and the short checklist; handoffs paste this file, not the full documents). Read the full rule text in `docs/code-standards.md` and the lessons in `docs/LESSONS.md` only for the tags of your area. Before merging, `cd desktop && npm run lint:premerge` says which gates the diff needs (merged tree, `--typecheck-only`, mutation log).

- **Before designing or changing any UI (design mocks, renderer/Web CSS, chat components), read `docs/ui-design-rules.md`** (hard rules: icons over text, copy the real app's look, compact controls, nothing removed to save space).

- **Engine integration & capabilities:** read `docs/engine-contract.md` before changing engine adapters, prompts, or app tools. All new Botling features go through Botling MCP by default; gate optional per-engine features on capability flags rather than adding engine-specific hacks to core.

- **Built-in plugin & distributed surface tiers:** read `docs/plugin-tiers.md` before changing built-in plugins or cross-machine surfaces. Tier 1 plugins are actively evolved; Tier 2 plugins and distributed extensions are maintenance-frozen, **except** the SSH-managed remote `botlingd`, which is Tier 1 (see `docs/plugin-tiers.md`) (severe regression/security bugfixes only, no new features or cross-app UI micro-tuning).

- **Where is this symbol:** `node desktop/scripts/where.mjs <name>` (definitions with file:line, kind and signature, and up to 40 references; `--exports <file>` for one file's exports; `--json`). Read only, about half a second. Use it before grepping for a symbol.

- **Benchmarks:** each benchmark has its own folder `bench/<name>/` (code and README in git; private cases and results in `bench/<name>/data/`, gitignored). The prompt trigger bench is `bench/prompt/`; its README says how to run it.

## Architecture map (what runs today)

`desktop/` is the one shipped app, Botling 3/4 (`package.json` 4.0.0, `"main": "out/main-v3/main.cjs"`). The 2.x folders are not a second app: they are layers of this one, all on the live path.
- **Window:** `desktop/src/main-v3/main.ts:168` requires `../main/main`, so the 2.x `src/main/main.ts` is the window's Electron main; it reaches the server through `main-v3/server-client.ts`. Renderer: `src/renderer/main.tsx` (shell) and `src/renderer/chat-frame/entry.ts` (chat page, bundles `Web/src`).
- **Server:** `botlingd` (`desktop/src/server/`) speaks the v3 `protocol` (streams, entries, slots, `server.db`); `server/intents/commands.ts` routes each command as intent, legacy, read or app.
- **Core:** the 2.x Core runs inside `botlingd`: `desktop/src/server/botlingd-start.ts:182` `new Core({...})`, so `src/core/**` (bots, workers, engines in `core/agent/*`) is live and speaks the 2.x `contract`.
- **Adapter:** `main-v3/renderer-adapter.ts`, `adapter-entries.ts`, `adapter-types.ts` turn the server's `protocol` streams back into the `contract` events the renderer expects.
- Path of one command: renderer (`contract`) → preload → `main/main.ts` → main-v3 adapter / `server-client` → unix socket → `server/` (`protocol`) → Core (`contract`) → `core/bot/*`, `core/agent/*`.
- **Where a UI-visible feature usually has to be wired:** `Web/src` or `src/renderer` (UI), `src/contract` (command/event type), `src/server/intents` (route), Core (`src/core/server.ts`, `core/bot/*`), and, for a new event, `src/protocol` plus the main-v3 adapter. Chat files have two handlers: `main-v3/content-protocol.ts` first, then the 2.x `chatFile()` in `main/main.ts` for files the server has not indexed.
- Not live in the app: `desktop/src/remote/`, `desktop/web-remote/`, `relay/` (Remote v1, off by default, `docs/remote-v1.md`); `core/main.ts` (the stand-alone core process used only by `botling run` and the stdio test harness). (`core-v5/` was removed from main on 2026-12-15; it is kept as the tag `archive/core-v5-2026-12-15`.)

## Desktop app (`desktop/`)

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
- **New worktree:** run `desktop/scripts/link-deps.sh` once (no `npm install`). It links
  `desktop/node_modules` and `Web/node_modules` to the shared install for this lockfile on the
  internal disk (`$HOME/botling-deps/desktop-<lock hash>`, made with `npm ci` the first time;
  `BOTLING_DEPS_DIR` moves it; keep it off external disks, since programs run from it). Run it again after `package-lock.json` changes.
- Run only the relevant checks for your change and reuse evidence you already have. Do not run the
  full suite (`npm test`, `npm run test:unit`), e2e, live or packaged tests, or a package build
  during development. The full suite runs once, before a release.
- **Built-in plugin hot update:** after a merge, `desktop/scripts/push-builtin-plugin.sh <name>` (e.g. `botling.catchup`) puts the plugin's
  new build into the running app's `builtin-overrides` (honored only while the app's Developer mode is on); no app build, no restart (`desktop/builtin-plugins/README.md`, `src/core/plugins/overrides.ts`).
  The core (`desktop/src/core` server, main process) and `botling.orchestration` still need a new build.
- **Dev build:** `npm run dist:dir` (the unpacked app, about 15 s). Put its output and caches on a
  volume with free space: `BOTLING_DIST_DIR`, `electron_config_cache`, `ELECTRON_BUILDER_CACHE`
  (see `desktop/README.md`).
- `npm run build` only bundles `out/` (under a second); `npm run typecheck` is `tsc --noEmit` (runs on the Linux host via `remote-test.sh`, never locally on the Mac).
