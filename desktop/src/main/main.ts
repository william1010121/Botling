import { htmlDataTarget, isPassingError } from "../contract/html-render";
import { forwardFrameEscape, forwardReportHeight } from "./frame-escape";
import { chatVisualDir, createChatDiagramRenderer, registerChatDiagramIpc } from "./chat-diagram";
import { isInlineVisualUrl } from "../editor-host-wire";
// Electron main: thin. It owns windows, sessions and protocols, checks every IPC message (who sent
// it and what it is), and relays the rest to the core process. It runs no agents and keeps no chat.
import { app, BrowserWindow, Menu, dialog, ipcMain, nativeTheme, protocol, safeStorage, session, net, type WebContents } from "electron";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isRequested as isShotRequested, withProbe } from "../core/component-shot";
import { runShot, SHOT_HTML, SHOT_JS } from "./shot";
import { shotPluginFile, shotWebSpecs } from "../core/shot-plugins";
import { shotWrapperDirs } from "../core/shot-command";
import { setWindowSelfCommands } from "./self-commands";
import { scrubEnvironment } from "./packaged";
import {configureHiddenApp,hidden} from "./hidden-mode";
import { permissionAllowed } from "./permissions";
import { sealWithSafeStorage } from "./safe-seal";
import {attachAnswer,type Attached,nativeEditorNavigation,hasNativeEditorHost,isNativeEditorHost,prepareNativeEditorHost,reloadNativeEditor,syncNativeEditorBackgrounds} from "./editor-host";
import { windowPicture } from "./window-shot";
import {appMenuTemplate} from "./app-menu";
import {bindingsFor} from "../contract/shortcuts";
import { allowInlineVisualNavigation, allowShellChatNavigation, CHAT_CSP, CHAT_FILES, preloadFiles, rendererFiles, rendererResponse } from "./renderer-loading";
import { registerDispatchResources } from "./dispatch-resources";
import { installShellStorageIpc } from "./shell-storage";
import { autoUpdater } from "electron-updater";
import { CHECK_EVERY_MS, REPOSITORY, updateBy, updateChannel, Updater } from "./updates";
import { restartForRelease } from "./release-restart";
import { OldServer, serverWork } from "./old-server";
import { BOTLINGD_VERSION } from "../server/botlingd-setup";
import { shellReportNavigation } from "./report-preview";
import { MARKDOWN_CSP, markdownResponse, markdownStyles } from "./markdown-page";
import { createBrowserHost, type BrowserHost } from "./browser-host";
import { SiteToolStore } from "./site-tools";
import { SITE_TOOLS_GUIDE_TEXT } from "./site-tools-guide";
import { SITE_TOOLS_FOLDER } from "../core/site-tools-guard";
import { BROWSER_CHANNEL, parseBrowserUp } from "../browser-wire";
import { previewResponse } from "../server/content/serve-file";
import { reportNeedsMark, resolveReportTheme, themeHtml, type ReportTheme } from "./report-theme";
import { themeSourceFor, windowBackground, type AppTheme } from "./app-theme";
import { createShellSettingsSync } from "./shell-settings";
import {InputTraceWriter,syntheticTraceContext,acceptTraceIPC} from "./input-trace";
import {TEST_TRACE_ARGUMENT,TEST_TRACE_CHANNEL} from "../test-trace";
import { directoryDefaults } from "./main-environment";
import { StartupMarks } from "../startup-marks";
import { recordSwitchConsole } from "./switch-console";
import { checkReport } from "../core/plugins/check-report";
import { INSPECT_FLAG, inspectReport } from "../core/plugins/inspect-report";
import { ServerClient as CoreClient } from "../main-v3/server-client";
import { readLockHolder } from "../core/store/data-dir-lock";
import { CardPages } from "./card-pages";
import { reportPageScript } from "./ticket-report-page";
import { COMPONENT_CSP, PANEL_CSP, tileNavigation, cardPreviewNavigation, panelReportNavigation } from "./card-page";
import { PAGE_COMPONENT, previewFile } from "../core/preview-url";
import { attachmentLine, attachmentTarget, cardImageToken, deletedProbeResponse, isGoneProbe } from "../contract/attachment-url";
import { PROTOCOL_VERSION, type EventEnvelope, type ResultOf, type UpdateView } from "../contract";
import { createMainCommandTable } from "./commands/registry";
import { createPostHandler } from "./commands/post";
import { createStartupMarkHandler } from "./commands/startup-report";
import { APP_ORIGIN, createAppFrameGuard } from "./commands/origin";
import { createHiddenWindow, createSessionHardener, runStartup, startupPlan } from "./startup";

// Startup milestones (startup-marks.ts), written to <logs>/startup.log once the log folder is known.
const startup = new StartupMarks({ file: null });
startup.mark("process.entry");
configureHiddenApp(app);
const root = resolve(__dirname, "..", ".."); // desktop/ (packaged: Resources/app.asar)
// A packaged build ignores the variables tests steer the app with (src/main/packaged.ts), before anything reads them.
const scrubbed = scrubEnvironment(process.env, app.isPackaged);
if (scrubbed.length) console.warn(`[packaged] ignored ${scrubbed.join(", ")}`);
// `--check-plugin <folder>` (1.x's flag): the plugin check Maintainer runs, then exit; no window, no data folder.
const checkAt = process.argv.indexOf("--check-plugin");
if (checkAt >= 0) {
  // A library copy of a shipped built-in (Maintainer's way to change one) keeps its reserved name.
  const report = checkReport(process.argv[checkAt + 1], "incoming", app.isPackaged ? join(process.resourcesPath, "builtin-plugins") : join(root, "out", "builtin-plugins"));
  // Written synchronously, then exit at once: nothing below (data folder, single-instance lock) runs.
  if (report.stdout) writeSync(1, report.stdout);
  if (report.stderr) writeSync(2, report.stderr);
  process.exit(report.code);
}
// `--inspect-plugins list | <query> [json]` (ADR-006 M2): the Maintainer's read-only questions about the plugin world, then exit.
const inspectAt = process.argv.indexOf(INSPECT_FLAG);
if (inspectAt >= 0) {
  const report = inspectReport(process.argv.slice(inspectAt + 1), {
    cwd: process.cwd(),
    builtIns: app.isPackaged ? join(process.resourcesPath, "builtin-plugins") : join(root, "out", "builtin-plugins"),
    themeCssFile: join(root, "out", "renderer", "styles.css"),
  });
  if (report.stdout) writeSync(1, report.stdout);
  if (report.stderr) writeSync(2, report.stderr);
  process.exit(report.code);
}
/** `--component-shot` (Phase 5a): draw one component and exit; no core, no data folder of the app's. */
const shotMode = isShotRequested(process.argv);
const dataDir = shotMode ? mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "botling-shot-"))
  : resolve(process.env.BOTLING_DATA_DIR || (app.isPackaged ? join(app.getPath("appData"), "Botling 3") : join(root, ".data-v3")));
