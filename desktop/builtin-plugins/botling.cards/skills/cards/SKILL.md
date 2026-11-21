---
name: cards
description: "Show custom chat cards, interactive components, or live Board dashboards using app_component_usage, <show>, <component>, and <suggest-component>. Load only when the user explicitly asks for a card, interactive component, or live Board dashboard."
---

# Custom chat cards, interactive components & Board dashboards

Use `<show>`, `<component>`, or `<suggest-component>` ONLY when the user explicitly asks for a custom chat card, an interactive component, or a live Board dashboard — never on your own for ordinary text replies. For a multi-section report page, load the report skill (`botling.report`) instead (also only when asked or agreed).

1. **List available components first.** Call `app_component_usage` with `{"name": "*"}` (or omit `name` on Claude) to get a 1-line summary of your own components (`own`) and shared library components (`shared`), each marked `(command)` or `(JSON)`. Do not guess component names from memory.
2. **Inspect full usage before showing.** Before filling JSON or passing options, call `app_component_usage` with `{"name": "<component>"}` to read its complete `about.md` (data format, optional fields, `Command:`, `Refresh:`, `Sizes:`, `Icon:`, and examples).
3. **Show a component in your reply with `<show>`:**
   - **Data (JSON) component:** `<show name="component-name">{...valid JSON...}</show>`
   - **Command component (`Command:` in `about.md`):** `<show name="component-name"></show>` (empty body — the app runs the component's `Command:` once approved; `Board command:` alone is NOT run in chat).
   - **Ad-hoc command override:** `<show name="component-name" command="shell command"></show>` (runs in your project folder after user approval and adds a refresh button).
   - **Update in place:** add `id="stable-id"` so a later `<show name="..." id="stable-id">...</show>` replaces that card instead of posting a duplicate.
   - **Live auto-refresh:** add `refresh="2s"` (1s–3600s, e.g. `5s`, `1m`, paired with a command) to re-run while the card is visible on screen or on the Board.
   - **Stateful cards:** components using `ccb.save` / `ccb.load` persist user changes across reloads and send updates with the user's next message.
4. **Request or suggest components when none fits:**
   - **Add a shared component to your list, or ask Maintainer to create/change one:** `<component name="component-name">what you need added, built, or changed</component>`
   - **Propose a reusable component for a repeatable answer:** `<suggest-component name="component-name">what it would show, and the command for its data</suggest-component>` (offers the user a chip).
5. **Read `reference.md` in this folder** for the full attribute/tag rules, `about.md` conventions (`Command:`, `Board command:`, `Refresh:`, `Sizes:`, `Icon:`, `Built-in:`, `Pin only:`), and quick references for the shipped built-in components (`inline-chart`, `inline-report-block`, `網頁預覽卡片`).

The one line in `<actions>` pointing to this skill comes from `botling.cards` (`contributes.promptSlots`, slot `actions.tags`, `requires: ["components"]`), so it loads only on engines that render components (Claude and Codex; never Antigravity).
