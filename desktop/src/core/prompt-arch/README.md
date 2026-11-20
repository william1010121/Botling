# prompt-arch (prompt architecture, steps M1 to M7)

Botling's system texts are composed here, in one go, from typed fragments. Design: `.bot/artifacts/prompt-architecture/design.md`.

- `types.ts` – `Fragment` (`id`, `section`, `when`, `text`), `PromptContext` (the bot's input, the desktop layer, and the typed `flags`).
- `context.ts` – `makeContext` derives the flags from settings and the bot's identity. A fragment never looks at another fragment's text.
- `fragments/*.ts` – the words, by schema section (`role`, `invariants`, `reply`, `work`, `state`, `actions`, `engine`, `bot`); `slots.ts` is where
  the plugins' slot lines go (`actions.tags` after `<show>`, `reply.output` after the results rule, `state.extra` after the Note rule; a text without
  such a place gets them at its end); `v2-workers.ts` holds the worker, card-worker, component-editor, and catch-up summarizer v2 fragments (M6).
- `schema.ts` – the slots a plugin may fill (`reply.output`, `actions.tags`, `state.extra`; `work.rules` is the orchestration plugin's typed rules) and
  their caps (400 / 240 / 240 characters a line, 800 / 1,200 / 600 in all). Pure values: the plugin manifest check imports it too.
- `slot-lines.ts` – which entries a text is told (roles, engines, `requires`; L-023: a line about components never reaches Antigravity) in the order
  plugin, then id, within the slot's total, rendered as list items. Plugins contribute **only** through here (`contributes.promptSlots`, one line each,
  detail in the plugin's skill); nothing a plugin wrote is matched, moved or rewritten. An old `contributes.promptSections` text is read for one
  release as one line of the slot its `after` maps to (cut to the cap, warning `PROMPT_SLOT_TRIMMED`); the next release refuses it.
  `flags.reportCommand` is derived from a told `botling.report.page` line that has its command, nothing else.
- `layouts.ts` – the order. This is the LEGACY layout: today's fragments in today's order (bytes identical to the old patch chain until M2, which re-recorded
  the render matrix on purpose: slot lines instead of free sections; `test/unit/prompt-matrix.test.ts` holds them). The v2 layout (the eight sections in schema order) is another list over the same fragments (M4–M7).
- **The v2 layout (M4–M7)** – `V2_SECTIONS` in `layouts.ts` lists, for each of the eight sections in schema order, the `v2.*` fragments of `fragments/v2.ts`;
  `composeV2` renders `<role>…</role>\n\n<invariants>…` with one fragment per line inside a section and a manifest whose offsets are into the whole text.
  It writes:
  - Claude heads with app workers and inline/card guidance: project heads, bots of their own, sub bots (M4), the main bot (M5 / B13), and Maintainer (M5 / B14)
    (not delegation `"onRequest"`); Maintainer keeps `<show>` (never `<card>`) and loads its build-first, shelf/20-cap, responsive component, and 3-step visual-tool
    procedures on demand from the `botling-maintainer` skill (`../maintainer-skill.ts`, wired only into Maintainer's `agentWiring`).
  - Claude/Codex/Antigravity workers, card worker (B15), component editor, and catch-up summary (B16) (`fragments/v2-workers.ts`, M6).
  - Codex and Antigravity project heads, bots of their own, and sub bots (M7 / B17–B18), each told only the capabilities it actually has (L-023: Claude `<card>`,
    Codex `<show>`/monitors/checkpoint without `<card>` or `app_cancel_task`, Antigravity coordinator or direct MCP without `<card>`/`<show>`/`<component>`/`<plugin>`/monitors).
  All gated behind `DesktopLayer.layout === "v2"` (settings.json `promptLayout: {"v2": ["/project/folder", …]}` or `{"v2": "all"}`, `../prompt-layout.ts`);
  non-Claude main/Maintainer, native subagents, `onRequest`, and non-opted-in bots keep legacy until M8. Sections 1–7 are the same bytes for every bot of a kind and engine
  (nothing names a bot or a path outside `<bot>`; prompt-cache friendly); `<bot>` holds the facts, the user's job and instructions (and Maintainer's library, commands, and
  site-tools folder). Plugin slot lines (`slotTexts`) go at the end of `<reply>`, `<state>` and `<actions>`. A plugin's own orchestration rules (`flags.customRules`) replace
  the delegation words of `<work>`. Budgets: `V2_SECTION_BUDGETS`, `V2_HEAD_BUDGET`, `V2_CODEX_HEAD_BUDGET`, `V2_AGY_HEAD_BUDGET`, `V2_MAIN_*`, `V2_MAINTAINER_*`, and
  `V2_WORKER_*` in `schema.ts`, checked by `test/unit/prompt-arch-v2.test.ts` and `test/unit/prompt-arch-m6.test.ts`. Rare action syntax lives in the `app-actions` skill of
  botling.note, routines detail in `app_routines`, and Codex delegation detail in Codex's tool descriptions (B17). `node desktop/scripts/dump-prompt.mjs <bot> [--role head|worker|card-worker|editor|summarizer] [--engine claude|codex|agy] --layout v2` prints it with section sizes.
- `compose.ts` – `compose(layout, ctx)`: fragments in order, a `when` that is false leaves one out, joined by a line break, plus a manifest
  (`id`, `section`, `start`, `end`). `composeSystem` / `composeWorker` / `composeClaudeWorker` / `composeCodexWorker` / `composeAgyWorker` / `composeCardWorker` / `composeComponentEditor` / `composeSummarizer` pick the layout.
- `words.ts` – the constants and sentence builders the fragments use (re-exported by `../prompts.ts`).
- `notes.ts` – the app's notes (family N, M3): every `(App: …)` text the app writes into a user turn (a wake, a hand-off, a routine, a restart, a
  component list, a card's rule…) is a builder or constant here, with its kind in `NOTE_KINDS`. The shape is `(App: <what>. <what to do>.)` and an
  optional payload after it. A call site imports the builder; it never writes an `(App:` literal (the lint test fails on one anywhere else in `src/core`).

Rules (kept by `test/unit/prompt-arch-lint.test.ts`): no `+=`, `.replace`, insert-after-a-line or "does the text contain this sentence" on prompt
text. A new situation is a flag in `PromptFlags` and a fragment with a `when`; a place for a plugin is a slot. A line that must patch says why with
`prompt-lint-allow: <reason>`. An `(App:` literal outside `notes.ts` in `src/core` is a hard error.
