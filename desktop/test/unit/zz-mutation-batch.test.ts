// TEMPORARY (L-010 batch mutation check for the bot/compact-ui-chrome review; removed in the next commit).
// Copies the worktree, then for each mutant patches one src file in the copy and runs vitest on that mutant's related files there.
// The renderer tests import src directly; none of the mutated files is read through out/ (L-017), so nothing is rebuilt per mutant. out/ (built
// by remote-test before the run) is copied too: quick-settings-usage-data starts the built core (CoreHarness), and without out/ the copy's baseline
// failed (runs 20261121-165835-2247-3afaa6f3 and 20261121-171409-18583-ca8711fc).
import { it } from "vitest";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const root = dirname(desktop);
const ALL: string[] = ["test/unit/app-dom-golden.test.ts", "test/unit/bot-card.test.ts", "test/unit/bot-panel-plugin.test.ts", "test/unit/bot-settings-place.test.ts", "test/unit/bot-settings-same-as-head.test.ts", "test/unit/bottom-panels.test.ts", "test/unit/chat-header-app.test.ts", "test/unit/chat-header-engines.test.ts", "test/unit/chat-header-slots.test.ts", "test/unit/chat-main-slot.test.ts", "test/unit/column-resize-layout.test.ts", "test/unit/column-resize.test.ts", "test/unit/compact-chrome-app.test.ts", "test/unit/compact-chrome-rail.test.ts", "test/unit/compact-chrome-settings.test.ts", "test/unit/core-split-characterization.test.ts", "test/unit/doctor-ui.test.ts", "test/unit/editor-host-main.test.ts", "test/unit/m7-surfaces-2x.test.ts", "test/unit/plugin-contributions.test.ts", "test/unit/plugin-page.test.ts", "test/unit/plugin-slots.test.ts", "test/unit/quick-settings-opening.test.ts", "test/unit/quick-settings-rows.test.ts", "test/unit/quick-settings-usage-data.test.ts", "test/unit/rail-strip-rows.test.ts", "test/unit/rail-workers-render.test.ts", "test/unit/renderer-kernel-slots.test.ts", "test/unit/settings-plugin.test.ts", "test/unit/settings-redesign-core.test.ts", "test/unit/settings-slots-dom.test.ts", "test/unit/shell-alone.test.ts", "test/unit/shell-fallback.test.ts", "test/unit/shell-side-bottom.test.ts", "test/unit/shortcuts.test.ts", "test/unit/sidebar-bot-menu-unavailable.test.ts", "test/unit/sidebar-bot-menu.test.ts", "test/unit/sidebar-layout-probes.test.ts", "test/unit/sidebar-layout.test.ts", "test/unit/sidebar-offline-label.test.ts", "test/unit/sidebar-plugin.test.ts", "test/unit/sidebar-unavailable.test.ts", "test/unit/subagent-rendering.test.ts", "test/unit/title-bar.test.ts", "test/unit/worker-panel.test.ts", "test/unit/workers-menu-layout.test.ts"];

