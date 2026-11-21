# UI design rules

Read this before you design or change any Botling UI: design mocks, renderer/Web CSS, and chat components.
These are hard rules; the owner adds or removes them. Each has the rule, why (date and the owner's words), and how to apply it.

## UI-01 · Use an icon wherever an icon can carry the meaning
Rule: No text labels or abbreviations for things that have an icon. Engines show their logo, never "Cl / Cx / Ag". Use text only where an icon would be ambiguous, and give the icon a tooltip with its name.
Why: 2026-11-21: 「CI /CX / AG看起來超怪。我覺得可以用 icon 就用icon 不要用文字」.
How to apply: For every label in a design or change, ask whether an icon says the same thing; if so, use the icon plus a tooltip.

## UI-02 · Designs copy the real app's current look
Rule: Never invent a new visual style. Copy the tokens in `Web/src/tokens.css`, the chat CSS, the renderer styles and the avatars; change only the part being redesigned.
Why: 2026-10-24 and 2026-10-28, repeated: 「以後都要照我的 app 的格式做，不要自己重新搞一個」.
How to apply: Start a mock from the real app's markup and tokens, not a blank page; leave everything outside the redesigned part as it is.

## UI-03 · Controls are compact
Rule: A setting shows its current value and ▾, and opens its options on click. Do not lay out every option as a row of chips or segments by default.
Why: 2026-11-21: 「太多都是直接把所有選項列出來…強行的展開特別多」.
How to apply: Use a dropdown or popover for any choice with more than one option; show only the current value in the resting state.

## UI-04 · Nothing is removed to save space
Rule: Rarely used items move to a menu, a hover, or an icon; they are not deleted.
Why: 2026-11-21: 「我不想要丟掉任何功能」.
How to apply: When a layout is too crowded, relocate items (overflow menu, hover action, icon) and check that every old function is still reachable.