const installedApp = dirname(dirname(dirname(process.execPath)));
const renderer = rendererFiles(root, app.isPackaged, process.argv);
/** Where the shell and chat page come from (a developer build can name its own folder). */
const rendererDir = renderer.directory;
/** Developer builds serve pages with no-store, so nothing cached is reused. */
const rendererNoStore = renderer.development;
/** The chat's and KaTeX's stylesheets a Markdown result page is drawn with (read on first use). */
const builtinPluginsDir = app.isPackaged ? join(process.resourcesPath, "builtin-plugins") : join(root, "out", "builtin-plugins");
const markdownPageStyles = markdownStyles(rendererDir);
if (renderer.development) console.log(`[renderer] loading ${rendererDir}; Cmd+R reloads the shell, Alt+Cmd+R the chat page`);
// Preloads re-run on each page reload; a developer build dir (--botling-preload-dir) can supply them.
const preloadDir = preloadFiles(root, app.isPackaged, process.argv).directory;
const traceContext=!shotMode?syntheticTraceContext({packaged:app.isPackaged,dataDir,syntheticBase:join(root,".cache/test-data"),env:process.env}):null;
let traceWriter:InputTraceWriter|null=null;
mkdirSync(dataDir, { recursive: true });
const profileDir = join(dataDir,"electron");
// Everything Electron keeps (partitions, caches, logs) lives under the data dir, never the default.
app.setPath("userData", profileDir);
app.setPath("sessionData", profileDir);
app.setPath("crashDumps", join(profileDir, "crashes"));
app.setPath("logs", join(profileDir, "logs"));
if (!shotMode) startup.setFile(join(profileDir, "logs", "startup.log"));
const switchTiming = new StartupMarks({ file: shotMode ? null : join(profileDir, "logs", "switch-perf.log") });
// Tests: safeStorage seals with Chromium's mock keychain instead of the user's login keychain.
if (process.env.BOTLING_MOCK_KEYCHAIN === "1") app.commandLine.appendSwitch("use-mock-keychain");

/** Component pages (Web/src's `componentPage`) the chat page hands over for its sandboxed frames. */
const PAGE_PREFIX = "botling-card://page/";
/** Settings → Appearance → Report pages (kept in step with the core's settings). */
let reportTheme: ReportTheme = "dark";
/** Settings → Appearance → App: drives nativeTheme (every page's prefers-color-scheme) live, no restart. */
function applyAppTheme(setting: AppTheme | null | undefined) {
  const source = themeSourceFor(setting);
  if (nativeTheme.themeSource !== source) { nativeTheme.themeSource = source; paintBackgrounds(); }
}
function applyShellSettings(settings: ResultOf<"settings.get">) {
  applyMenu(settings.shortcuts);
  reportTheme = settings.reportTheme ?? "dark";
  applyAppTheme(settings.appTheme);
}

/** Whether the app is drawn dark now (the setting, or the system's look for "system"). */
function appDark(): boolean { return nativeTheme.shouldUseDarkColors; }
/** Every window's background and every native chat view's, for the current look. */
function paintBackgrounds() {
  const color = windowBackground(appDark());
  for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.setBackgroundColor(color);
  syncNativeEditorBackgrounds();
}

/** Result pages for preview cards (Phase 5c; core/page-preview.ts). */
const PREVIEW_PREFIX = "botling-card://preview/";
/**
 * The reused Web/src chat page, in a frame of the app page, on an origin of its own (Phase 4a): it
 * runs agent markdown and plugins' web parts, so it must not share the app page's origin (which has
 * the bridge). It reaches the app page only with postMessage.
 */
const CHAT_ORIGIN = "botling-chat://chat";
const CHAT_URL = `${CHAT_ORIGIN}/chat.html`;

/** Each app page's CSP. The chat page draws agent text as markdown (raw HTML off) and KaTeX, which
 * needs inline styles; it loads the ccb-latex plugin from a blob: module. Neither page can connect
 * anywhere or frame anything but what is listed. */
const APP_CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data:", "font-src 'self'",
  "frame-src botling-chat: botling-card:", "connect-src 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'",
].join("; ");

/** What the security checks refused or noticed, for tests (read through Playwright's main-process evaluate). */
const audit: string[] = [];
(globalThis as unknown as { __botlingAudit: string[] }).__botlingAudit = audit;
function note(entry: string) {
  audit.push(entry);
  if (audit.length > 500) audit.shift();
  if (process.env.BOTLING_QUIET !== "1") console.warn(`[security] ${entry}`);
}

protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: "botling-card", privileges: { standard: true, secure: true } },
  // Fetch: the chat page reads a chart card's data files from its own origin (CHAT_CSP allows that path only).
  { scheme: "botling-chat", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

if (!shotMode && !app.requestSingleInstanceLock({ dataDir })) {
  app.quit();
}

let mainWindow: BrowserWindow | null = null;
const openingWindows = new WeakMap<BrowserWindow, Promise<boolean>>();
const appContents = new Set<number>();
// The chat diagram worker and its fonts, beside app.asar like the built-in plugins (electron-builder.config.cjs).
const chatVisual = chatVisualDir({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, root });
registerChatDiagramIpc(ipcMain, appContents, `${APP_ORIGIN}/index.html`, createChatDiagramRenderer(chatVisual));

// The application menu's accelerators follow Settings > Shortcuts; rebuilt whenever they change.
let shortcutOverrides: unknown = {};
let menuSignature = "";
let menuSuspended = false;
let suspendTimer: NodeJS.Timeout | undefined;
function applyMenu(overrides: unknown) {
  if (!app.isReady()) { shortcutOverrides = overrides; return; }
  const bindings = bindingsFor(overrides);
  const signature = JSON.stringify([bindings, menuSuspended]);
  shortcutOverrides = overrides;
  if (signature === menuSignature) return;
  menuSignature = signature;
  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenuTemplate(process.platform, { reloadChat: reloadNativeEditor }, bindings, menuSuspended)));
}
const shellSettings = createShellSettingsSync(() => core.call({ type: "settings.get" }), applyShellSettings);
function onCoreEvent(event: EventEnvelope): void {
  if (event.event.type === "settings.updated") shellSettings.updated(event.event.settings);
  broadcast(event);
}
const core = new CoreClient({
  script: join(root, "out", "core", "main.cjs"),
  hostScript: join(root, "out", "host", "host-utility.mjs"),
  ledgerFile: join(dataDir, "core", "children.json"),
  env: coreEnvironment(),
  onEvent: onCoreEvent,
  onAttached: () => {
    void shellSettings.refresh().catch((error) => note(`Saved settings not applied: ${String(error)}`));
    void oldServer.check();
  },
  audit: (entry) => {
    if (entry.startsWith("perf adapter.snap ")) switchTiming.record("adapter.snap", JSON.parse(entry.slice("perf adapter.snap ".length)));
    else note(entry);
  },
  milestone: (name, detail) => startup.mark(name, detail),
  // Another Botling owns this data folder (its core holds core/core.lock): this app is the extra one.
  // It quits rather than run a window on nobody's data; the other one keeps the folder.
  dataDirInUse: () => {
    const holder = readLockHolder(join(dataDir, "core"));
    const from = holder?.app ? ` from ${holder.app}` : "";
    const version = holder?.version ? ` (version ${holder.version})` : "";
    note(`another Botling core owns the data folder (pid ${holder?.pid ?? "?"}${from}${version}); quitting`);
    if (!shotMode && process.env.BOTLING_QUIET !== "1") {
      dialog.showErrorBox("Botling is already running", `Botling is already running${from}${version}, using ${dataDir}.\n\nThis copy will quit without changing anything; use the one that is already open.`);
    }
    app.quit();
  },
  app: async (op): Promise<{ ok: boolean; file?: string; error?: string }> => {
    if (op === "quit") {
      // An install of a developer build (the script outside the app waits for it to quit), or in Botling 3 a quit from
      // macOS that reached botlingd (the same app bundle) and is passed on here (server/shell-bridge.ts answerSystemQuit).
      note("quitting: the core asked (an install, or a quit macOS sent to Botling 3's botlingd)");
      setTimeout(() => app.quit(), 100);
      return { ok: true };
    }
    if (op === "installRelease") return withInstallRequest(async () => {
      // The user picked Install and restart on the update notice in the main bot's chat (botling.dev and core/self-update.ts):
      // download the newer release unless it is already, then restart on it.
      try {
        await downloadRelease();
        if (process.platform === "darwin") restartAfterAnswering();
        else await restartWithContinuation();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: String((error as Error)?.message ?? error).slice(0, 500) };
      }
    });
    // A picture of the main window as it is (no focus change, nothing shown).
    const window = mainWindow;
    if (!window || window.isDestroyed()) return { ok: false, error: "No window." };
    const image = await windowPicture(window.webContents);
    if (image.isEmpty()) return { ok: false, error: "The window drew nothing." };
    const folder = join(dataDir, "core", "self-update", "screenshots");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, `window-${Date.now()}.png`);
    writeFileSync(file, image.toPNG());
    return { ok: true, file };
  },
  seal: (op, text) => sealWithSafeStorage(safeStorage, op, text),
});

// One install request at a time (a release's download and restart).
let installRequestBusy = false;
async function withInstallRequest<T>(action: () => Promise<T>): Promise<T> {
  if (installRequestBusy) throw new Error("Another install is in progress");
  installRequestBusy = true;
  try { return await action(); } finally { installRequestBusy = false; }
}

// A botlingd left running from before an update (old-server.ts): replaced once nothing is at work.
const oldServer = new OldServer({
  window: BOTLINGD_VERSION,
  attached: () => core.attachedBotlingd(),
  busy: () => installRequestBusy,
  work: (version) => serverWork((cmd) => core.ask(cmd), version),
  stop: () => withInstallRequest(async () => { (await core.stopServerForInstall())(); }),
  note,
});

/**
 * Released versions (updates.ts): electron-updater against GitHub Releases, the same on every platform.
 * A development run and a Linux .deb cannot update themselves; they only see that a newer version exists.
 */
