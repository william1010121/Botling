// Self-test of the wiring rules added for T2a/T2b: each rule passes on this checkout, and every check fails when the code it
// guards is changed (the file text is edited in memory, nothing is written). No vitest, no product code is run:
//   node --test scripts/lint/rules.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadContext, loadRules, runRules } from "./check.mjs";
import { loadFiles, matching, stripComments } from "./lib.mjs";

const rules = await loadRules();
const byId = (id) => rules.find((r) => r.id === id);
const baseFiles = loadFiles();
const ctx = loadContext();

/**
 * App.tsx (main.ts) may have been split into renderer/app/* (main/commands/*): an edit aimed at it is applied to the first file of
 * that group whose text it fits (an edit that needs an anchor throws when the anchor is not there). Returns [path, editedText].
 */
function edited(path, edit) {
  const group = path === "desktop/src/renderer/App.tsx" ? baseFiles.filter((f) => f.path === path || f.path.startsWith("desktop/src/renderer/app/"))
    : path === "desktop/src/main/main.ts" ? baseFiles.filter((f) => f.path === path || f.path.startsWith("desktop/src/main/commands/"))
    : baseFiles.filter((f) => f.path === path);
  assert.ok(group.length > 0, `${path} exists`);
  group.sort((a, b) => (a.path === path ? -1 : b.path === path ? 1 : 0)); // the named file first
  for (const f of group) {
    let text;
    try { text = edit(f.text); } catch { continue; }
    if (text !== f.text) return [f.path, text];
  }
  assert.fail(`no file of the group of ${path} fits this edit`);
}
/** Run one rule with `edit(text)` applied to the file at `path` (or its group); returns the failing keys. */
function keysAfter(id, path, edit) {
  const [at, text] = edited(path, edit);
  const files = baseFiles.map((f) => (f.path === at ? { ...f, text } : f));
  return Object.keys(runRules([byId(id)], files, ctx)[id].counts);
}
/** The pending findings (reported, not failing) after the edit, as unique `key:card` strings. */
function pendingAfter(id, path, edit) {
  const [at, text] = edited(path, edit);
  const files = baseFiles.map((f) => (f.path === at ? { ...f, text } : f));
  const res = runRules([byId(id)], files, ctx)[id];
  assert.deepEqual(Object.keys(res.counts), [], "a pending check must not fail");
  return [...new Set((res.pending ?? []).map((v) => `${v.key}:${v.card}`))];
}
function keysAfterAsset(id, path, edit) {
  const assets = ctx.assets.map((a) => (a.path === path ? { ...a, text: edit(a.text) } : a));
  return Object.keys(runRules([byId(id)], baseFiles, { ...ctx, assets })[id].counts);
}
function without(...parts) {
  return (text) => parts.reduce((t, [from, to = ""]) => {
    assert.ok(t.includes(from), `anchor present: ${from}`);
    return t.replace(from, to);
  }, text);
}
const append = (s) => (t) => `${t}\n${s}\n`;
const R = "desktop/src/renderer/";
const M = "desktop/src/main/main.ts";

for (const id of ["renderer-wiring", "main-wiring", "file-url", "pure-files", "app-wiring", "page-no-node"]) {
  test(`${id}: no findings on this checkout`, () => {
    const res = runRules([byId(id)], baseFiles, ctx)[id];
    assert.deepEqual(res.violations.map((v) => `${v.file}:${v.line} ${v.message}`), []);
  });
}

test("helpers: stripComments keeps offsets and strings, matching finds the closer", () => {
  const t = 'a // c "x"\nb "http://y" /* z\n w */ c `//q` d // e';
  const s = stripComments(t);
  assert.equal(s.length, t.length);
  assert.equal(s, 'a         \nb "http://y"     \n      c `//q` d     ');
  assert.equal(matching("x{a{b}c}d", 1), 7);
  assert.equal(matching("x{a", 1), -1);
});

