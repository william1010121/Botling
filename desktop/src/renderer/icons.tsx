// Small line icons standing in for the SF Symbols 1.x draws (sidebar.right, sparkles, plus,
// arrow.turn.down.right, clock.badge.checkmark, arrow.uturn.backward, exclamationmark.bubble,
// arrow.up.right, safari, checkmark.circle, slider.horizontal.3). Drawn in the current colour.
import { chromeIconPaths } from "../contract/chrome-icon-paths";

const paths: Record<string, string> = {
  ...chromeIconPaths,
  bubble: "M3 3h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2v-2H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z",
  grid: "M2.5 2.5h4v4h-4zM9.5 2.5h4v4h-4zM2.5 9.5h4v4h-4zM9.5 9.5h4v4h-4z",
  sidebarRight: "M2.5 3.5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1zM10 3.5v9M11.6 6h1.4M11.6 8h1.4",
  sparkles: "M8 2.2l1.2 3.3 3.3 1.2-3.3 1.2L8 11.2 6.8 7.9 3.5 6.7l3.3-1.2zM12.6 10.4l.5 1.4 1.4.5-1.4.5-.5 1.4-.5-1.4-1.4-.5 1.4-.5z",
  plus: "M8 3v10M3 8h10",
  camera: "M2.5 5.5a1 1 0 0 1 1-1h2l1-1.5h3l1 1.5h2a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1zM8 6.5a2 2 0 1 0 0 4a2 2 0 1 0 0-4z",
  download: "M8 2.8v7.2M5 7.4l3 3 3-3M3 13h10",
  downloadAll: "M5 2.8v7.2M3 8l2 2 2-2M11 2.8v7.2M9 8l2 2 2-2M2.5 13h11",
  clock: "M7 13.2A5.2 5.2 0 1 1 12.2 8M7 5v3l2 1.2",
  uturn: "M6 4L3 7l3 3M3 7h6.5a3.5 3.5 0 0 1 0 7H8",
  bubbleAlert: "M3 3.5h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5V11.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1zM8 5.5v2.7M8 9.8v.2",
  arrowUpRight: "M5 11l6-6M6 5h5v5",
  safari: "M8 2.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11zM10.4 5.6L9 9 5.6 10.4 7 7z",
  sliders: "M3 5h4M10 5h3M3 11h2M8 11h5M7 3.5v3M5 9.5v3",
  // Compact chrome (the sidebar's bottom row, the title bar's icons, the bot card).
  grip: "M6 4h.01M10 4h.01M6 8h.01M10 8h.01M6 12h.01M10 12h.01",
  home: "M2.5 7.5L8 2.8l5.5 4.7M4.5 6v7h7V6",
  cog: "M6.9 1.8h2.2l.35 1.55 1.1.45 1.35-.85 1.55 1.55-.85 1.35.45 1.1 1.55.35v2.2l-1.55.35-.45 1.1.85 1.35-1.55 1.55-1.35-.85-1.1.45-.35 1.55H6.9l-.35-1.55-1.1-.45-1.35.85-1.55-1.55.85-1.35-.45-1.1L1.4 9.1V6.9l1.55-.35.45-1.1-.85-1.35 1.55-1.55 1.35.85 1.1-.45zM8 5.9a2.1 2.1 0 1 1 0 4.2 2.1 2.1 0 0 1 0-4.2z",
  sun: "M8 5.2a2.8 2.8 0 1 1 0 5.6 2.8 2.8 0 0 1 0-5.6zM8 1.6v1.4M8 13v1.4M1.6 8H3M13 8h1.4M3.5 3.5l1 1M11.5 11.5l1 1M3.5 12.5l1-1M11.5 4.5l1-1",
  terminal: "M2.5 3.5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1zM4.8 6.2L6.8 8l-2 1.8M8.2 10h2.6",
  globe: "M8 2.2a5.8 5.8 0 1 1 0 11.6 5.8 5.8 0 0 1 0-11.6zM2.4 8h11.2M8 2.2c1.7 1.6 2.5 3.5 2.5 5.8S9.7 12.2 8 13.8M8 2.2C6.3 3.8 5.5 5.7 5.5 8s.8 4.2 2.5 5.8",
  check: "M4 8.4l2.6 2.6L12 5.4",
  xmark: "M4.5 4.5l7 7M11.5 4.5l-7 7",
  sidebarLeft: "M2.5 3.5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1zM6 3.5v9M3 6h1.4M3 8h1.4",
  pin: "M6 2.5h4l-.6 4 2.1 2.2H4.5l2.1-2.2zM8 8.7v4.8",
  pinSlash: "M6 2.5h4l-.6 4 2.1 2.2H4.5l2.1-2.2zM8 8.7v4.8M3 3l10 10",
  search: "M7 3a4 4 0 1 1 0 8 4 4 0 0 1 0-8zM10 10l3 3",
  people: "M8 3.2a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM4.2 13c0-2.2 1.7-3.8 3.8-3.8s3.8 1.6 3.8 3.8M3.6 5a1.5 1.5 0 1 1 0 3M1.2 12.2c0-1.6 1-2.7 2.3-2.9M12.4 5a1.5 1.5 0 1 0 0 3M14.8 12.2c0-1.6-1-2.7-2.3-2.9",
  gear: "M8 5.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5zM8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1",
  // The Storage tab: its header tab, a row's ⋯ and a file glyph.
  tray: "M2.5 9.5l1.6-5.2a1 1 0 0 1 1-.8h5.8a1 1 0 0 1 1 .8l1.6 5.2v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1zM2.5 9.5h3.2l.8 1.5h3l.8-1.5h3.2",
  more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
  doc: "M4.5 2h4.5l2.5 2.5V14h-7zM9 2v2.5h2.5",
  chats: "M2.5 2.5h8v6h-4l-2 2v-2h-2zM12 6h1.5v6h-1.5v2l-2-2H7",
  expand: "M9.5 3H13v3.5M13 3L9 7M6.5 13H3V9.5M3 13l4-4",
  folder: "M2.5 5a1 1 0 0 1 1-1h2.8l1.4 1.5h4.8a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z",
  // Copy: the chat page's own glyph (Web/src/markdown-cards.ts, two overlapping sheets) in this 16-unit box.
  copy: "M7.3 6h5.9a1.3 1.3 0 0 1 1.3 1.3v5.9a1.3 1.3 0 0 1-1.3 1.3H7.3A1.3 1.3 0 0 1 6 13.2V7.3A1.3 1.3 0 0 1 7.3 6z"
    + "M3.5 10h-.7a1.3 1.3 0 0 1-1.3-1.3V2.8a1.3 1.3 0 0 1 1.3-1.3h5.9A1.3 1.3 0 0 1 10 2.8v.7",
  flask: "M6.5 2.5h3M7 2.5v4L3.4 12.4a1 1 0 0 0 .9 1.6h7.4a1 1 0 0 0 .9-1.6L9 6.5v-4M4.8 10h6.4",
  bell: "M4 11V7.5a4 4 0 0 1 8 0V11l1 1.3H3zM6.7 14a1.4 1.4 0 0 0 2.6 0",
  duel: "M5.5 2.5l3 3-3 3-3-3zM10.5 7.5l3 3-3 3-3-3z",
  play: "M5.5 3.5l7 4.5-7 4.5z",
  pause: "M5.5 3.5v9M10.5 3.5v9",
  stop: "M4.5 4.5h7v7h-7z",
  chip: "M5 5h6v6H5zM6.5 2.5v2.5M9.5 2.5v2.5M6.5 11v2.5M9.5 11v2.5M2.5 6.5H5M2.5 9.5H5M11 6.5h2.5M11 9.5h2.5",
  // The Resource dispatch tab: a quota's outlook (lasts, runs out, idle) and the timeline's zoom buttons.
  circleCheck: "M8 2.2a5.8 5.8 0 1 1 0 11.6A5.8 5.8 0 0 1 8 2.2zM5.4 8.2l1.8 1.8 3.4-3.6",
  circleAlert: "M8 2.2a5.8 5.8 0 1 1 0 11.6A5.8 5.8 0 0 1 8 2.2zM8 5v3.6M8 10.8v.2",
  circleMinus: "M8 2.2a5.8 5.8 0 1 1 0 11.6A5.8 5.8 0 0 1 8 2.2zM5.5 8h5",
  zoomIn: "M7 3a4 4 0 1 1 0 8 4 4 0 0 1 0-8zM10 10l3 3M5.2 7h3.6M7 5.2v3.6",
  zoomOut: "M7 3a4 4 0 1 1 0 8 4 4 0 0 1 0-8zM10 10l3 3M5.2 7h3.6",
  // Delete (the /discuss leave dialog).
  trash: "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M7 7v3.5M9 7v3.5",
};

export type IconName = keyof typeof paths;

/** Whether `name` is one of the icons drawn here (a plugin names its tab's icon in its manifest). */
export const isIconName = (name: string): name is IconName => Object.hasOwn(paths, name);

export function Icon({ name, size = 14, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}

/** A subagent's end mark (`SubagentRows.mark`): nothing while it works, ✓ done, ! failed, ■ stopped. */
export function SubagentMark({ status }: { status: "running" | "completed" | "failed" | "stopped" }) {
  if (status === "running") return null;
  if (status === "completed") return <span className="subagent-mark done" aria-hidden="true"><Icon name="check" size={10} /></span>;
  if (status === "failed") return <span className="subagent-mark failed" aria-hidden="true">!</span>;
  return <span className="subagent-mark stopped" aria-hidden="true">■</span>;
}