const releaseBy = updateBy({ packaged: app.isPackaged, platform: process.platform, appImage: process.env.APPIMAGE });
// electron-updater skips an app that is not packaged and has no app-update.yml: a run from source gets both, so that
// "Check for updates" really looks (it is asked by hand only, and never downloads: updates.ts).
if (releaseBy === "source") {
  const [owner, repo] = REPOSITORY.split("/") as [string, string];
  autoUpdater.forceDevUpdateConfig = true;
  autoUpdater.setFeedURL({ provider: "github", owner, repo, channel: updateChannel(app.getVersion()) });
}
const updatesFile = join(dataDir, "updates.json");
const updater = new Updater({
  current: app.getVersion(),
  channel: updateChannel(app.getVersion()),
  updater: autoUpdater,
  by: releaseBy,
  enabled: async () => ((await core.call({ type: "settings.get" })) as { updateCheck?: boolean }).updateCheck === true,
  load: () => {
    try {
      const value = JSON.parse(readFileSync(updatesFile, "utf8"));
      return typeof value?.checkedAt === "number" ? { checkedAt: value.checkedAt, newer: value.newer ?? null } : null;
    } catch { return null; }
  },
  save: (state) => { try { writeFileSync(updatesFile, JSON.stringify(state)); } catch { /* the next check tries again */ } },
});
/** Downloads the newer release if needed, saves running work, then quits and installs. */
async function downloadRelease() {
  const state = await updater.check(true);
  if (!state.newer) throw new Error("There is no newer release.");
  if (updater.ready !== state.newer.version) await updater.download();
  note(`installing release ${state.newer.version} and restarting`);
}
async function restartWithContinuation() {
  await core.prepareRestart();
  try { await restartForRelease({ platform: process.platform, core, updater }); }
  catch (error) { core.cancelRestart(); throw error; }
}
/** On macOS the restart stops botlingd, which made the ask: it is answered first, so its card does not read a failure. */
function restartAfterAnswering() {
  setTimeout(() => void withInstallRequest(restartWithContinuation).catch((error: unknown) => {
    const why = String((error as Error)?.message ?? error).slice(0, 500);
    note(`release not installed: ${why}`);
    if (process.env.BOTLING_QUIET !== "1") dialog.showErrorBox("Botling was not updated", why);
  }), 500);
}
/**
 * A newer release goes to the main bot's chat as an update notice, in developer mode only (botling.dev and core/self-update.ts, once per version and
 * run); installing it waits for the user's pick there. Everyone else has the sidebar's update entry. Checked at start and every 6 hours, as Settings has it.
 */
function announce(view: UpdateView): UpdateView {
  if (view.enabled && view.newer) {
    core.announceRelease({ version: view.newer.version, name: view.newer.name, url: view.newer.url, current: app.getVersion(), unavailable: view.installError ?? null });
  }
  return view;
}
const checkForRelease = () => { void updater.check(false).then(announce, (error) => note(`update check: ${String(error)}`)); };
/** Tests: the release pages main opened (BOTLING_NO_EXTERNAL=1 opens nothing for real). */
const openedReleases: string[] = [];
(globalThis as unknown as { __botlingOpenedReleases: string[] }).__botlingOpenedReleases = openedReleases;

function coreEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  env.BOTLING_DATA_DIR = join(dataDir, "core");
  // Developer mode's builds (botling.dev and core/self-update.ts): main's pid (the install script waits for it to quit), the
  // data folder the new build opens with, and the bundle this is (macOS app bundles only).
  env.BOTLING_MAIN_PID = String(process.pid);
  // The core adds its own milestone (its bots loaded) to main's startup log.
  if (!shotMode) env.BOTLING_STARTUP_LOG = join(profileDir, "logs", "startup.log");
  env.BOTLING_APP_DATA_DIR = dataDir;
  // Written into the data folder's lock (core/store/data-dir-lock.ts): a second Botling names this one.
  env.BOTLING_APP_VERSION = app.getVersion();
  env.BOTLING_APP_PATH = app.isPackaged ? (installedApp.endsWith(".app") ? installedApp : process.execPath) : root;
  delete env.BOTLING_APP_LOCAL_DATA_DIR;
  if (app.isPackaged && process.platform === "darwin" && installedApp.endsWith(".app")) env.BOTLING_APP_BUNDLE = installedApp;
  else delete env.BOTLING_APP_BUNDLE;
  env.BOTLING_UPDATE_PENDING = "0";
  // Maintainer's component-shot and plugin-check commands (self-commands.ts).
  const dirs = shotWrapperDirs({ dataDir, home: process.env.HOME || homedir(), tmp: tmpdir(), uid: process.getuid?.() });
  setWindowSelfCommands(env, { execPath: process.execPath, appArgs: app.isPackaged ? [] : [root], noFiles: shotMode || !app.hasSingleInstanceLock(), dirs });
  // The plugins shipped with the app (step M11), outside app.asar so bots can read them too.
  env.BOTLING_BUILTIN_PLUGINS ??= app.isPackaged ? join(process.resourcesPath, "builtin-plugins") : join(root, "out", "builtin-plugins");
  // The fake CLIs are development's (a packaged build ships neither and always runs the real ones).
  if (!app.isPackaged) {
    env.BOTLING_FAKE_CLI ??= join(root, "test", "fixtures", "fake-claude.mjs");
    env.BOTLING_FAKE_CODEX ??= join(root, "test", "fixtures", "fake-codex.mjs");
  }
  directoryDefaults(env, process.env.HOME || homedir(), app.isPackaged);
  // The bots reply in the system's language unless settings name one (`AppLanguage.preferred`).
  try { env.BOTLING_LANGUAGES ??= app.getPreferredSystemLanguages().join(","); } catch { /* Intl's locale then */ }
  return env;
}

/** Each app window's in-app browser (browser-host.ts), by its page's contents id. */
const browserHosts = new Map<number, BrowserHost>();
const browserFor = (contents: WebContents) => browserHosts.get(contents.id) ?? null;
/** The browser's site tools (site-tools.ts): `<data>/browser-tools/<id>/`, watched, shared by every window. */
let siteTools: SiteToolStore | null = null;
function siteToolStore(): SiteToolStore {
  if (!siteTools) {
    siteTools = new SiteToolStore({ folder: join(dataDir, SITE_TOOLS_FOLDER), stateFile: join(dataDir, "browser-tools-state.json"), guide: SITE_TOOLS_GUIDE_TEXT, note });
    app.once("will-quit", () => siteTools?.dispose());
  }
  return siteTools;
}
function broadcast(event: EventEnvelope) {
  // A removed bot's browser tabs go with it.
  if (event.event.type === "bot.removed") for (const host of browserHosts.values()) host.closeBot(event.event.botId);
  for (const window of BrowserWindow.getAllWindows()) {
    if (!appContents.has(window.webContents.id) || window.webContents.isDestroyed()) continue;
    window.webContents.send("botling:message", event);
  }
}

/** The app's own pages: its windows' shells, and the native chat view (the main chat) in them. */
const ownedContents = (contents: WebContents | null | undefined) => !!contents && (appContents.has(contents.id) || isNativeEditorHost(contents));
const hardenSession = createSessionHardener(ownedContents, permissionAllowed, note);

