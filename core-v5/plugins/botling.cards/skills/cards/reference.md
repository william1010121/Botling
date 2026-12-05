# Cards & Components Reference

Detailed companion to `SKILL.md` for `app_component_usage`, reply tags, `about.md` conventions, and the built-in components shipped by `botling.cards`.

---

## 1. `app_component_usage` tool

Coordinator-only tool (workers cannot call it).

### List mode (discover components)
Call with `{"name": "*"}` (works on every engine) or `{}` / `{"name": ""}` (optional `name` on Claude):
- Returns `{ own: string[], shared: string[], note?: string }`.
- Each item is a single line: `- <name> (command|JSON): <first line of about.md>`.
- `own`: built-in components (ordered by `Built-in order:`, then name) followed by components on this bot's own list.
- `shared`: other library components not yet on this bot's list.
- Excludes `choices` (core interaction protocol) and `Pin only: yes` components.

### Detail mode (inspect one component)
Call with `{"name": "<component>"}` (exact or case-insensitive match):
- Returns `{ name, yours, command, usage, note? }`.
- `usage` contains the component's complete `about.md`.
- If `yours` is `false`, `note` reminds you to ask Maintainer with `<component name="...">add it to my list</component>` before showing it.

---

## 2. Reply tags

### `<show>` — Render a card in chat (and pin/Board)

| Form | When to use |
|---|---|
| `<show name="foo">{"key":"val"}</show>` | Data-driven `(JSON)` component. Body must be valid JSON matching `about.md`. |
| `<show name="foo"></show>` | Command-driven `(command)` component whose `about.md` defines `Command:`. Do not pass empty `<show>` for a component that only has `Board command:`. |
| `<show name="foo" command="cmd"></show>` | Run a custom shell command in the bot's project folder (once the user approves) and feed its output to `foo`. Adds a manual refresh button. |
| `<show name="foo" id="my-card">…</show>` | Stable card ID: a later `<show>` with the same `id` updates that card in place. |
| `<show name="foo" refresh="5s"></show>` | Auto-refresh interval while visible (paired with a command). Accepts `1s`–`3600s` (e.g. `2s`, `1.5s`, `30s`, `1m`, `every 10s`; sub-second values clamp to `1s`, over `1h` is ignored). |

Notes:
- Multiple cards in one reply = multiple `<show>` tags; each renders where it is written.
- Interactive cards can persist state via `ccb.save(data)` / `ccb.load()`; user edits come back with the next message.

### `<component>` — Ask Maintainer for a component

```xml
<component name="component-name">add it to my list</component>
<component name="deploy-board">show latest deploy status per environment from scripts/deploy-status.sh</component>
```

- Routes a request to Maintainer to grant a shared library component, build a new component, or modify an existing one.
- A bot's own list has a limit of 20 non-built-in components (`Built-in: yes` components do not count toward the limit).

### `<suggest-component>` — Offer a reusable component chip

```xml
<suggest-component name="ci-status">Show latest CI runs by branch using `gh run list --json ...`</suggest-component>
```

- Shows a chip in the chat so the user can choose to turn a repeatable answer into a permanent component.

---

## 3. `about.md` metadata conventions

Component authors (and Maintainer) declare card and Board behavior via header lines in `about.md`:

| Line | Meaning |
|---|---|
| `Command: <cmd>` | Read-only shell command run verbatim in zsh (no `[optional]` or `<placeholder>`). Runs automatically in chat, Board, and pins once approved; `<show name="…"></show>` needs no JSON. |
| `Board command: <cmd>` | Suggested command for bots filling a JSON component. NOT executed automatically by chat. |
| `Refresh: every 5s` | Default auto-refresh cadence for a `Command:` component (`1s`–`3600s`). |
| `Sizes: 2x1, 2x2` | Supported Board tile sizes (`1x1`–`4x4`, or `S`/`M`/`L`/`small`/`wide`/`tall`/`large`/`xlarge`). Defaults to `2x2`. |
| `Icon: chart.bar.xaxis` | SF Symbol name (up to 64 chars) or single emoji displayed on the pin chip above the input box. |
| `Built-in: yes` | Available to every bot automatically without counting toward the 20-component limit. Optional `Built-in order: N` controls list ordering. |
| `Pin only: yes` | (Requires `Command:`) Shown only in the pin strip picker; hidden from bots, `/name` mentions, and `app_component_usage`. |

Board & surface behavior:
- Cards adapt across `chat`, `board`, and `pinned` surfaces (`ccb.surface`), render frameless, and resize cleanly across declared `Sizes:`.
- Pin chips can report compact status via `ccb.setStatus({ text, tone })` (`good` | `warning` | `bad` | `neutral`).

---

## 4. Shipped built-in components (quick reference)

Always call `app_component_usage({"name": "<component>"})` when you need full field details or edge-case rules.

### `網頁預覽卡片` (`Built-in: yes`, `Built-in order: 3`)
Compact inline preview of a single-page local HTML file with a title and an Open button for full-size viewing (no `ccb.answer`).
- **Data:** `{"path": "/abs/path/to/file.html", "title": "Optional title"}` (`path` accepts absolute path, `file://` URL, or `~/`).
- **When to use `<show>`:** Links to `.html` files inside `.bot/artifacts/` auto-render as this card without `<show>`. Use `<show name="網頁預覽卡片">` only when you want a custom card title or need to preview an HTML file outside `.bot/artifacts/`.
