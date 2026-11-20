# prompt-arch (prompt architecture, M8 complete — v2 only)

Every Botling system text (all heads, workers, card worker, component editor, and catch-up summary across Claude, Codex, and Antigravity) is composed here in one go from typed fragments in the v2 layout. Design: `.bot/artifacts/prompt-architecture/design.md`.

- `types.ts` – `Fragment` (`id`, `section`, `when`, `text`), `PromptContext` (the bot's input, the desktop layer, and the typed `flags`), and specialized inputs (`ClaudeWorkerInput`, `CardWorkerInput`, `ComponentEditorInput`, `SummarizerInput`).
- `context.ts` – `makeContext` derives the typed switches from settings and the bot's identity. A fragment never reads another fragment's text.
- `layouts.ts` – `V2_SECTIONS` (all heads: `projectHead`, `ownBot`, `subBot`, `mainBot`, `maintainer` across Claude, Codex, and Antigravity), `V2_CODEX_WORKER_SECTIONS`, and `V2_AGY_WORKER_SECTIONS`. Every section is rendered in fixed schema order (`role`, `invariants`, `reply`, `work`, `state`, `actions`, `engine`, `bot`); empty sections are omitted.
- `fragments/v2.ts` – all head fragments. Nothing names a bot or a path outside `<bot>` (T0 cache invariant, design.md §5); each engine is told only the tools and tags it actually has (L-023). Held-out-validated `<reply>` prose is frozen across Claude `<card>`, Claude `<show>` / plain, Codex `<show>` / plain, and Antigravity plain. Maintainer loads build-first, shelf/20-cap, responsive component, and visual-tool procedures on demand from the `botling-maintainer` skill (`../maintainer-skill.ts`, wired only into Maintainer's `agentWiring`).
- `fragments/v2-workers.ts` – v2 fragments for Claude, Codex, and Antigravity execution workers, the card worker (B15: no `"Files touched"` rule), the component editor (`<= 6,000` chars body + YAML frontmatter), and the catch-up summary (B16: `<role>`, `<invariants>`, `<reply>` `<= 1,500` chars).
- `schema.ts` – plugin slot ids (`reply.output`, `actions.tags`, `state.extra`; `work.rules` is the orchestration plugin's typed rules), per-entry and total caps, and v2 section/total character budgets enforced by `test/unit/prompt-arch.test.ts`, `test/unit/prompt-arch-v2.test.ts`, and `test/unit/prompt-arch-m6.test.ts`.
- `slot-lines.ts` – filters plugin slot entries by role, engine, and capability (`requires`, L-023) in deterministic `plugin, id` order within slot caps, rendering `{{artifacts:…}}` as `<artifacts folder>` so sections 1–7 remain static-prefix neutral.
- `compose.ts` – single rendering path (`renderV2Sections`) for `composeSystem` (`composeV2`), `composeWorker`, `composeClaudeWorker`, `composeCodexWorker` (+ `composeCodexWorkerStandalone`), `composeAgyWorker` (+ `composeAgyWorkerStandalone`), `composeCardWorker`, `composeComponentEditorBody` / `composeComponentEditorV2`, and `composeSummarizer`.
- `words.ts` – shared constants and sentence builders (re-exported by `../prompts.ts`).
- `notes.ts` – family N app notes (`(App: …)`), the sole place in `src/core` permitted to construct app notes (`NOTE_KINDS`).

Invariants enforced by `test/unit/prompt-arch-lint.test.ts` and `test/unit/prompt-arch.test.ts`:
- Zero legacy layouts, zero patch sites (`LEGACY` and `NARROW_LEGACY` allowlists are empty), zero `(App:` literals outside `notes.ts`.
- Full-matrix structural checks: exact section order, zero stray text outside `<section>` tags, section & total budgets, zero duplicate/near-duplicate sentences (5-gram Jaccard >= 0.8), zero dead fragments, L-023 capability probes, T0 static prefix byte-identical before `<bot>`, no component catalog in system text, and plugin slot rejection.
- Inspect any composed prompt with `node desktop/scripts/dump-prompt.mjs <bot> [--role head|worker|card-worker|editor|summarizer] [--engine claude|codex|agy]`.