// ----------------------------------------------------------------------------------------------
// IPC from the app's renderer

/** Who may talk to main: the app page itself, in one of the app's windows (commands/origin.ts; every IPC below goes through it). */
const fromAppFrame = createAppFrameGuard({ appContents, appOrigin: APP_ORIGIN, note });

// A separate diagnostic channel: renderer arguments cannot grant main persistence authority.
ipcMain.on(TEST_TRACE_CHANNEL,(event,record:unknown)=>acceptTraceIPC(traceWriter,()=>{
  const frame=event.senderFrame;if(!frame)return null;
  return{owned:appContents.has(event.sender.id),isMainFrame:frame===event.sender.mainFrame,
    url:frame.url,contentsId:event.sender.id,processId:frame.processId,routingId:frame.routingId};
},record));
// Settings > Shortcuts is recording a key: the menu's accelerators step aside so the key reaches the page (a minute at most).
ipcMain.on("botling:shortcuts:suspend", (event, on: unknown) => {
  if (!fromAppFrame(event)) return;
  clearTimeout(suspendTimer);
  menuSuspended = on === true;
  if (menuSuspended) suspendTimer = setTimeout(() => { menuSuspended = false; applyMenu(shortcutOverrides); }, 60_000);
  applyMenu(shortcutOverrides);
});
// The in-app browser pane (browser-host.ts): the app page's tab strip and toolbar, and where the page goes.
ipcMain.on(BROWSER_CHANNEL, (event, raw: unknown) => {
  if (!fromAppFrame(event)) return;
  const message = parseBrowserUp(raw);
  if (!message) { note("refused a malformed browser message"); return; }
  browserFor(event.sender)?.receive(message);
});
installShellStorageIpc(ipcMain, dataDir, fromAppFrame);
if (!shotMode) registerDispatchResources(ipcMain, fromAppFrame, () => {
  const win = mainWindow;
  return win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && !win.webContents.isOffscreen()
    ? win.webContents : null;
});

/**
 * Component pages by token: what the chat page built for a component frame (its template, the
 * data, the `ccb` runtime), served once from botling-card://page/<token> under COMPONENT_CSP. The
 * frame is still sandboxed (opaque origin) and reaches nothing; only the app page can add one.
 */
const pages = new CardPages(400);
/** `markdown`: a Markdown file drawn as a report page (markdown-page.ts), served under MARKDOWN_CSP (no scripts at all). */
function addPage(html: string, panel = false, markdown = false, panelId?: string, csp?: string): string {
  // A component shot measures every component page: the probe goes first in its head.
  return `${PAGE_PREFIX}${pages.add(html, panel, markdown, (text) => (shotMode && !panel && !markdown && !csp ? withProbe(text) : text), panelId, csp)}`;
}

/** Tests: the results main opened (BOTLING_NO_EXTERNAL=1 opens nothing for real). */
const openedResults: string[] = [];
(globalThis as unknown as { __botlingOpenedResults: string[] }).__botlingOpenedResults = openedResults;
/** Tests: the files a Storage drag started with (the OS drag itself needs a real pointer). */
const storageDrags: string[] = [];
(globalThis as unknown as { __botlingStorageDrags: string[] }).__botlingStorageDrags = storageDrags;
/** Tests: the files a chat link drag started with. */
const linkDrags: string[] = [];
(globalThis as unknown as { __botlingLinkDrags: string[] }).__botlingLinkDrags = linkDrags;

/** A dropped file, or a staged large paste (`clipboard`), waits in the input box like a picked one. A folder is refused. */
async function droppedFile(botId: string, path: string, clipboard?: true): Promise<Attached> {
  try { if (!statSync(path).isFile()) return false; } catch { return false; }
  const answer = await core.request({ type: "files.add", botId, paths: [path], ...(clipboard ? { clipboard } : {}) });
  return attachAnswer(answer);
}

// The local commands (MAIN_COMMANDS; src/main/commands/): reached only through the origin-checked `botling:post` handler.
const commands = createMainCommandTable({
  core, note, openedResults, openedReleases, storageDrags, linkDrags, updater, announce, withInstallRequest, restartWithContinuation, oldServer,
  browserFor, addPage, markdownStyles: markdownPageStyles, reportTheme: () => reportTheme, appDark, reportPageScript: reportPageScript(builtinPluginsDir),
});
ipcMain.on("botling:startup-mark", createStartupMarkHandler({ appContents, note, mark: (name) => startup.mark(name) }));
ipcMain.on("botling:post", createPostHandler({
  appContents, note, core, commands, shotMode,
  shotWebSpecs: () => shotWebSpecs(builtinPluginsDir),
  milestone: (name, detail) => startup.mark(name, detail),
}));

// ----------------------------------------------------------------------------------------------
// Every web contents: no popups, no navigation away, no <webview>.

