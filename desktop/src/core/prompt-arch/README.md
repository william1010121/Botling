# prompt-arch (prompt architecture, step M1)

Botling's system texts are composed here, in one go, from typed fragments. Design: `.bot/artifacts/prompt-architecture/design.md`.

- `types.ts` – `Fragment` (`id`, `section`, `when`, `text`), `PromptContext` (the bot's input, the desktop layer, and the typed `flags`).
- `context.ts` – `makeContext` derives the flags from settings and the bot's identity. A fragment never looks at another fragment's text.
- `fragments/*.ts` – the words, by schema section (`role`, `invariants`, `reply`, `work`, `state`, `actions`, `engine`, `bot`); `slots.ts` is where
  the plugins' prompt sections go (after `<show>`, after the results rule, at the end).
- `layouts.ts` – the order. This is the LEGACY layout: today's fragments in today's order (bytes identical to the old patch chain; the render matrix
  `test/unit/prompt-matrix.test.ts` holds them). The v2 layout (the eight sections in schema order) is another list over the same fragments (M4).
- `compose.ts` – `compose(layout, ctx)`: fragments in order, a `when` that is false leaves one out, joined by a line break, plus a manifest
  (`id`, `section`, `start`, `end`). `composeSystem` / `composeWorker` pick the layout.
- `words.ts` – the constants and sentence builders the fragments use (re-exported by `../prompts.ts`).
- `notes.ts` – the app's notes (family N, M3): every `(App: …)` text the app writes into a user turn (a wake, a hand-off, a routine, a restart, a
  component list, a card's rule…) is a builder or constant here, with its kind in `NOTE_KINDS`. The shape is `(App: <what>. <what to do>.)` and an
  optional payload after it. A call site imports the builder; it never writes an `(App:` literal (the lint test fails on one anywhere else in `src/core`).

Rules (kept by `test/unit/prompt-arch-lint.test.ts`): no `+=`, `.replace`, insert-after-a-line or "does the text contain this sentence" on prompt
text. A new situation is a flag in `PromptFlags` and a fragment with a `when`; a place for a plugin is a slot. A line that must patch says why with
`prompt-lint-allow: <reason>`. An `(App:` literal outside `notes.ts` in `src/core` is a hard error.
