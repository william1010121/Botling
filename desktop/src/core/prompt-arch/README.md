# prompt-arch (prompt architecture, steps M1 and M2)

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
- `compose.ts` – `compose(layout, ctx)`: fragments in order, a `when` that is false leaves one out, joined by a line break, plus a manifest
  (`id`, `section`, `start`, `end`). `composeSystem` / `composeWorker` pick the layout.
- `words.ts` – the constants and sentence builders the fragments use (re-exported by `../prompts.ts`).
- `notes.ts` – the app's notes (family N, M3): every `(App: …)` text the app writes into a user turn (a wake, a hand-off, a routine, a restart, a
  component list, a card's rule…) is a builder or constant here, with its kind in `NOTE_KINDS`. The shape is `(App: <what>. <what to do>.)` and an
  optional payload after it. A call site imports the builder; it never writes an `(App:` literal (the lint test fails on one anywhere else in `src/core`).

Rules (kept by `test/unit/prompt-arch-lint.test.ts`): no `+=`, `.replace`, insert-after-a-line or "does the text contain this sentence" on prompt
text. A new situation is a flag in `PromptFlags` and a fragment with a `when`; a place for a plugin is a slot. A line that must patch says why with
`prompt-lint-allow: <reason>`. An `(App:` literal outside `notes.ts` in `src/core` is a hard error.