test("renderer-wiring: card answers", () => {
  assert.deepEqual(keysAfter("renderer-wiring", `${R}chat-frame/ChatFrame.tsx`, append('const x = { type: "chat.answer" };')), ["chat-answer-single"]);
  assert.deepEqual(keysAfter("renderer-wiring", `${R}chat-frame/ChatFrame.tsx`, append('// type: "chat.answer" in a comment is fine')), []);
  assert.deepEqual(keysAfter("renderer-wiring", `${R}chat-frame/ChatFrame.tsx`, without(["chatAnswerCommand(action, chat?.botId)", "chatAnswerCommand(action)"])), ["chat-answer-single"]);
  // sendChatAnswer: the current call passes; dropping onError or onLost, or an onLost that hands nothing back, fails.
  const chatFrame = `${R}chat-frame/ChatFrame.tsx`;
  assert.deepEqual(keysAfter("renderer-wiring", chatFrame, append("// unchanged call")), []);
  const send = "sendChatAnswer(command, { client,";
  const onLost = 'onLost: () => postToChat({ botling: "answerFailed", botID: command.botId, messageID: command.messageId, words: typedWords(command) })';
  for (const edit of [[`${send} onError, ${onLost}`, `${send} ${onLost}`], [`${send} onError, ${onLost}`, `${send} onError`], [`${send} onError, ${onLost}`, `${send} onError, onLost: () => {}`], [`${send} onError, ${onLost}`, `${send} onError, ${onLost.replace("typedWords(command)", "[]")}`], ["sendChatAnswer(command,", "deliverCardAnswer(command,"]]) {
    assert.deepEqual(keysAfter("renderer-wiring", chatFrame, without(edit)), ["chat-answer-single"], edit.join(" -> "));
  }
  assert.deepEqual(keysAfter("renderer-wiring", `${R}App.tsx`, append("function approveRoute() {}")), ["approve-route-single"]);
  assert.deepEqual(keysAfter("renderer-wiring", `${R}chat-frame/card-answer.ts`, without(['"../shell/approve-route"', '"./approve-route"'])), ["approve-route-single"]);
});

test("renderer-wiring: manifest, :chat stand-in, css import, ui-zoom order", () => {
  assert.deepEqual(keysAfter("renderer-wiring", `${R}chat-frame/card-answer.ts`, append("fetchFeManifest();")), ["no-fetch-fe-manifest"]);
  assert.deepEqual(keysAfter("renderer-wiring", `${R}chat-frame/ChatFrame.tsx`, append("// fetchFeManifest() is for the browser page")), []);
  assert.deepEqual(keysAfter("renderer-wiring", `${R}shell/inpage-host.ts`, without(["embeddedFeManifest()", "otherManifest()"], ["embeddedFeManifest()", "otherManifest()"])).includes("no-fetch-fe-manifest"), true);
  assert.deepEqual(keysAfter("renderer-wiring", `${R}composer-quote.ts`, append('const surface = ":chat";')), ["no-chat-standin"]);
  assert.deepEqual(keysAfter("renderer-wiring", `${R}renderer-kernel.ts`, append("const s = CHAT_SURFACE;")), ["no-chat-standin"]);
  assert.deepEqual(keysAfter("renderer-wiring", `${R}App.tsx`, append('import "./styles.css";')), ["renderer-no-css-import"]);
  assert.deepEqual(keysAfter("renderer-wiring", `${R}plugins/chat/index.ts`, append('import "./x.css";')), ["renderer-no-css-import"]);
  assert.deepEqual(keysAfter("renderer-wiring", `${R}App.tsx`, append('import "./styles";')), []);
  assert.deepEqual(keysAfter("renderer-wiring", `${R}main.tsx`, (t) => `${without(['import "./ui-zoom";\n'])(t)}\nimport "./ui-zoom";`), ["ui-zoom-first"]);
});

