# prompt-arch (prompt architecture, steps M1 to M4)

Botling's system texts are composed here, in one go, from typed fragments. Design: `.bot/artifacts/prompt-architecture/design.md`.

- `types.ts` – `Fragment` (`id`, `section`, `when`, `text`), `PromptContext` (the bot's input, the desktop layer, and the typed `flags`).
- `context.ts` – `makeContext` derives the flags from settings and the bot's identity. A fragment never looks at another fragment's text.
- `fragments/*.ts` – the words, by schema section (`role`, `invariants`, `reply`, `work`, `state`, `actions`, `engine`, `bot`); `slots.ts` is where
  the plugins' slot lines go (`actions.tags` after `<show>`, `reply.output` after the results rule, `state.extra` after the Note rule; a text without
  such a place gets them at its end).
- `schema.ts` – the slots a plugin may fill (`reply.output`, `actions.tags`, `state.extra`; `work.rules` is the orchestration plugin's typed rules) and
  their caps (400 / 240 / 240 characters a line, 800 / 1,200 / 600 in all). Pure values: the plugin manifest check imports it too.
- `slot-lines.ts` – which entries a text is told (roles, engines, `requires`; L-023: a line about components never reaches Antigravity) in the order
  plugin, then id, within the slot's total, rendered as list items. Plugins contribute **only** through here (`contributes.promptSlots`, one line each,
  detail in the plugin's skill); nothing a plugin wrote is matched, moved or rewritten. An old `contributes.promptSections` text is read for one
  release as one line of the slot its `after` maps to (cut to the cap, warning `PROMPT_SLOT_TRIMMED`); the next release refuses it.
  `flags.reportCommand` is derived from a told `botling.report.page` line that has its command, nothing else.
- `layouts.ts` – the order. This is the LEGACY layout: today's fragments in today's order (bytes identical to the old patch chain until M2, which re-recorded
  the render matrix on purpose: slot lines instead of free sections; `test/unit/prompt-matrix.test.ts` holds them). The v2 layout (the eight sections in schema order) is another list over the same fragments (M4).
- **The v2 layout (M4)** – `V2_SECTIONS` in `layouts.ts` lists, for each of the eight sections in schema order, the `v2.*` fragments of `fragments/v2.ts`;
  `composeV2` renders `<role>…</role>\n\n<invariants>…` with one fragment per line inside a section and a manifest whose offsets are into the whole text.
  It is the text of a Claude project head, a bot of its own and a sub bot (`flags.v2`: the desktop layer asked for it — `DesktopLayer.layout`, from
  settings.json `promptLayout: {"v2": ["/project/folder", …]}` or `{"v2": "all"}`, `../prompt-layout.ts` — and the bot is a Claude head with app workers and the card
  guidance, not the main bot, not Maintainer, not a bot made with delegation "onRequest"); every other bot keeps the legacy text until M5–M7. Sections 1–7 are the same
  bytes for every bot of a kind (nothing names a bot or a path outside `<bot>`; prompt-cache friendly); `<bot>` is the facts, the user's job and instructions. Plugin
  slot lines (`slotTexts`) go at the end of `<reply>`, `<state>` and `<actions>`. A plugin's own orchestration rules (`flags.customRules`) replace the delegation words of
  `<work>` with the rules' typed `claudeLine`. Budgets: `V2_SECTION_BUDGETS` in `schema.ts`, checked by `test/unit/prompt-arch-v2.test.ts` (slot lines, the user's words and
  the two-heads protocol are on top). The syntax of the rare actions is in the `app-actions` skill of botling.note, the routines detail in the `app_routines` tool description.
  `node desktop/scripts/dump-prompt.mjs <bot> --layout v2` prints it with the size of each section.
- **Special skills (M8b)** – skills one bot is given by name besides the common set (`<data>/common-skills`: by default `ego-browser` and `clean-flowchart`, `scripts/seed-common-skills.sh`).
  settings.json `"botSkills": {"<project folder or bot id>": ["colab-ops"]}` (`../special-skills.ts`: where a skill is looked for, who a key names, the Claude plugin folder `botling-special`,
  the plugin stamp; a changed `botSkills` is read when that bot's head next starts, it is not watched). The v2 text tells them in `v2.bot-skills`, the very last lines (inside `<bot>`, after the user's words): everything before it is byte for byte the text without
  them (prompt cache). Claude and v2 only; a bot written in the legacy layout still has the skills in its engine list, with no line about them. Tests: `test/unit/special-skills.test.ts`.
- `compose.ts` – `compose(layout, ctx)`: fragments in order, a `when` that is false leaves one out, joined by a line break, plus a manifest
  (`id`, `section`, `start`, `end`). `composeSystem` / `composeWorker` pick the layout.
- `words.ts` – the constants and sentence builders the fragments use (re-exported by `../prompts.ts`).
- `notes.ts` – the app's notes (family N, M3): every `(App: …)` text the app writes into a user turn (a wake, a hand-off, a routine, a restart, a
  component list, a card's rule…) is a builder or constant here, with its kind in `NOTE_KINDS`. The shape is `(App: <what>. <what to do>.)` and an
  optional payload after it. A call site imports the builder; it never writes an `(App:` literal (the lint test fails on one anywhere else in `src/core`).

Rules (kept by `test/unit/prompt-arch-lint.test.ts`): no `+=`, `.replace`, insert-after-a-line or "does the text contain this sentence" on prompt
text. A new situation is a flag in `PromptFlags` and a fragment with a `when`; a place for a plugin is a slot. A line that must patch says why with
`prompt-lint-allow: <reason>`. An `(App:` literal outside `notes.ts` in `src/core` is a hard error.
