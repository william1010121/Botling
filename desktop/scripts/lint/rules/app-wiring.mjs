// Page wiring that tests dropped when they stopped reading source text (T2b "Dropped wiring checks"): Markdown links open
// through main's helpers and show the preview main hands back, the note dock draws in App.tsx, the plugin frame hears
// hostStatus, ChatFrame gives ReportViewer its bubble, the workers badge header order, the chat-style quick row.
// Each check slices comment-stripped source between two anchors (as the tests did) and looks for calls in the slice.
// Keyed `<check>`; a missing anchor counts as a violation. Text matching, not an AST: see renderer-wiring.mjs.
import { fileAt, groupOf, isTestFile, lineOf, makeResult, stripComments } from "../lib.mjs";

const R = "desktop/src/renderer/";
// Checks reported but not failing while another card moves the code they read: { key: "<card>" }. Empty (F3 is merged and the
// md-link check finds main's helpers in main/commands/ too).
const PENDING = {};
// Code that may move between App.tsx and renderer/app/* (F2), or main.ts and main/commands/* (F3), is looked for in the group.
const isAppPage = (p) => (p === `${R}App.tsx` || p.startsWith(`${R}app/`)) && !isTestFile(p) && /\.tsx?$/.test(p);
const isMainSide = (p) => (p === "desktop/src/main/main.ts" || p.startsWith("desktop/src/main/commands/")) && !isTestFile(p);

