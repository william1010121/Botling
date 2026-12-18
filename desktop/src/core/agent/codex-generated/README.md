# codex-generated

TypeScript types of the Codex app-server protocol, written by the Codex CLI itself. **Do not edit any file here by hand.**

- Regenerate: `node scripts/codex-gen-types.mjs` (from `desktop/`). Check for drift: `node scripts/codex-gen-types.mjs --check`.
- The command is `codex app-server generate-ts --experimental --out <dir>`. `--experimental` is needed: `dynamicTools` on
  `thread/start` is only in the experimental output. `CODEX_BIN=/path/to/codex` picks another binary.
- `VERSION` (and `types-version.ts`, not `version.ts`, which a case-insensitive disk confuses with `VERSION`; the same stamp as `CODEX_TYPES_VERSION`) is the Codex version that wrote the files. A Codex upgrade means: run the script, read the diff, commit it
  together with `test/unit/codex-generated.test.ts` still passing.
- Only the types are generated (no JSON Schema: `codex app-server generate-json-schema` exists, but nothing here needs it).
- Product code does not import these types yet (cards E17b–E17d move `codex-session-rpc.ts` and its neighbours onto them).
  `test/unit/codex-generated.test.ts` pins the shapes Botling relies on today.
- Lint: `scripts/lint/rules/file-size.mjs` skips this folder (generated lines and the `v2/index.ts` barrel exceed the caps).