app.on("web-contents-created", (_, contents: WebContents) => {
  contents.on("console-message", ({ message, frame }) => {
    if (!message.startsWith("Botling perf ")) return;
    recordSwitchConsole(message, frame, contents.mainFrame, appContents.has(contents.id), isNativeEditorHost(contents),
      (mark, detail) => switchTiming.record(mark, detail), note);
  });
  contents.setWindowOpenHandler(({ url }) => {
    note(`blocked a popup to ${url} from ${contents.getURL()}`);
    return { action: "deny" };
  });
  contents.on("will-attach-webview", (event) => { event.preventDefault(); note("blocked a <webview>"); });
  contents.on("will-frame-navigate", (details) => {
    const nativeRule=nativeEditorNavigation(contents,details);
    if(nativeRule!==null){if(!nativeRule){details.preventDefault();note("blocked native editor navigation");}return;}
    const isApp = appContents.has(contents.id);
    if (details.isMainFrame) {
      if (isApp && !details.url.startsWith(`${APP_ORIGIN}/`)) {
        details.preventDefault();
        note(`blocked top-frame navigation of the app to ${details.url}`);
      } else if (!isApp && !/^https?:/.test(details.url)) {
        details.preventDefault();
        note(`blocked a site navigating to ${details.url}`);
      }
      return;
    }
    if (!isApp) return; // A website's own frames are the website's business.
    // In the app, a frame may show the chat page (only as the app page's own child, put there by
    // it) or a component page (put there by the app page or the chat page). A page that navigates
    // itself (to anything) is refused: it would otherwise take over another page's identity.
    const mainFrame = contents.mainFrame;
    const initiator = details.initiator;
    const chatFrame = (frame: Electron.WebFrameMain | null | undefined) =>
      !!frame && frame.parent === mainFrame && frame.url.startsWith(CHAT_URL);
    const parent = details.frame?.parent ?? null;
    let allowed = false;
    if (details.url === CHAT_URL || details.url.startsWith(`${CHAT_URL}?`)) {
      allowed = allowShellChatNavigation({ navigation: details, chatUrl: CHAT_URL, native: hasNativeEditorHost(contents), shell: mainFrame });
    } else if (isInlineVisualUrl(details.url)) {
      allowed = allowInlineVisualNavigation(chatFrame(parent), parent, initiator);
    } else if (details.url === "about:srcdoc") {
      allowed = panelReportNavigation(details.url, parent ? { url: parent.url, childOfApp: parent.parent === mainFrame } : null,
        !initiator || initiator === parent, token => pages.isTicketPanel(token));
    } else if (details.url.startsWith(PAGE_PREFIX)) {
      allowed = (!initiator || initiator === mainFrame || chatFrame(initiator)) && (parent === mainFrame || chatFrame(parent));
      // A tile a plugin's panel asked for (`ccb.tile`), inside that panel.
      if (!allowed) allowed = tileNavigation(details.url, parent ? { url: parent.url, childOfApp: parent.parent === mainFrame } : null, !initiator || initiator === parent,
        (token) => { const page = pages.get(token); return page ? (page.panel ? "panel" : "component") : null; });
    } else if (details.url.startsWith(PREVIEW_PREFIX)) {
      // A result page: a shell-owned full-page viewer, or a component-owned preview card child.
      // The sandboxed report itself still cannot initiate navigation.
      // The card page sits in the chat page, or in a main tab's panel page (the Note tab's cards).
      allowed = shellReportNavigation(parent, initiator, mainFrame) || cardPreviewNavigation(parent, initiator ?? null, mainFrame, chatFrame,
        (token) => { const page = pages.get(token); return page ? (page.panel ? "panel" : "component") : null; });
    }
    if (!allowed) {
      details.preventDefault();
      note(`blocked a frame navigating to ${details.url} (initiator ${initiator?.url ?? "none"})`);
    }
  });
});

function traceFrameIdentity(frame:{processId:number;routingId:number;frameTreeNodeId:number}|null){
  try{return frame?{processId:frame.processId,routingId:frame.routingId,frameTreeNodeId:frame.frameTreeNodeId}:null;}catch{return null;}
}
function createWindow() {
  const window = createHiddenWindow(BrowserWindow, {
    width: 1120, height: 820, minWidth: 640, minHeight: 480,
    title: "Botling", backgroundColor: windowBackground(appDark()),
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences: {
      preload: join(preloadDir, "preload.cjs"),
      additionalArguments:["--botling-editor-shell=1",...(traceWriter?[TEST_TRACE_ARGUMENT]:[])],
      sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false,
      webSecurity: true, allowRunningInsecureContent: false, navigateOnDragDrop: false, spellcheck: false,
    },
  });
  appContents.add(window.webContents.id);
  const id = window.webContents.id;
  window.on('focus',()=>traceWriter?.observe('native.window.focus',{contentsId:id}));
  window.on('blur',()=>traceWriter?.observe('native.window.blur',{contentsId:id}));
  window.webContents.on('focus',()=>traceWriter?.observe('native.contents.focus',{contentsId:id}));
  window.webContents.on('blur',()=>traceWriter?.observe('native.contents.blur',{contentsId:id}));
  window.webContents.on('did-start-navigation',(details)=>traceWriter?.observe('native.navigation.start',{contentsId:id,url:details.url.slice(0,2048),isMainFrame:details.isMainFrame,frame:traceFrameIdentity(details.frame)}));
  window.webContents.on('did-frame-finish-load',(_event,isMainFrame,processId,routingId)=>traceWriter?.observe('native.frame.loaded',{contentsId:id,isMainFrame,processId,routingId}));
  window.webContents.on('did-finish-load',()=>traceWriter?.observe('native.document.loaded',{contentsId:id}));
  forwardFrameEscape(window.webContents);
  forwardReportHeight(window.webContents);
  browserHosts.set(id, createBrowserHost(window, { note, shortcuts: () => bindingsFor(shortcutOverrides), noExternal: process.env.BOTLING_NO_EXTERNAL === "1", tools: siteToolStore(), ...(process.env.BOTLING_SITE_TOOL_SAVE_DIR ? { saveFolder: process.env.BOTLING_SITE_TOOL_SAVE_DIR } : {}) }));
  window.on("closed", () => { appContents.delete(id); browserHosts.delete(id); if (mainWindow === window) mainWindow = null; });
  window.webContents.once('did-finish-load',()=>startup.mark('window.loaded'));
  // Fired for a hidden window too, once the shell's first frame is drawn.
  const painted=new Promise<void>(resolve=>window.once('ready-to-show',()=>resolve()));
  const ownerReady=window.loadURL(`${APP_ORIGIN}/index.html`);
  const editor=prepareNativeEditorHost(window,root,ownerReady,preloadDir,{onDroppedFile:droppedFile,background:()=>windowBackground(appDark()),note,
    clipboardIncoming:join(core.paths.serverDir,"incoming")});
  const opening=editor.revealWhenReady(hidden,painted);
  // First paint: the window revealed (once the shell has painted; the chat fills in after).
  void opening.then(shown=>{if(shown)startup.mark('window.shown');},()=>{});
  openingWindows.set(window,opening);
  void opening.catch(error=>note(`native editor initialization failed: ${String(error)}`));
  mainWindow = window;
  return window;
}

