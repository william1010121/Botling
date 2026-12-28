# Agent notes

- **Before writing or reviewing code, read `docs/standards-summary.md`** (every hard rule in one line, breaking one is FIX FIRST, and the short checklist; handoffs paste this file, not the full documents). Read the full rule text in `docs/code-standards.md` and the lessons in `docs/LESSONS.md` only for the tags of your area. Before merging, `cd desktop && npm run lint:premerge` says which gates the diff needs (merged tree, `--typecheck-only`, mutation log).

- **Before designing or changing any UI (design mocks, renderer/Web CSS, chat components), read `docs/ui-design-rules.md`** (hard rules: icons over text, copy the real app's look, compact controls, nothing removed to save space).

- **Engine integration & capabilities:** read `docs/engine-contract.md` before changing engine adapters, prompts, or app tools. All new Botling features go through Botling MCP by default; gate optional per-engine features on capability flags rather than adding engine-specific hacks to core.

- **Built-in plugin & distributed surface tiers:** read `docs/plugin-tiers.md` before changing built-in plugins or cross-machine surfaces. Tier 1 plugins are actively evolved; Tier 2 plugins and distributed extensions are maintenance-frozen, **except** the SSH-managed remote `botlingd`, which is Tier 1 (see `docs/plugin-tiers.md`) (severe regression/security bugfixes only, no new features or cross-app UI micro-tuning).

- **Where is this symbol:** `node desktop/scripts/where.mjs <name>` (definitions with file:line, kind and signature, and up to 40 references; `--exports <file>` for one file's exports; `--json`). Read only, about half a second. Use it before grepping for a symbol.

- **Benchmarks:** each benchmark has its own folder `bench/<name>/` (code and README in git; private cases and results in `bench/<name>/data/`, gitignored). The prompt trigger bench is `bench/prompt/`; its README says how to run it.

- **Architecture map:** before tracing where a feature runs or has to be wired (app layers, command path, which folders are live), read `docs/architecture-map.md`. `desktop/` is the one shipped app; `desktop/src/remote/`, `desktop/web-remote/` and `relay/` are not live.

## Desktop app (`desktop/`)

- **Test budget: read `docs/test-budget.md` before running any test.** Hard rules: run tests as little as possible; no `test:changed`, `tsc` or `npm run typecheck` on the Mac (only `npm run build` there; typechecks run on the Linux test host via `desktop/scripts/remote-test.sh`); no full suite, e2e, live or packaged tests or package build during development.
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