test("renderer-wiring: chat iframes, discuss, chat style", () => {
  assert.deepEqual(keysAfter("renderer-wiring", `${R}TakeoverPage.tsx`, without([" allow={CHAT_FRAME_ALLOW}"])), ["chat-iframe-allow"]);
  assert.deepEqual(keysAfter("renderer-wiring", `${R}chat-frame/ChatFrame.tsx`, without([" allow={CHAT_FRAME_ALLOW}"])), ["chat-iframe-allow"]);
  assert.deepEqual(pendingAfter("renderer-wiring", `${R}chat-frame/ChatFrame.tsx`, (t) => `const early = !offered(current, action.id, via, menu);\n${t}`), ["discuss-order:F4"]);
  assert.deepEqual(keysAfter("renderer-wiring", `${R}App.tsx`, without(["void confirmClose(", "void confirmCloseNow("])), ["discuss-wiring"]);
  assert.deepEqual(pendingAfter("renderer-wiring", `${R}chat-frame/ChatFrame.tsx`, without(["chatStyle: chatStyleSetting(current.settings)", "chatStyle: null"])), ["chat-style-wired:F4"]);
});

test("renderer-wiring: regather and the botSettings relay", () => {
  const frame = `${R}chat-frame/ChatFrame.tsx`;
  assert.deepEqual(keysAfter("renderer-wiring", frame, without(["!action.text.trim() || !paced(\"regather\")", "!paced(\"regather\")"])), ["chat-regather"]);
  assert.deepEqual(keysAfter("renderer-wiring", frame, without(['!action.text.trim() || !paced("regather")', '!action.text.trim()'])), ["chat-regather"]);
  assert.deepEqual(keysAfter("renderer-wiring", frame, without(["replyTo: action.messageID }).then((result) => {\n            if (result.stoppedBy) { onError", "replyTo: undefined }).then((result) => {\n            if (result.stoppedBy) { onError"])), ["chat-regather"]);
  assert.deepEqual(keysAfter("renderer-wiring", frame, without(['case "regather": {', 'case "regather": {\n          const k = "chat.feedback";'])), ["chat-regather"]);
  assert.deepEqual(keysAfter("renderer-wiring", frame, without(['case "regather": {', 'case "regathered": {'])), ["chat-regather"]);
  assert.deepEqual(keysAfter("renderer-wiring", frame, without(['"rightPanel", "botSettings", ', '"rightPanel", '])), ["bot-settings-relay"]);
  assert.deepEqual(keysAfter("renderer-wiring", frame, without(["if (!change) throw new Error('Invalid model setting');", "if (!change) return;"])), ["bot-settings-relay"]);
  assert.deepEqual(keysAfter("renderer-wiring", `${R}App.tsx`, without(['(event as CustomEvent).detail === "botSettings"', '(event as CustomEvent).detail === "settings"'])), ["bot-settings-relay"]);
});

test("renderer-wiring: column order mirrors App.tsx", () => {
  assert.deepEqual(keysAfter("renderer-wiring", `${R}App.tsx`, without(['<RegionSlot region="side" />', ""])), ["column-order"]);
  assert.deepEqual(keysAfter("renderer-wiring", `${R}App.tsx`, without(['{!railCollapsed && <ColumnDivider column="rail" />}', '<ColumnDivider column="rail" />'])), ["column-order"]);
  assert.deepEqual(keysAfter("renderer-wiring", `${R}TaskDetails.tsx`, without(['{!props.collapsed && <ColumnDivider column="right" />}', '<ColumnDivider column="right" />'])), ["column-order"]);
  assert.deepEqual(keysAfter("renderer-wiring", "desktop/test/fixtures/column-layout/entry.tsx", without(['<ColumnDivider column="browser" />', ""])), ["column-order"]);
});

test("main-wiring: the app chat navigation uses the guard and real Electron inputs", () => {
  assert.deepEqual(keysAfter("main-wiring", M, without(["      allowed = allowShellChatNavigation(", "      const allowedBySomethingElse = allowShellChatNavigation("])),
    ["shell-chat-navigation"]);
  assert.deepEqual(keysAfter("main-wiring", M, without(["navigation: details, chatUrl: CHAT_URL, native: hasNativeEditorHost(contents), shell: mainFrame",
    "navigation: details, chatUrl: CHAT_URL, native: false, shell: parent"])), ["shell-chat-navigation-input"]);
});