const NO_SNIFF = { "X-Content-Type-Options": "nosniff" };

/** Whether nothing is at `path` any more (a link to nothing counts as nothing). */
function fileGone(path: string): boolean {
  try { statSync(path); return false; } catch (error) { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }
}

/** A file of the chat origin: the page's own, a plugin's stylesheet (and its fonts), or an attachment or local picture/video the chat names. */
async function chatFile(url: URL, request: Request): Promise<Response | null> {
  const path = url.pathname;
  if (CHAT_FILES.test(path)) {
    const response = await net.fetch(pathToFileURL(join(rendererDir, path)).toString());
    return rendererResponse(response, rendererNoStore, path === "/chat.html" ? CHAT_CSP : undefined);
  }
  // A plugin's stylesheet or a font beside it (only files the core says the plugin ships for its web part).
  const style = /^\/plugin-files\/([a-z0-9][a-z0-9._-]*)\/(.+)$/.exec(path);
  if (style && shotMode) {
    const found = shotPluginFile(builtinPluginsDir, style[1]!, decodeURIComponent(style[2]!));
    if (!found) return null;
    try { return new Response(readFileSync(found.path), { headers: { "Content-Type": found.type, ...NO_SNIFF, "Cache-Control": "no-store" } }); } catch { return null; }
  }
  if (style) {
    const answer = await core.request({ type: "plugins.file", name: style[1]!, path: decodeURIComponent(style[2]!) });
    if (!answer.ok) return null;
    const file = answer.result as ResultOf<"plugins.file">;
    const headers = { "Content-Type": file.type, ...NO_SNIFF, "Cache-Control": "no-store" };
    try { return new Response(readFileSync(file.path), { headers }); } catch { return null; }
  }
  // A component card's picture opened full size (the lightbox): only one some component's data named,
  // by the token its card already loads it with (`botling-card://image/<token>`), never by path.
  const cardToken = cardImageToken(path);
  if (cardToken) {
    const answer = await core.request({ type: "card.image", token: cardToken });
    if (!answer.ok) return null;
    const { path: file, type } = answer.result as { path: string; type: string };
    try {
      return new Response(readFileSync(file), { headers: { "Content-Type": type, "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'", ...NO_SNIFF, "Cache-Control": "no-store" } });
    } catch { return null; }
  }
  // A data file of an html_render card in this chat: the core says which file that attachment's name means now.
  const data = htmlDataTarget(url);
  if (data) {
    const answer = await core.request({ type: "chat.htmlData", ...data });
    // The core was busy or away: the card asks again.
    if (!answer.ok && isPassingError(answer.error.code)) return new Response("Unavailable", { status: 503 });
    const file = answer.ok ? (answer.result as ResultOf<"chat.htmlData">).path : null;
    if (!file) return null;
    try {
      return await previewResponse(file, request, { type: "application/octet-stream", follow: false, csp: "default-src 'none'" });
    } catch { return null; }
  }
  // A file a message (or the input box) in this bot's chat has attached, or a picture or video a line
  // shows by its local path; never any other path.
  const attached = attachmentTarget(path);
  if (attached) {
    const line = attachmentLine(url.searchParams);
    const answer = await core.request({ type: "attachment.file", botId: attached.botId, ref: attached.ref, ...(line ? { line } : {}) });
    if (!answer.ok) return null;
    const { path: file, type } = answer.result as { path: string; type: string };
    // The page asks why a picture or video failed (attachment-url.ts GONE_PROBE): deleted only when the file no longer exists.
    if (isGoneProbe(url.searchParams)) return fileGone(file) ? deletedProbeResponse() : null;
    // Streamed, with byte ranges, so a video plays and seeks as in 1.x.
    try {
      return await previewResponse(file, request, { type, follow: true, csp: "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'" });
    } catch { return null; }
  }
  return null;
}

