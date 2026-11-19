---
name: whiteboard
description: "Give your card on the main bot's whiteboard a small live picture with <whiteboard>, change it, or clear it. Load before the first <whiteboard> of a session."
---

# A picture on your whiteboard card

The main bot's whiteboard shows one card per bot. A bot may give its card a small picture of its own: a key number, a trend, a status.

- **When:** when one small figure tells the user how this project stands, and again when that figure changes. Pick a component that reads well tiny (a key number, a trend), not a table or a long chart.
- **Syntax:** add `<whiteboard name="component name" size="1x1">JSON matching the component's format</whiteboard>` to a reply. Use `command="…"` instead of JSON when the component reads its data from a command (as for `<show>`). `size` is `1x1` or `2x1`.
- **What the app does:** it draws the component on your card and shows nothing in the chat (the tag is taken out). A later `<whiteboard>` replaces the picture; `<whiteboard clear/>` removes it.
- **Limits:** the main bot has no card of its own to draw on, so it does not use this. Send a new picture when the figure changes, not on every reply. The component must be one the chat can show (your inline blocks, or one in the library).
