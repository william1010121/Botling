// Main-process wiring that tests used to assert by reading main.ts as text (T2a/T2b "Move to lint"). Precise text matches on
// comment-stripped source, keyed by check name. Startup registration checks use top-level AST statements.
import { fileAt, lineOf, makeResult, matching, stripComments } from "../lib.mjs";
import { syntaxOf } from "./hub-members.mjs";

const M = "desktop/src/main/main.ts";
const STARTUP = "desktop/src/main/startup.ts";
const V3 = "desktop/src/main-v3/main.ts";
const BROWSER_HOST = "desktop/src/main/browser-host.ts";

// Checks reported but not failing while another card moves the code they read: { key: "<card>" }. Empty: card F3 (commands out of
// main.ts) is merged and every check here holds on the merged tree, so they fail like the rest.
const PENDING = {};

function checkStartupWiring(main, fail) {
  const { source } = syntaxOf(main);
  const statements = source.statements.map((statement) => stripComments(statement.getText(source)));
  const ready = statements.findIndex((statement) => /^app\.whenReady\(\)\.then\(runStartup\(startupPlan\(/.test(statement));
  if (ready === -1) return; // settings-after-core-start already reports the missing ready handler.

  const beforeReady = statements.slice(0, ready);
  const registrations = [
    [/^if\s*\(!shotMode\s*&&\s*!app\.requestSingleInstanceLock\(\{\s*dataDir\s*\}\)\)/, "the single-instance lock"],
    [/^registerChatDiagramIpc\(/, "chat diagram IPC"],
    [/^installShellStorageIpc\(/, "shell storage IPC"],
    [/^app\.on\("web-contents-created",/, "the web contents guard"],
  ];
  for (const [pattern, name] of registrations) {
    if (!beforeReady.some((statement) => pattern.test(statement))) fail("startup-before-ready", M, 1, name + " must register before app.whenReady()");
  }
  const schemes = beforeReady.find((statement) => /^protocol\.registerSchemesAsPrivileged\(/.test(statement));
  if (!schemes) fail("startup-before-ready", M, 1, "protocol schemes must register before app.whenReady()");
  else if (!/\{\s*scheme:\s*"app",\s*privileges:\s*\{[^{}]*\bsecure:\s*true\b/.test(schemes)) {
    fail("startup-secure-scheme", M, 1, "the app protocol scheme must be secure");
  }

  const handler = statements[ready];
  const inputs = [
    [/\bsession(?:\s*:\s*session)?\s*,/, "Electron's session"],
    [/\bhardenSession(?:\s*:\s*(?:hardenSession|createSessionHardener\(ownedContents,\s*permissionAllowed,\s*note\)))?\s*,/, "the session hardener"],
    [/\bserveApp(?:\s*:\s*serveApp)?\s*,/, "the app protocol handler"],
    [/\bstartShot:\s*shotMode\s*\?\s*startShot\s*:\s*undefined\s*,/, "the shot-mode callback"],
    [/\bserverDataDir:\s*shotMode\s*\?\s*undefined\s*:\s*core\.paths\.serverDir\s*,/, "the core's server data directory outside shot mode"],
    [/\bcore(?:\s*:\s*core)?\s*,/, "the core client"],
    [/\bregisterActivate:\s*\(\)\s*=>\s*\{\s*app\.on\("activate",\s*\(\)\s*=>\s*\{\s*if\s*\(!mainWindow\)\s*createWindow\(\);\s*\}\);?\s*\}/, "the activate callback guarded by mainWindow"],
    [/\bassign:\s*\((\w+)\)\s*=>\s*\{\s*traceWriter\s*=\s*\1\s*;\s*\}/, "the trace writer assignment"],
  ];
  for (const [pattern, name] of inputs) {
    if (!pattern.test(handler)) fail("startup-plan-input", M, 1, "the startup plan must receive " + name);
  }
}

export default {
  id: "main-wiring",
  description: "main.ts: hidden app before ready, settings after core.start, paint chain, traffic lights, hardenSession owner, show:false; main-v3 stays Electron-free",
  granular: true,
  run(files) {
    const r = makeResult();
    const fail = r.router(PENDING);
    const main = fileAt(files, M);
    const startup = fileAt(files, STARTUP);
    if (!startup) fail("anchor", STARTUP, 1, "the main startup plan is missing");
    const startupText = startup ? stripComments(startup.text) : "";
    if (!main) {
      fail("anchor", M, 1, `${M} is gone; update this rule to the new place of the code it guards`);
    } else {
      const text = stripComments(main.text);
      const lacks = (key, re, message) => {
        if (!re.test(text)) fail(key, M, 1, message);
      };

      // The hidden activation policy is installed before the app is ready (and so before any window).
      const hidden = text.indexOf("configureHiddenApp(app)");
      const ready = text.indexOf("app.whenReady()");
      if (hidden === -1 || ready === -1 || hidden > ready) fail("hidden-app-first", M, 1, "configureHiddenApp(app) must run before app.whenReady()");

      // The saved settings request must run from the attachment callback, when the core can answer.
      const readyAt = text.indexOf("app.whenReady().then(");
      if (!/app\.whenReady\(\)\.then\(runStartup\(startupPlan\(/.test(text) || /settings\.get"|shellSettings\.refresh\(/.test(text.slice(readyAt))) fail("settings-after-core-start", M, 1, "the ready handler must leave the settings request to the attachment callback");
      lacks("settings-after-core-start", /\bonAttached:\s*\(\)\s*=>\s*\{\s*void shellSettings\.refresh\(\)/,
        "the attachment callback must refresh the shell settings");
      lacks("settings-after-core-start", /\bconst shellSettings\s*=\s*createShellSettingsSync\(\(\)\s*=>\s*core\.call\(\{\s*type:\s*"settings\.get"\s*\}\),\s*applyShellSettings\)/,
        'the shell settings sync must send { type: "settings.get" } and apply the shell settings');
      lacks("settings-after-core-start", /if\s*\(event\.event\.type === "settings\.updated"\)\s*shellSettings\.updated\(event\.event\.settings\)/,
        "settings.updated must go through the same shell settings sync as attachment reads");
      if (!startupText.includes("core.start();")) fail("settings-after-core-start", STARTUP, 1, "the startup plan must start the core");

      checkStartupWiring(main, fail);

      // The native chat view paints with the window: on creation and on every change of the look.
      const paint = text.indexOf("function paintBackgrounds");
      const paintBody = paint === -1 ? "" : text.slice(paint, matching(text, text.indexOf("{", paint)) + 1);
      if (!paintBody.includes("window.setBackgroundColor(color)") || !paintBody.includes("syncNativeEditorBackgrounds()")) fail("paint-chain", M, paint === -1 ? 1 : lineOf(main.text, paint), "paintBackgrounds must call window.setBackgroundColor(color) and syncNativeEditorBackgrounds()");
      if (!/nativeTheme\.on\("updated",\s*paintBackgrounds\)/.test(startupText)) fail("paint-chain", STARTUP, 1, 'startup must register nativeTheme.on("updated", paintBackgrounds)');
      const theme = text.indexOf("function applyAppTheme");
      const themeBody = theme === -1 ? "" : text.slice(theme, matching(text, text.indexOf("{", theme)) + 1);
      if (!themeBody.includes("paintBackgrounds()")) fail("paint-chain", M, theme === -1 ? 1 : lineOf(main.text, theme), "applyAppTheme must call paintBackgrounds()");
      lacks("paint-chain", /prepareNativeEditorHost\([^)]*background:\s*\(\)\s*=>\s*windowBackground\(appDark\(\)\)/, "prepareNativeEditorHost must get background:()=>windowBackground(appDark())");

      // macOS traffic lights: hiddenInset on darwin, never a hand-placed position.
      lacks("traffic-light", /titleBarStyle:\s*process\.platform === "darwin" \? "hiddenInset"/, 'the main window needs titleBarStyle: process.platform === "darwin" ? "hiddenInset"');

      // Permission checks use the one ownedContents helper (the app's own contents and the native editor host).
      const harden = startupText.indexOf("function hardenSession");
      const hardenBody = harden === -1 ? "" : startupText.slice(harden, matching(startupText, startupText.indexOf("{", harden)) + 1);
      const owned = hardenBody.match(/owned:\s*ownedContents\(contents\)/g) ?? [];
      if (owned.length !== 2) fail("harden-owned", STARTUP, harden === -1 ? 1 : lineOf(startupText, harden), `hardenSession must pass owned: ownedContents(contents) to permissionAllowed exactly twice (found ${owned.length})`);
      const def = /const ownedContents\s*=[^\n]*/.exec(text)?.[0] ?? "";
      if (!def.includes("appContents.has(") || !def.includes("isNativeEditorHost(")) fail("harden-owned", M, 1, "ownedContents must be defined from appContents.has( and isNativeEditorHost(");

      lacks("harden-owned", /createSessionHardener\(ownedContents,\s*permissionAllowed,\s*note\)/, "main must supply ownedContents to the session hardener");

      lacks("shell-chat-navigation", /if \(details\.url === CHAT_URL \|\| details\.url\.startsWith\(`\$\{CHAT_URL\}\?`\)\) \{\s*allowed = allowShellChatNavigation\(/,
        "the app's chat URL branch must use the shell chat navigation guard");
      lacks("shell-chat-navigation-input", /allowShellChatNavigation\(\{ navigation: details, chatUrl: CHAT_URL, native: hasNativeEditorHost\(contents\), shell: mainFrame \}\)/,
        "the shell chat guard must receive Electron navigation details, the native host flag and the actual shell frame");

      // Every window main makes stays hidden until it is ready to show.
      let windows = 0;
      for (const [path, source] of [[M, text], [STARTUP, startupText]]) {
        for (const m of source.matchAll(/new BrowserWindow\(/g)) {
          windows++;
          const open = m.index + m[0].length - 1;
          const arg = source.slice(open, matching(source, open, "(", ")") + 1);
          if (!/\bshow:\s*false\b/.test(arg)) fail("window-show-false", path, lineOf(source, m.index), "new BrowserWindow without show: false (a window must not appear before it is told to)");
        }
      }
      if (windows === 0) fail("window-show-false", STARTUP, 1, "no new BrowserWindow( found in main or startup; update this rule");
    }

    for (const p of [M, BROWSER_HOST]) {
      const f = fileAt(files, p);
      if (!f) {
        if (p === BROWSER_HOST) fail("anchor", p, 1, `${p} is gone; update this rule`);
        continue;
      }
      const m = /\b(?:trafficLightPosition|setWindowButtonPosition)\b/.exec(stripComments(f.text));
      if (m) fail("traffic-light", p, lineOf(f.text, m.index), "trafficLightPosition / setWindowButtonPosition: use titleBarStyle hiddenInset");
    }

    // The v3 entry never loads the 2.x main, its guard, or an Electron window.
    const v3 = fileAt(files, V3);
    if (!v3) {
      fail("main-v3-electron-free", V3, 1, `${V3} is gone; update this rule`);
    } else {
      const text = stripComments(v3.text);
      const specs = [...text.matchAll(/(?:^|[\n;])\s*(?:import|export)\b[^;"']*?\bfrom\s*["']([^"']+)["']|(?:^|[\n;])\s*import\s*["']([^"']+)["']/g)];
      for (const m of specs) {
        const spec = m[1] ?? m[2];
        if (/^\.\/guard(?:\.[mc]?[jt]s)?$/.test(spec) || /^\.\.\/main\/main(?:\.[mc]?[jt]s)?$/.test(spec)) fail("main-v3-electron-free", V3, lineOf(v3.text, m.index + 1), `static import of ${spec}: main-v3 must not load the 2.x main or its guard`);
      }
      const bw = /\bBrowserWindow\b/.exec(text);
      if (bw) fail("main-v3-electron-free", V3, lineOf(v3.text, bw.index), "BrowserWindow in main-v3/main.ts: botlingd opens no window");
    }
    return r.done();
  },
};