export default {
  id: "app-wiring",
  description: "md link preview, note dock, plugin host status, report viewer bubble, workers header, chat-style row wiring",
  granular: true,
  run(files) {
    const r = makeResult();
    const route = r.router(PENDING);
    const cache = new Map();
    const source = (key, path) => {
      const f = fileAt(files, path);
      if (!f) {
        route(key, path, 1, `${path} is gone; update this rule to the new place of the code it guards`);
        return null;
      }
      if (!cache.has(path)) cache.set(path, { f, text: stripComments(f.text) });
      return cache.get(path);
    };
    /** The text between two anchors (`to` null: `span` characters from `from`); reports a missing anchor. */
    const slice = (key, src, from, to, span = 600) => {
      const a = src.text.indexOf(from);
      if (a === -1) {
        route(key, src.f.path, 1, `anchor \`${from}\` not found; update this rule or restore the code`);
        return null;
      }
      const b = to === null ? a + span : src.text.indexOf(to, a + 1);
      if (b === -1) {
        route(key, src.f.path, lineOf(src.f.text, a), `anchor \`${to}\` after \`${from}\` not found; update this rule`);
        return null;
      }
      return { text: src.text.slice(a, b), line: lineOf(src.f.text, a), path: src.f.path };
    };
    const has = (key, sl, pieces) => {
      if (!sl) return;
      for (const p of pieces) {
        const found = typeof p === "string" ? sl.text.includes(p) : p.test(sl.text);
        if (!found) route(key, sl.path, sl.line, `expected ${String(p)} in this block`);
      }
    };
    const contains = (key, src, pieces) => {
      if (!src) return;
      for (const p of pieces) {
        const found = typeof p === "string" ? src.text.includes(p) : p.test(src.text);
        if (!found) route(key, src.f.path, 1, `expected ${String(p)}`);
      }
    };
    const inOrder = (key, src, marks) => {
      if (!src) return;
      const at = marks.map((m) => src.text.indexOf(m));
      const missing = marks.filter((_, i) => at[i] === -1);
      if (missing.length) {
        route(key, src.f.path, 1, `anchor(s) not found: ${missing.join(" | ")}`);
      } else if (at.some((n, i) => i > 0 && n < at[i - 1])) {
        route(key, src.f.path, 1, `must appear in this order: ${marks.join("  <  ")}`);
      }
    };

    const toSrc = (g) => ({ f: { path: g.path, text: g.raw }, text: g.text });
    const appG = groupOf(files, isAppPage).map(toSrc);
    const mainG = groupOf(files, isMainSide).map(toSrc);
    /** `slice` in the first member of the group that has the `from` anchor; a missing anchor is reported once. */
    const sliceIn = (key, group, from, to, span) => {
      const src = group.find((g) => g.text.includes(from));
      if (!src) {
        route(key, group[0]?.f.path ?? "desktop/src", 1, `anchor \`${from}\` not found in ${group.map((g) => g.f.path).join(", ") || "any file"}; update this rule or restore the code`);
        return null;
      }
      return slice(key, src, from, to, span);
    };
    /** Each piece must appear in some member of the group. */
    const containsIn = (key, group, pieces) => {
      for (const p of pieces) {
        if (!group.some((g) => (typeof p === "string" ? g.text.includes(p) : p.test(g.text)))) route(key, group[0]?.f.path ?? "desktop/src", 1, `expected ${String(p)} in ${group.map((g) => g.f.path).join(", ") || "any file"}`);
      }
    };
    /** Some single member of the group holds all the marks, in order. */
    const inOrderIn = (key, group, marks) => {
      const ok = group.some((g) => {
        const at = marks.map((m) => g.text.indexOf(m));
        return at.every((n) => n !== -1) && at.every((n, i) => i === 0 || n > at[i - 1]);
      });
      if (!ok) route(key, group[0]?.f.path ?? "desktop/src", 1, `one file of ${group.map((g) => g.f.path).join(", ") || "the group"} must hold, in this order: ${marks.join("  <  ")}`);
    };

    // Markdown links: main opens chat links by linkOpenWay and draws the preview through one shared helper.
    has("md-link-preview", sliceIn("md-link-preview", mainG, "async function openOrdinaryLink", "async function openPluginLink"), ["linkOpenWay(", "markdownPreview("]);
    has("md-link-preview", sliceIn("md-link-preview", mainG, "async function openPluginLink", "async function openLink("), ["markdownPreview("]);
    has("md-link-preview", sliceIn("md-link-preview", mainG, "async function openResult", "async function openOrdinaryLink"), ["markdownLinkPath(", "markdownPreview("]);
    has("md-link-preview", sliceIn("md-link-preview", appG, "const openResult = useCallback", null), [/previewURL/, /openReport\(/]);
    const hooks = source("md-link-preview", `${R}app-hooks.ts`);
    if (hooks) has("md-link-preview", slice("md-link-preview", hooks, 'command.id === "botling.openLink"', 'command.id === "botling.openTab"'), [/previewURL/, /openReport\(/]);

    // The note dock: the app page wraps the tab and the chat page in ChatBody; the browser pane and the report preview share FloatingChat.
    containsIn("note-dock", appG, [
      "<ChatBody docked={noteDocked}>",
      "const noteDocked = noteOpen && floatMemory.note.docked;",
      '<FloatingChat place={child ? "tab" : "note"} bot={child ?? bot}',
      "const noteKey = web || browserFull ? null : dockKey(bot?.id, tab, !!watching);",
      /event\.key !== "Escape"[^\n]*\n\s*event\.preventDefault\(\);\n\s*setNoteDockAt\(null\)/,
    ]);
    inOrderIn("note-dock", appG, ["<ChatBody docked={noteDocked}>", "<MainTabFrame key=", "<ChatFrame client=", "</ChatBody>"]);
    contains("note-dock", source("note-dock", `${R}BrowserPane.tsx`), ['<FloatingChat place="browser" bot={bot} look={look} open={miniChat}']);
    contains("note-dock", source("note-dock", `${R}ReportViewer.tsx`), ['<FloatingChat place="preview" bot={bubble.bot}']);
    contains("note-dock", source("note-dock", `${R}FloatingChat.tsx`), ["<BotBubble bot={bot}"]);

    // The plugin page tells its frame when the plugin's state changes, from every plugin list it gets: Plugins.tsx wires one
    // hostStatusRelay per frame to `plugins.updated`, and the relay (plugin-sandbox-frame.tsx) sends the plugin's own state once per change.
    const plugins = source("plugin-host-status", `${R}Plugins.tsx`);
    contains("plugin-host-status", plugins, [/const (\w+) = hostStatusRelay\(plugin,[\s\S]*?event\.type === "plugins\.updated"\) return \1\(event\.plugins\.plugins\)/]);
    const relay = source("plugin-host-status", `${R}plugin-sandbox-frame.tsx`);
    if (relay) has("plugin-host-status", slice("plugin-host-status", relay, "export function hostStatusRelay", null, 700), ["?.hostState ??", 'frameEvent("hostStatus", state)', "if (state === last) return;", "last = state;"]);

    // ChatFrame gives the report viewer the chat's bubble.
    contains("report-viewer-bubble", source("report-viewer-bubble", `${R}chat-frame/ChatFrame.tsx`), [/<ReportViewer url=\{report\.url\}[^\n]*\n\s*bubble=\{bubble \?/]);

    // The mirrored workers header: badge and menu inside .board-switch-bar, before the chat page (which holds the placeholder).
    inOrderIn("workers-header", appG, ['<div className="board-switch-bar">', '<span className="workers-badge-slot">', "<WorkersMenu bot={bot}"]);
    containsIn("workers-header", appG, ["<ChatFrame "]);
    contains("workers-header", source("workers-header", `${R}chat-frame/ChatFrame.tsx`), ['<div id="chat-frame" ref={placeholder} aria-label="Chat" style={{ position: "relative", overflow: "hidden" }}>']);

    // The quick settings' Chat style row is Bubble or Board (no Flat).
    const side = source("chat-style-row", `${R}SidebarSettings.tsx`);
    if (side) {
      contains("chat-style-row", side, [/words\.chatStyle/, /value: "bubble"[^}]*\}, \{ value: "board"/]);
      const flat = /"flat"/.exec(side.text);
      if (flat) route("chat-style-row", side.f.path, lineOf(side.f.text, flat.index), 'the Flat chat style is gone: no "flat" option in the quick row');
    }
    return r.done();
  },
};