// [name, file (relative to desktop/), find, replace, related test files]
const M: [string, string, string, string, string[]][] = [
  ["T1 bar ignores hover", "src/renderer/title-bar.ts", "input.mode === \"always\" || input.hover || ", "input.mode === \"always\" || ", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["T2 bar ignores held", "src/renderer/title-bar.ts", " || input.held || input.focusWithin", " || input.focusWithin", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["T3 bar ignores focus", "src/renderer/title-bar.ts", " || input.held || input.focusWithin === true;", " || input.held;", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["T4 titleBarMode always auto", "src/renderer/title-bar.ts", "(value === \"always\" ? \"always\" : \"auto\")", "(\"auto\" as TitleBarMode)", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["T5 bottom toggle holds bar", "src/renderer/title-bar.ts", ":not(.bottom-toggle)", "", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["T6 leave closes at once", "src/renderer/title-bar.ts", "pending = timers.set(() => { pending = null; set(false); }, delay);", "set(false);", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["T7 enter keeps pending close", "src/renderer/title-bar.ts", "enter() { stop(); set(true); }", "enter() { set(true); }", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["T8 failed chip counts seen", "src/renderer/title-bar.ts", " && !seenFailed.has(row.id)", "", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["T9 waiting ignores questions", "src/renderer/title-bar.ts", "bot.approvals + waitingItems", "bot.approvals", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["T10 engines not deduped", "src/renderer/title-bar.ts", "[...new Set(heads)]", "[...heads]", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["T11 headerIcon no id fallback", "src/renderer/title-bar.ts", "return id === \"terminal\" ? \"terminal\" : id === \"routines\" ? \"clock\" : null;", "return null;", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["T12 headerIcon no plugin terminal", "src/renderer/title-bar.ts", "if (plugin === \"botling.terminal\") return \"terminal\";", "", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts", "test/unit/bottom-panels.test.ts", "test/unit/shell-side-bottom.test.ts"]],
  ["B1 mouse focus opens bar", "src/renderer/TopBar.tsx", "if (focusVisible(event.target as Element)) setFocus(true);", "setFocus(true);", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts"]],
  ["B2 focus move inside folds", "src/renderer/TopBar.tsx", "if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setFocus(false);", "setFocus(false);", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts"]],
  ["B3 touch opens bar", "src/renderer/TopBar.tsx", "if (event.pointerType !== \"touch\") gate.current?.enter();", "gate.current?.enter();", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts"]],
  ["B4 always draws strip", "src/renderer/TopBar.tsx", "{!always && <div className=\"topbar-strip\">", "{<div className=\"topbar-strip\">", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts"]],
  ["B5 auto bar is drag", "src/renderer/TopBar.tsx", "`topbar-full${always ? \" drag\" : \"\"}`", "\"topbar-full drag\"", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts"]],
  ["B6 waiting chip a button", "src/renderer/TopBar.tsx", "chips.map((chip) => chip.kind === \"waiting\"", "chips.map((chip) => chip.kind === (\"x\" as string)", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts"]],
  ["B7 overlay while hidden", "src/renderer/TopBar.tsx", "<ShellOverlay active={!always && open} revealImmediately>", "<ShellOverlay active={!always} revealImmediately>", ["test/unit/title-bar.test.ts", "test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts"]],
  ["C1 Esc no focus back", "src/renderer/BotCard.tsx", "onOpenChange(false); trigger.current?.focus(); } };", "onOpenChange(false); } };", ["test/unit/bot-card.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["C2 outside click ignored", "src/renderer/BotCard.tsx", "if (event.target instanceof Node && !box.current?.contains(event.target)) onOpenChange(false);", "if (false) onOpenChange(false);", ["test/unit/bot-card.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["C3 inside click closes", "src/renderer/BotCard.tsx", " && !box.current?.contains(event.target)) onOpenChange(false); };", ") onOpenChange(false); };", ["test/unit/bot-card.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["C4 frame focus ignored", "src/renderer/BotCard.tsx", "if (document.activeElement instanceof HTMLIFrameElement) onOpenChange(false);", "", ["test/unit/bot-card.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["C5 pin always drawn", "src/renderer/BotCard.tsx", "{onPin && <button type=\"button\" className=\"bc-link bc-pin\"", "{<button type=\"button\" className=\"bc-link bc-pin\"", ["test/unit/bot-card.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["C6 aria-label always", "src/renderer/BotCard.tsx", "children !== undefined ?", "true ?", ["test/unit/bot-card.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["C7 results not capped", "src/renderer/BotCard.tsx", "results.slice(1, 12)", "results.slice(1)", ["test/unit/bot-card.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["C8 result keeps card open", "src/renderer/BotCard.tsx", "result={first} onOpen={(chosen) => { onOpenChange(false); ", "result={first} onOpen={(chosen) => { ", ["test/unit/bot-card.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["C9 settings page never", "src/renderer/BotCard.tsx", "if (showingSettings && settingsPage)", "if (false)", ["test/unit/bot-card.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["C10 working status dropped", "src/renderer/BotCard.tsx", "{doing ? doing : bot.working ? status.text : words.nothingUnderWay}", "{doing ? doing : words.nothingUnderWay}", ["test/unit/bot-card.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["C11 waiting row keeps card open", "src/renderer/BotCard.tsx", "onSelect={(id) => { onOpenChange(false); onSelect(id); }}", "onSelect={(id) => { onSelect(id); }}", ["test/unit/bot-card.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["A1 web pins column", "src/renderer/App.tsx", "const rightPinned = !web && (view.settings?.rightPanelPinned ?? false);", "const rightPinned = (view.settings?.rightPanelPinned ?? false);", ["test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts", "test/unit/chat-main-slot.test.ts", "test/unit/shell-side-bottom.test.ts", "test/unit/bot-settings-place.test.ts", "test/unit/shell-fallback.test.ts"]],
  ["A2 pin no unfold", "src/renderer/App.tsx", "if (pin && store.getView().settings?.rightPanelCollapsed) void", "if (false) void", ["test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts", "test/unit/chat-main-slot.test.ts", "test/unit/shell-side-bottom.test.ts", "test/unit/bot-settings-place.test.ts", "test/unit/shell-fallback.test.ts"]],
  ["A3 pin keeps card", "src/renderer/App.tsx", "    if (pin) setBotCard(false);\n", "", ["test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts", "test/unit/chat-main-slot.test.ts", "test/unit/shell-side-bottom.test.ts", "test/unit/bot-settings-place.test.ts", "test/unit/shell-fallback.test.ts"]],
  ["A4 web pin offered", "src/renderer/App.tsx", "onPin={web ? undefined : () => pinPanel(true)}", "onPin={() => pinPanel(true)}", ["test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts", "test/unit/chat-main-slot.test.ts", "test/unit/shell-side-bottom.test.ts", "test/unit/bot-settings-place.test.ts", "test/unit/shell-fallback.test.ts"]],
  ["A5 sub bot not bare", "src/renderer/App.tsx", "{botCardButton(true)}", "{botCardButton(false)}", ["test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts", "test/unit/chat-main-slot.test.ts", "test/unit/shell-side-bottom.test.ts", "test/unit/bot-settings-place.test.ts", "test/unit/shell-fallback.test.ts"]],
  ["A6 column unpinned", "src/renderer/App.tsx", "{bot && rightPinned && !(takeover", "{bot && !(takeover", ["test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts", "test/unit/chat-main-slot.test.ts", "test/unit/shell-side-bottom.test.ts", "test/unit/bot-settings-place.test.ts", "test/unit/shell-fallback.test.ts"]],
  ["A7 unpin pins", "src/renderer/App.tsx", "onUnpin={() => pinPanel(false)}", "onUnpin={() => pinPanel(true)}", ["test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts", "test/unit/chat-main-slot.test.ts", "test/unit/shell-side-bottom.test.ts", "test/unit/bot-settings-place.test.ts", "test/unit/shell-fallback.test.ts"]],
  ["A8 key toggles column only", "src/renderer/App.tsx", "if (store.getView().settings?.rightPanelPinned) toggleRight(); else setBotCard((open) => !open);", "toggleRight();", ["test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts", "test/unit/chat-main-slot.test.ts", "test/unit/shell-side-bottom.test.ts", "test/unit/bot-settings-place.test.ts", "test/unit/shell-fallback.test.ts"]],
  ["A9 bot settings via column", "src/renderer/App.tsx", "if (rightPinned) { if (collapsed) toggleRight(); } else setBotCard(true);", "if (collapsed) toggleRight();", ["test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts", "test/unit/chat-main-slot.test.ts", "test/unit/shell-side-bottom.test.ts", "test/unit/bot-settings-place.test.ts", "test/unit/shell-fallback.test.ts"]],
  ["A10 always no chips", "src/renderer/App.tsx", "{bot && titleMode === \"always\" && <span className=\"topbar-chips\">", "{bot && false && <span className=\"topbar-chips\">", ["test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts", "test/unit/chat-main-slot.test.ts", "test/unit/shell-side-bottom.test.ts", "test/unit/bot-settings-place.test.ts", "test/unit/shell-fallback.test.ts"]],
  ["A11 card close keeps settings", "src/renderer/App.tsx", "if (!open && !rightPinned) setBotSettings(false);", "", ["test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts", "test/unit/chat-main-slot.test.ts", "test/unit/shell-side-bottom.test.ts", "test/unit/bot-settings-place.test.ts", "test/unit/shell-fallback.test.ts"]],
  ["A12 strip waiting all bots", "src/renderer/App.tsx", "strip={bot ? <TitleStrip bot={bot} look={view.settings?.botLook ?? \"original\"} statusKey={status(bot)} statusText={statusText(bot)}\n          waitingItems={view.waiting.items.filter((item) => item.botId === bot.id).length}", "strip={bot ? <TitleStrip bot={bot} look={view.settings?.botLook ?? \"original\"} statusKey={status(bot)} statusText={statusText(bot)}\n          waitingItems={view.waiting.items.length}", ["test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts", "test/unit/chat-main-slot.test.ts", "test/unit/shell-side-bottom.test.ts", "test/unit/bot-settings-place.test.ts", "test/unit/shell-fallback.test.ts"]],
  ["A13 bot switch keeps card", "src/renderer/App.tsx", "setBotCard(opening && !store.getView().settings?.rightPanelPinned);", "", ["test/unit/compact-chrome-app.test.ts", "test/unit/app-dom-golden.test.ts", "test/unit/chat-main-slot.test.ts", "test/unit/shell-side-bottom.test.ts", "test/unit/bot-settings-place.test.ts", "test/unit/shell-fallback.test.ts"]],
  ["S1 first focus not a row", "src/renderer/SidebarSettings.tsx", "\"select:not(:disabled), input:not(:disabled), button\"", "\"input:not(:disabled), button\"", ["test/unit/quick-settings-rows.test.ts", "test/unit/quick-settings-opening.test.ts", "test/unit/settings-slots-dom.test.ts"]],
  ["S2 more kept after close", "src/renderer/SidebarSettings.tsx", "useEffect(() => { if (!open) setMore(false); }, [open]);", "", ["test/unit/quick-settings-rows.test.ts", "test/unit/quick-settings-opening.test.ts", "test/unit/settings-slots-dom.test.ts"]],
  ["S3 rows enabled while saving", "src/renderer/SidebarSettings.tsx", "value={shown?.chatStyle ?? \"bubble\"} disabled={!shown || saving}", "value={shown?.chatStyle ?? \"bubble\"} disabled={false}", ["test/unit/quick-settings-rows.test.ts", "test/unit/quick-settings-opening.test.ts", "test/unit/settings-slots-dom.test.ts"]],
  ["S4 more always open", "src/renderer/SidebarSettings.tsx", "{more && <div className=\"qs-more\">", "{true && <div className=\"qs-more\">", ["test/unit/quick-settings-rows.test.ts", "test/unit/quick-settings-opening.test.ts", "test/unit/settings-slots-dom.test.ts"]],
  ["S5 attention link gone", "src/renderer/SidebarSettings.tsx", "{attention && <div className=\"sidebar-settings-links qs-links qs-attention\">", "{false && <div className=\"sidebar-settings-links qs-links qs-attention\">", ["test/unit/quick-settings-rows.test.ts", "test/unit/quick-settings-opening.test.ts", "test/unit/settings-slots-dom.test.ts", "test/unit/doctor-ui.test.ts"]],
  ["S6 shown not refreshed", "src/renderer/SidebarSettings.tsx", "setShown(await client.request({ type: \"settings.set\", change }));", "await client.request({ type: \"settings.set\", change });", ["test/unit/quick-settings-rows.test.ts", "test/unit/quick-settings-opening.test.ts", "test/unit/settings-slots-dom.test.ts"]],
  ["R1 New menu Esc ignored", "src/renderer/SidebarRail.tsx", "const key = (event: KeyboardEvent) => { if (event.key === \"Escape\") { event.preventDefault(); setOpen(false); } };", "const key = (_event: KeyboardEvent) => {};", ["test/unit/compact-chrome-rail.test.ts", "test/unit/sidebar-plugin.test.ts", "test/unit/sidebar-layout-probes.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["R2 menu item keeps menu", "src/renderer/SidebarRail.tsx", "onClick={() => { setOpen(false); onAddProject(); }}", "onClick={() => { onAddProject(); }}", ["test/unit/compact-chrome-rail.test.ts", "test/unit/sidebar-plugin.test.ts", "test/unit/sidebar-layout-probes.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["R3 New menu outside ignored", "src/renderer/SidebarRail.tsx", "if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);", "", ["test/unit/compact-chrome-rail.test.ts", "test/unit/sidebar-plugin.test.ts", "test/unit/sidebar-layout-probes.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["R4 rowBusy no workers", "src/renderer/rail-parts.tsx", " || row.workers > 0;", ";", ["test/unit/compact-chrome-rail.test.ts", "test/unit/sidebar-plugin.test.ts", "test/unit/sidebar-layout-probes.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["R5 rowBusy no unread", "src/renderer/rail-parts.tsx", "return row.unread > 0 || ", "return ", ["test/unit/compact-chrome-rail.test.ts", "test/unit/sidebar-plugin.test.ts", "test/unit/sidebar-layout-probes.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["R6 busy class never", "src/renderer/rail-parts.tsx", "${busy ? \" busy\" : \"\"}", "", ["test/unit/compact-chrome-rail.test.ts", "test/unit/sidebar-plugin.test.ts", "test/unit/sidebar-layout-probes.test.ts", "test/unit/compact-chrome-app.test.ts"]],
  ["K1 chatStyle default stored", "src/core/settings.ts", "set(\"chatStyle\", change.value === \"bubble\" ? null : change.value)", "set(\"chatStyle\", change.value)", ["test/unit/compact-chrome-settings.test.ts", "test/unit/settings-redesign-core.test.ts"]],
  ["K2 pinned false stored", "src/core/settings.ts", "set(\"rightPanelPinned\", change.value ? true : null)", "set(\"rightPanelPinned\", change.value)", ["test/unit/compact-chrome-settings.test.ts", "test/unit/settings-redesign-core.test.ts"]],
  ["K3 titleBar read raw", "src/core/settings.ts", "oneOf([\"auto\", \"always\"] as const, raw.titleBar) ?? \"auto\"", "((raw.titleBar as \"auto\") ?? \"auto\")", ["test/unit/compact-chrome-settings.test.ts", "test/unit/settings-redesign-core.test.ts"]],
  ["K4 wire takes any titleBar", "src/contract/views-settings.ts", "z.strictObject({ key: z.literal(\"titleBar\"), value: z.enum([\"auto\", \"always\"]) }),", "z.strictObject({ key: z.literal(\"titleBar\"), value: z.string() }),", ["test/unit/compact-chrome-settings.test.ts", "test/unit/settings-redesign-core.test.ts"]],
  ["K5 pinned read raw", "src/core/settings.ts", "rightPanelPinned: bool(raw.rightPanelPinned, false),", "rightPanelPinned: !!raw.rightPanelPinned,", ["test/unit/compact-chrome-settings.test.ts", "test/unit/settings-redesign-core.test.ts"]],
  ["I1 terminal icon unnamed", "src/renderer/BottomPanels.tsx", "{...(icon ? { \"aria-label\": panel.title } : {})}", "", ["test/unit/bottom-panels.test.ts", "test/unit/shell-side-bottom.test.ts"]],
  ["I2 routines icon unnamed", "src/renderer/ChatHeaderViews.tsx", "{...(icon ? { \"aria-label\": view.title, title: view.title } : {})}", "", ["test/unit/chat-header-slots.test.ts", "test/unit/chat-header-engines.test.ts", "test/unit/chat-header-app.test.ts"]],
  ["I3 plugins icon unnamed", "src/renderer/Plugins.tsx", "aria-label={icon ? \"Plugins\" : undefined}", "", ["test/unit/compact-chrome-rail.test.ts", "test/unit/sidebar-plugin.test.ts", "test/unit/sidebar-layout-probes.test.ts", "test/unit/compact-chrome-app.test.ts", "test/unit/plugin-slots.test.ts"]],
];

const env = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VITEST"))) as NodeJS.ProcessEnv;

function runVitest(cwd: string, filters: string[]) {
  const out = join(cwd, "mutant-report.json");
  rmSync(out, { force: true });
  const r = spawnSync(process.execPath, [join(desktop, "node_modules/vitest/vitest.mjs"), "run", "--reporter=json", `--outputFile=${out}`, "--maxWorkers=2", ...filters], { cwd, env: env(), encoding: "utf8", timeout: 900_000 });
  let json: any = null;
  try { json = JSON.parse(readFileSync(out, "utf8")); } catch { /* no report */ }
  const failed: string[] = json ? json.testResults.flatMap((f: any) => f.assertionResults.filter((a: any) => a.status === "failed").map((a: any) => a.title)) : [];
  return { code: r.status, total: json?.numTotalTests ?? 0, failed, files: json?.testResults?.length ?? 0, tail: json ? "" : `${r.stdout}\n${r.stderr}`.slice(-1500) };
}

it("batch mutation check", () => {
  const tmp = mkdtempSync(join(tmpdir(), "mut-"));
  try {
    cpSync(root, tmp, { recursive: true, filter: (src) => ![".git", "node_modules", "dist", ".bot", "release"].includes(basename(src)) });
    for (const dir of ["desktop", "Web", ""]) if (existsSync(join(root, dir, "node_modules"))) symlinkSync(join(root, dir, "node_modules"), join(tmp, dir, "node_modules"));
    const cwd = join(tmp, "desktop");
    rmSync(join(cwd, "test/unit/zz-mutation-batch.test.ts"), { force: true });
    const base = runVitest(cwd, ALL);
    console.log(`MUTANT baseline(copy): exit ${base.code}, ${base.files} files, ${base.total} tests, failed ${base.failed.length} ${base.failed.join(" | ")}${base.tail}`);
    if (base.code !== 0 || base.failed.length || base.files < ALL.length) throw new Error("baseline in the copy does not pass: mutation results void");
    const originals = new Map<string, string>();
    let survived = 0;
    for (const [name, file, find, replace, filters] of M) {
      const target = join(cwd, file);
      if (!originals.has(file)) originals.set(file, readFileSync(target, "utf8"));
      const original = originals.get(file)!;
      const n = original.split(find).length - 1;
      if (n !== 1) { console.log(`MUTANT ${name}: PATCH FAILED (found ${n}x)`); continue; }
      writeFileSync(target, original.replace(find, () => replace));
      const r = runVitest(cwd, filters);
      writeFileSync(target, original);
      const verdict = r.total === 0 ? "NOT EVALUATED" : r.failed.length ? "KILLED" : r.code === 0 ? "SURVIVED" : "KILLED(exit only)";
      if (verdict === "SURVIVED") survived += 1;
      console.log(`MUTANT ${name}: ${verdict} (${r.total} tests, failed ${r.failed.length}: ${r.failed.slice(0, 3).join(" | ")})${r.tail}`);
    }
    console.log(`MUTANT summary: ${M.length} mutants, ${survived} survived`);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}, 3_300_000);