function serveApp() {
  protocol.handle("app", async (request) => {
    const url = new URL(request.url);
    if (url.host !== "botling") return new Response("Not found", { status: 404 });
    // The component shot's host page (shot mode only).
    if (shotMode && url.pathname === "/shot.html") return new Response(SHOT_HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": APP_CSP.replace("img-src 'self' data:", "img-src 'self' data: blob:") } });
    if (shotMode && url.pathname === "/shot.js") return new Response(SHOT_JS(PROTOCOL_VERSION), { headers: { "Content-Type": "text/javascript; charset=utf-8" } });
    const file = normalize(join(rendererDir, decodeURIComponent(url.pathname)));
    // The chat page and its files are the chat origin's, not the app's.
    if (!file.startsWith(rendererDir + sep) || CHAT_FILES.test(url.pathname)) return new Response("Not found", { status: 404 });
    const response = await net.fetch(pathToFileURL(file).toString());
    return rendererResponse(response, rendererNoStore, file.endsWith(".html") ? APP_CSP : undefined);
  });
  protocol.handle("botling-chat", async (request) => {
    const url = new URL(request.url);
    if (url.host !== "chat") return new Response("Not found", { status: 404 });
    const served = await chatFile(url, request);
    if (!served) return new Response("Not found", { status: 404 });
    return served;
  });
  protocol.handle("botling-card", async (request) => {
    const url = new URL(request.url);
    if (url.host === "preview") {
      // A result page (or a file beside it) for a preview card's frame: only inside an artifacts folder, through symlinks.
      const file = previewFile(request.url);
      if (!file) return new Response("Not found", { status: 404 });
      try {
        // A Markdown result is drawn as the chat draws a reply (markdown-page.ts), never served as text.
        // It takes the look result pages take (Settings → Appearance → Report pages).
        if (/\.(md|markdown)$/i.test(file)) return markdownResponse(file, markdownPageStyles(), request.method, resolveReportTheme(reportTheme, appDark));
        // Settings → Appearance → Report pages: a look other than the app's is asked for with data-theme (report-theme.ts).
        const theme = resolveReportTheme(reportTheme, appDark);
        return await previewResponse(file, request, reportNeedsMark(theme, appDark()) ? { html: (text) => themeHtml(text, theme) } : {});
      } catch {
        return new Response("Not found", { status: 404 });
      }
    }
    if (url.host === "page") {
      const page = pages.get(url.pathname.slice(1));
      if (page === undefined) return new Response("Not found", { status: 404 });
      return new Response(page.html, { headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": page.csp ?? (page.markdown ? MARKDOWN_CSP : page.panel ? PANEL_CSP : COMPONENT_CSP), "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" } });
    }
    if (url.host === "image") {
      // Only a picture some component's data named (the core keeps which, by token).
      const token = url.pathname.slice(1);
      if (!/^[0-9a-f]{40}$/.test(token)) return new Response("Not found", { status: 404 });
      const response = await core.request({ type: "card.image", token });
      if (!response.ok) return new Response("Not found", { status: 404 });
      const { path, type } = response.result as { path: string; type: string };
      try {
        return new Response(readFileSync(path), { headers: { "Content-Type": type, "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'", "X-Content-Type-Options": "nosniff" } });
      } catch {
        return new Response("Not found", { status: 404 });
      }
    }
    return new Response("Not found", { status: 404 });
  });
}

/** A hidden window of the shot's, an app window (its host page talks to main as the app page does). */
function shotWindow(size: { width: number; height: number }): BrowserWindow {
  const window = createHiddenWindow(BrowserWindow, {
    width: size.width, height: size.height, useContentSize: true, paintWhenInitiallyHidden: true, backgroundColor: "#0E0E10",
    // The one window is resized per surface, and the tile page of `--sizes all` is about 3900px tall: not cut to the screen.
    enableLargerThanScreen: true,
    webPreferences: { preload: join(preloadDir, "preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true },
  });
  appContents.add(window.webContents.id);
  const id = window.webContents.id;
  window.on("closed", () => { appContents.delete(id); });
  mainWindow = window;
  return window;
}

function startShot() {
  const giveUp = setTimeout(() => { process.stderr.write("Gave up: drawing took over 3 minutes.\n"); app.exit(3); }, 180_000);
  void runShot(process.argv, shotWindow, (text) => process.stdout.write(text + "\n"), (text) => process.stderr.write(text + "\n"), (theme) => { nativeTheme.themeSource = theme; })
    .then((code) => code, (error) => { process.stderr.write(`It could not draw: ${(error as Error).message}\n`); return 3; })
    .then((code) => {
      clearTimeout(giveUp);
      try { rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Chromium may still write its profile there */ }
      app.exit(code);
    });
}

app.whenReady().then(runStartup(startupPlan(
  {
    markReady: () => startup.mark("app.ready"),
    applyMenu: () => applyMenu(shortcutOverrides),
    nativeTheme,
    paintBackgrounds,
    session,
    hardenSession,
    serveApp,
    startShot: shotMode ? startShot : undefined,
    serverDataDir: shotMode ? undefined : core.paths.serverDir,
  },
  {
    markRecovered: () => startup.mark("recovery.done"),
    registerActivate: () => { app.on("activate", () => { if (!mainWindow) createWindow(); }); },
    markCoreStart: () => startup.mark("core.start"),
    core,
    createWindow,
    scheduleReleaseChecks: () => {
      checkForRelease();
      setInterval(checkForRelease, CHECK_EVERY_MS).unref();
      setInterval(() => void oldServer.check(), 5_000).unref();
    },
  },
  traceContext ? {
    open: () => InputTraceWriter.open(traceContext),
    assign: (writer) => { traceWriter = writer; },
    failed: (error) => note('Synthetic trace disabled: ' + String(error)),
  } : undefined,
)));

app.on("second-instance", () => {
  const window=mainWindow;
  if(hidden||!window)return;
  void (openingWindows.get(window)??Promise.resolve(true)).then(ready=>{
    if(ready&&!window.isDestroyed()){window.show();window.focus();}
  },()=>{});
});

// Closing the window does not stop work: the core keeps running (macOS convention). Quitting does.
app.on("window-all-closed", () => {
  if (shotMode) return;
  if (process.platform !== "darwin" || process.env.BOTLING_QUIT_ON_CLOSE === "1") app.quit();
});

process.on("SIGTERM", () => app.quit());
let stopping = false;
app.on("before-quit", (event) => {
  if (stopping) return;
  stopping = true;
  event.preventDefault();
  // A plain quit keeps in-flight work: checkpoint it first (bounded), then stop. Failure only means no continuation.
  const armed = core.prepareRestart({ onlyIfBusy: true, timeoutMs: 4_000 }).catch((error) => { note(`quit continuation not saved: ${String(error)}`); core.cancelRestart(); });
  void Promise.allSettled([armed.then(() => core.stop())]).then(async () => {
    ipcMain.removeAllListeners(TEST_TRACE_CHANNEL);
    try{await traceWriter?.close();}catch(error){note('Synthetic trace flush failed: '+String(error));}
    app.exit(0);
  });
});

// For tests: which pid the core has.
(globalThis as unknown as { __botlingCorePid: () => number | undefined }).__botlingCorePid = () => core.pid;
(globalThis as unknown as { __botlingWindowPicture: () => Promise<string | null> }).__botlingWindowPicture = async () => {
  const window = mainWindow;
  return window && !window.isDestroyed() ? (await windowPicture(window.webContents)).toDataURL() : null;
};
(globalThis as unknown as { __botlingShotCommand: string | undefined }).__botlingShotCommand = shotMode ? undefined : coreEnvironment().BOTLING_SHOT_COMMAND;
(globalThis as unknown as { __botlingCheckCommand: string | undefined }).__botlingCheckCommand = shotMode ? undefined : coreEnvironment().BOTLING_CHECK_COMMAND;
(globalThis as unknown as { __botlingHostPids: () => number[] }).__botlingHostPids = () => core.hostPids;
(globalThis as unknown as { __botlingPluginGroups: () => number[] }).__botlingPluginGroups = () => core.pluginGroups;
void PROTOCOL_VERSION;