test("main-wiring: startup order, paint chain, hardening, windows", () => {
  const startup = "desktop/src/main/startup.ts";
  assert.deepEqual(keysAfter("main-wiring", M, without(["configureHiddenApp(app);", ""])), ["hidden-app-first"]);
  assert.deepEqual(keysAfter("main-wiring", startup, without(["  core.start();", "  void 0;"])), ["settings-after-core-start"]);
  assert.deepEqual(keysAfter("main-wiring", M, without(["  onAttached: () => {\n    void shellSettings.refresh()", "  onAttached: () => {\n    void Promise.resolve()"])), ["settings-after-core-start"]);
  assert.deepEqual(keysAfter("main-wiring", M, without(['core.call({ type: "settings.get" })', 'core.call({ type: "settings.other" })'])), ["settings-after-core-start"]);
  assert.deepEqual(keysAfter("main-wiring", M, without(["shellSettings.updated(event.event.settings)", "applyShellSettings(event.event.settings)"])), ["settings-after-core-start"]);
  assert.deepEqual(keysAfter("main-wiring", M, without(["window.setBackgroundColor(color)", "window.noop(color)"])), ["paint-chain"]);
  assert.deepEqual(keysAfter("main-wiring", startup, without(['nativeTheme.on("updated", paintBackgrounds)', "void 0"])), ["paint-chain"]);
  assert.deepEqual(keysAfter("main-wiring", M, without(["background:()=>windowBackground(appDark())", "background:()=>'#000'"])), ["paint-chain"]);
  assert.deepEqual(keysAfter("main-wiring", M, without(['? "hiddenInset"', '? "default"'])), ["traffic-light"]);
  assert.deepEqual(keysAfter("main-wiring", M, append("win.setWindowButtonPosition({ x: 1, y: 1 });")), ["traffic-light"]);
  assert.deepEqual(keysAfter("main-wiring", "desktop/src/main/browser-host.ts", append("const o = { trafficLightPosition: { x: 1, y: 1 } };")), ["traffic-light"]);
  assert.deepEqual(keysAfter("main-wiring", startup, without(["owned: ownedContents(contents)", "owned: true"])), ["harden-owned"]);
  const planInputs = [
    ["    session,", "    session: { defaultSession: undefined },"],
    ["    hardenSession,", "    hardenSession: () => {},"],
    ["    serveApp,", "    serveApp: () => {},"],
    ["    startShot: shotMode ? startShot : undefined,", "    startShot: undefined,"],
    ["    serverDataDir: shotMode ? undefined : core.paths.serverDir,"],
    ["    serverDataDir: shotMode ? undefined : core.paths.serverDir,", "    serverDataDir: core.paths.serverDir,"],
    ["    core,", "    core: { start() {} },"],
    ["if (!mainWindow) createWindow();", "createWindow();"],
    ["assign: (writer) => { traceWriter = writer; },", "assign: () => {},"],
  ];
  for (const edit of planInputs) {
    assert.deepEqual(keysAfter("main-wiring", M, without(edit)), ["startup-plan-input"], edit[0]);
  }
  assert.deepEqual(keysAfter("main-wiring", M, without(
    ["const hardenSession = createSessionHardener(ownedContents, permissionAllowed, note);"],
    ["    hardenSession,", "    hardenSession: createSessionHardener(ownedContents, permissionAllowed, note),"],
  )), []);
  const afterReady = 'app.on("second-instance", () => {';
  for (const registration of [
    "if (!shotMode && !app.requestSingleInstanceLock({ dataDir })) {\n  app.quit();\n}",
    "installShellStorageIpc(ipcMain, dataDir, fromAppFrame);",
    'protocol.registerSchemesAsPrivileged([\n  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },\n  { scheme: "botling-card", privileges: { standard: true, secure: true } },\n  { scheme: "botling-chat", privileges: { standard: true, secure: true } },\n]);',
  ]) {
    assert.deepEqual(keysAfter("main-wiring", M, without([registration], [afterReady, registration + "\n" + afterReady])), ["startup-before-ready"]);
  }
  assert.deepEqual(keysAfter("main-wiring", M, without(['scheme: "app", privileges: { standard: true, secure: true,', 'scheme: "app", privileges: { standard: true, secure: false,'])), ["startup-secure-scheme"]);
  assert.deepEqual(keysAfter("main-wiring", startup, without(["show: false", "show: true"])), ["window-show-false"]);
  assert.deepEqual(keysAfter("main-wiring", M, append("new BrowserWindow({ show: true });")), ["window-show-false"]);
  assert.deepEqual(keysAfter("main-wiring", "desktop/src/main-v3/main.ts", append('import "../main/main";')), ["main-v3-electron-free"]);
  assert.deepEqual(keysAfter("main-wiring", "desktop/src/main-v3/main.ts", append("const w = BrowserWindow;")), ["main-v3-electron-free"]);
  assert.deepEqual(keysAfter("main-wiring", "desktop/src/main-v3/main.ts", append('const lazy = require("../main/hidden-mode");')), []);
});

