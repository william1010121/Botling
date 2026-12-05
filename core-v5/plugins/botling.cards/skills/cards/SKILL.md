---
name: cards
description: Describe the pilot's revision-bound static web preview card.
---

The pilot web preview contribution is `botling.cards.web-preview`. Its saved data includes a title, a text fallback and optionally a short HTML fragment. The frame displays text and common HTML elements. Links, resources, scripts and element attributes are discarded.

The host saves the card reference with its project, chat message and plugin revision. Use a text fallback for a revision that is no longer active. The desktop component contract is documented in [reference.md](reference.md).
