/** The chat page's words in English, area `panels` (see `../en.ts`). */

import type { Word } from "../en";

export const panels = {
  // common words
  "common.open": "Open",
  "common.close": "Close",
  "common.cancel": "Cancel",
  // artifacts.ts
  "artifact.kind": "Artifact",
  "artifact.openLabel": "Open {title} in the browser",
  // report-button.ts, long-reply.ts
  "report.open": "Open",
  "report.openLabel": "Open report {title}",
  // lightbox.ts
  "lightbox.picture": "Picture",
  "lightbox.openInPreview": "Open in Preview",
  "lightbox.showInFinder": "Show in Finder",
  "lightbox.closeEsc": "Close (Esc)",
  "chart.showTable": "Show table",
  "chart.hideTable": "Hide table",
  "block.card": "Report block",
  "block.writing": "Drawing the report block…",
  "block.badData": "This report block cannot be drawn; showing its data as written.",
  "block.copyJSON": "Copy report block data",
  "chart.card": "Chart",
  "chart.writing": "Drawing the chart…",
  "chart.expand": "Enlarge",
  "chart.copyJSON": "Copy chart data",
  "chart.badJSON": "The chart data could not be read; showing it as written.",
  "chart.badShape": "This chart cannot be drawn; showing its data as written.",
  "panel.notReady": "This panel is not ready yet.",
  "pins.command": "Command",
  "pins.refresh": "Refresh",
  "pins.suggested": "suggested",
  "browser.header": "Browser",
  "browser.headerHint": "Show or hide the browser beside the chat",
  // The header's dynamic tabs (desktop TabMore.tsx): only Chat, Note and Storage are always there
  "tabs.more": "More tabs",
  "tabs.pin": "Pin {name}",
  "tabs.unpin": "Unpin {name}",
  "tabs.pinHint": "A pinned tab always stays in the header; others show only while in use.",
  "board.showFull": "Show the whole board",
  "board.showSummary": "Show the summary",
  "board.summarize": "Make a summary of this board",
  "board.summarizing": "Writing the summary…",
  "board.summarizeFailed": "The summary failed. Press to try again",
  "board.stale": "The board has new replies. Press to summarize it again",
} as const satisfies Record<string, Word>;