test("file-url: a new file: mention and the chat page's policy", () => {
  assert.deepEqual(keysAfter("file-url", `${R}App.tsx`, append('const u = "file:///etc/hosts";')), ["file-mention"]);
  assert.deepEqual(keysAfter("file-url", `${R}App.tsx`, append("function f(file: File) { return file; }")), []);
  assert.deepEqual(keysAfter("file-url", "Web/src/lightbox.ts", append('const v = "file:///x";')), ["file-mention"]);
  const loading = baseFiles.find((f) => /const CHAT_CSP = \[/.test(f.text) && f.path.startsWith("desktop/src/main/")).path;
  assert.deepEqual(keysAfter("file-url", loading, without(["img-src 'self' data: blob:", "img-src 'self' file: data: blob:"])), ["chat-csp"]);
  assert.deepEqual(keysAfter("file-url", loading, without(["img-src 'self' data: blob:", "img-src data: blob:"])), ["chat-csp"]);
  assert.deepEqual(keysAfterAsset("file-url", `${R}chat-frame/chat.html`, append('<img src="file:///x">')), ["file-mention", "chat-csp"]);
});

test("pure-files: node: and out-of-prefix imports in note-pdf-quote", () => {
  const p = "desktop/src/core/note-pdf-quote.ts";
  assert.deepEqual(keysAfter("pure-files", p, (t) => `import { createHash } from "node:crypto";\n${t}`), [p]);
  assert.deepEqual(keysAfter("pure-files", p, (t) => `import { x } from "./note-format";\n${t}`), [p]);
});

test("layer-imports: Web/host may import only the two plugin contracts and the atomic writer", () => {
  const rule = byId("layer-imports");
  const run = (text) => runRules([rule], [{ path: "Web/host/src/api-events.ts", text }], ctx)["layer-imports"].violations.map((v) => v.key.split("|")[0]);
  assert.deepEqual(run('export { PLUGIN_EVENTS } from "../../../desktop/src/contract/plugin-events";\n'), []);
  assert.deepEqual(run('export type { A } from "../../../desktop/src/contract/plugin-events";\n'), []);
  assert.deepEqual(run('import type { T } from "../../../desktop/src/contract/plugin-api-table";\n'), []);
  assert.deepEqual(run('import { x } from "../../../desktop/src/core/durable/atomic";\n'), []);
  assert.deepEqual(run('import { x } from "../../../desktop/src/core/durable/other";\n'), ["web-host-desktop"]);
  assert.deepEqual(run('import { x } from "../../../desktop/src/contract/other";\n'), ["web-host-desktop"]);
  assert.deepEqual(run('import { x } from "../../../desktop/src/core/bot/head";\n'), ["web-host-desktop"]);
});

test("app-wiring: each dropped wiring check fails when its code changes", () => {
  const ui = (path, ...edits) => keysAfter("app-wiring", path, without(...edits));
  assert.deepEqual(keysAfter("app-wiring", M, without(["linkOpenWay(", "linkOpenWayX("])), ["md-link-preview"]);
  assert.deepEqual(keysAfter("app-wiring", M, (t) => t.replace(/markdownLinkPath\(/g, "mdPath(")), ["md-link-preview"]);
  assert.deepEqual(ui(`${R}App.tsx`, ["const openResult = useCallback", "const openResult2 = useCallback"]), ["md-link-preview"]);
  assert.deepEqual(keysAfter("app-wiring", `${R}app-hooks.ts`, (t) => t.replace(/previewURL/g, "previewHref")), ["md-link-preview"]);
  assert.deepEqual(ui(`${R}App.tsx`, ["<ChatBody docked={noteDocked}>", "<ChatBody>"]), ["note-dock"]);
  assert.deepEqual(ui(`${R}BrowserPane.tsx`, ['<FloatingChat place="browser"', '<FloatingChat place="pane"']), ["note-dock"]);
  assert.deepEqual(keysAfter("app-wiring", `${R}FloatingChat.tsx`, (t) => t.replaceAll("<BotBubble bot={bot}", "<Bubble bot={bot}")), ["note-dock"]);
  // the relay (plugin-sandbox-frame.tsx): the plugin's own state, the hostStatus event, once per change
  const SF = `${R}plugin-sandbox-frame.tsx`;
  assert.deepEqual(ui(SF, ['frameEvent("hostStatus", state)', 'frameEvent("status", state)']), ["plugin-host-status"]);
  assert.deepEqual(ui(SF, ["if (state === last) return;"]), ["plugin-host-status"]);
  assert.deepEqual(ui(SF, ["last = state;"]), ["plugin-host-status"]);
  assert.deepEqual(ui(SF, ["?.hostState ?? ", "?.state ?? "]), ["plugin-host-status"]);
  // the wiring (Plugins.tsx): a relay per frame, fed by every `plugins.updated`
  assert.deepEqual(ui(`${R}Plugins.tsx`, ["return tellHost(event.plugins.plugins)", "return undefined"]), ["plugin-host-status"]);
  assert.deepEqual(ui(`${R}Plugins.tsx`, ["const tellHost = hostStatusRelay(plugin,", "const tellHost = (() => () => {})(plugin,"]), ["plugin-host-status"]);
  assert.deepEqual(ui(`${R}chat-frame/ChatFrame.tsx`, ["bubble={bubble ?", "bubble={undefined ?"]), ["report-viewer-bubble"]);
  assert.deepEqual(ui(`${R}App.tsx`, ['<span className="workers-badge-slot">', '<span className="workers-slot">']), ["workers-header"]);
  assert.deepEqual(ui(`${R}chat-frame/ChatFrame.tsx`, ['aria-label="Chat" style={{ position: "relative", overflow: "hidden" }}>', 'aria-label="Chat">']), ["workers-header"]);
  assert.deepEqual(keysAfter("app-wiring", `${R}SidebarSettings.tsx`, append('const flat = { value: "flat" };')), ["chat-style-row"]);
});

test("page-no-node: Node in page code, but not in comments or main", () => {
  const run = (path, text) => runRules([byId("page-no-node")], [{ path, text }], ctx)["page-no-node"].violations.map((v) => `${v.line}:${v.message.split(": page")[0]}`);
  assert.deepEqual(run("desktop/src/renderer/a.ts", 'import { readFileSync } from "node:fs";\nconst e = process.env.X;\nconst r = require("x");\n'), ["1:imports node:fs", "2:process.env", "3:require("]);
  assert.deepEqual(run("Web/src/a.ts", 'import path from "path";\n'), ["1:imports path"]);
  assert.deepEqual(run("Web/src/a.ts", "// process.env is not here\nconst processed = 1; const a = b.process.env;\n"), []);
  assert.deepEqual(run("desktop/src/main/a.ts", 'import { x } from "node:fs";\nprocess.exit(1);\n'), []);
  assert.deepEqual(run("Web/src/a.test.ts", 'import { x } from "node:fs";\n'), []);
});

test("startup-imports: a new eager import of an entry file fails, type/lazy/node: imports do not", () => {
  const run = (path, text) => runRules([byId("startup-imports")], [{ path, text }], ctx)["startup-imports"].violations.map((v) => `${v.line}:${v.key.split("|")[1]}`);
  const text = 'import { a } from "./a";\nimport type { T } from "./t";\nimport { fs } from "node:fs";\nexport { b } from "./b";\nexport type { U } from "./u";\nimport "./side";\nconst lazy = await import("./lazy");\nconst c = require("./c");\n// import { z } from "./z";\n';
  assert.deepEqual(run("desktop/src/core/main.ts", text), ["1:./a", "4:./b", "6:./side"]);
  assert.deepEqual(run("desktop/src/server/botlingd-start.ts", 'import { a } from "./a";\n'), ["1:./a"]);
  assert.deepEqual(run("desktop/src/server/store/sqlite.ts", 'import { a } from "./a";\n'), []);
});

test("cron-single-parser: a second comma-then-slash splitter in Web/src", () => {
  const run = (path, text) => runRules([byId("cron-single-parser")], [{ path, text }], ctx)["cron-single-parser"].violations.map((v) => v.file);
  const split = 'for (const part of field.split(",")) {\n  const [range, step] = part.split("/");\n}\n';
  assert.deepEqual(run("Web/src/tasks.ts", split), ["Web/src/tasks.ts"]);
  assert.deepEqual(run("Web/src/cron-fields.ts", split), ["Web/src/cron-fields.ts"]);
  assert.deepEqual(run("desktop/src/core/routines.ts", split), ["desktop/src/core/routines.ts"]);
  assert.deepEqual(run("desktop/src/contract/cron.ts", split), []);
  assert.deepEqual(run("Web/src/other.ts", 'const a = x.split(",");\nconst b = y.split("/");\n' + "\n".repeat(0)).length, 1);
});

test("risky-apis: counts per area, native realpath and tests are fine", () => {
  const run = (path, text) => runRules([byId("risky-apis")], [{ path, text }], ctx)["risky-apis"].counts;
  const text = 'a(realpathSync(p));\nb(fs.realpathSync.native(p));\nel.innerHTML = x;\nel.innerHTML += x;\nif (a.innerHTML === b) {}\nel.insertAdjacentHTML("beforeend", x);\neval("1");\nnew Function("a");\n// el.innerHTML = z;\n';
  assert.deepEqual(run("desktop/src/core/a.ts", text), { "desktop/src|realpath-js": 1, "desktop/src|inner-html": 3, "desktop/src|dynamic-code": 2 });
  assert.deepEqual(run("Web/src/a.ts", text)["Web|inner-html"], 3);
  assert.deepEqual(run("desktop/test/unit/a.test.ts", text), {});
  assert.deepEqual(run("Web/src/a.ts", "const x = retrieval(1); medieval(2);\n"), {});
});

test("renderer-wiring: F2 rules (tab address, chat header views, composer bar view)", () => {
  const app = `${R}App.tsx`;
  assert.deepEqual(keysAfter("renderer-wiring", app, without(["url: browserTabAddress(tab) ?? tab.url", "url: tab.url"])), ["browser-tab-address"]);
  assert.deepEqual(keysAfter("renderer-wiring", app, (t) => t.replace(/(tabActions=\{browserTabActions\(browserPlugins\(view\.plugins\),\s*)browserTabAddress\(/, "$1(")), ["browser-tab-address"]);
  assert.deepEqual(keysAfter("renderer-wiring", app, without(["views={view.plugins?.chatHeaderViews ?? []}", "views={[]}"])), ["chat-header-views"]);
  assert.deepEqual(keysAfter("renderer-wiring", app, without(["useComposerBarView(view.plugins, bot && !web ? bot : null)", "useComposerBarView(view.plugins, bot)"])), ["composer-bar-view"]);
  assert.deepEqual(keysAfter("renderer-wiring", app, append("const old = composerBarFor(view);")), ["composer-bar-view"]);
  assert.deepEqual(keysAfter("renderer-wiring", app, append("// composerBarFor( was removed")), []);
});

test("renderer-wiring / app-wiring: the app page may move into renderer/app/ and main.ts into main/commands/", () => {
  // The whole of App.tsx (main.ts) is copied to a neighbour and the original emptied: every check must still find its code.
  const moved = (from, to) => baseFiles.map((f) => (f.path === from ? { ...f, text: "export {};\n" } : f)).concat([{ path: to, text: baseFiles.find((f) => f.path === from).text }]);
  for (const id of ["renderer-wiring", "app-wiring"]) {
    const files = moved(`${R}App.tsx`, `${R}app/Everything.tsx`);
    assert.deepEqual(runRules([byId(id)], files, ctx)[id].violations.map((v) => v.message), [], id);
  }
  const mainMoved = moved(M, "desktop/src/main/commands/links.ts");
  assert.deepEqual(runRules([byId("app-wiring")], mainMoved, ctx)["app-wiring"].violations.map((v) => v.message), []);
  // ...and with the code gone from the whole group, they fail.
  const gone = baseFiles.map((f) => (f.path === `${R}App.tsx` || f.path.startsWith(`${R}app/`) ? { ...f, text: "export {};\n" } : f));
  const keys = Object.keys(runRules([byId("renderer-wiring"), byId("app-wiring")], gone, ctx)["renderer-wiring"].counts);
  assert.ok(["discuss-wiring", "bot-settings-relay", "column-order", "browser-tab-address", "chat-header-views", "composer-bar-view"].every((k) => keys.includes(k)), keys.join(","));
});

test("bot-set-accessor: setters fail, including the former settings.ts exception", () => {
  const rule = byId("bot-set-accessor");
  const settings = "desktop/src/core/bot/settings.ts";
  const run = (list) => runRules([rule], list, ctx)["bot-set-accessor"];
  assert.deepEqual(run(baseFiles.filter((f) => f.path.startsWith("desktop/src/core/bot/"))).violations, []);
  const bad = (path, text) => run([{ path: "desktop/src/core/bot/a.ts", text: "export class A {}\n" }, { path, text }]);
  assert.deepEqual(bad("desktop/src/core/bot/head.ts", "class H {\n  private set busy(v: boolean) { this.host.busy = v; }\n}\n").violations.map((v) => `${v.file}:${v.line}`), ["desktop/src/core/bot/head.ts:2"]);
  assert.deepEqual(bad(settings, "class S {\n  set switching(v: boolean) {}\n}\n").violations.map((v) => `${v.file}:${v.line}`), [`${settings}:2`]);
  // getters, comments and other folders are fine
  assert.deepEqual(bad("desktop/src/core/bot/b.ts", "class B {\n  get x() { return 1; }\n  // set y(v) {}\n  settle(v: number) {}\n}\n").violations, []);
  assert.deepEqual(run([{ path: "desktop/src/core/bot/a.ts", text: "" }, { path: "desktop/src/core/agent/x.ts", text: "class X { set a(v) {} }\n" }]).violations, []);
});

test("pending findings are reported by the runner and never fail the check", () => {
  const rule = byId("renderer-wiring");
  const files = baseFiles.map((f) => (f.path === `${R}chat-frame/ChatFrame.tsx` ? { ...f, text: f.text.replace("chatStyle: chatStyleSetting(current.settings)", "chatStyle: null") } : f));
  const res = runRules([rule], files, ctx)["renderer-wiring"];
  assert.deepEqual(res.pending.map((p) => [p.key, p.card]), [["chat-style-wired", "F4"]]);
  assert.deepEqual(res.counts, {});
});
