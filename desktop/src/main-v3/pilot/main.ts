import { app, BrowserWindow, ipcMain, Menu, Notification, protocol, screen, shell } from "electron";
import { mkdtempSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  PILOT_POST, PILOT_CONNECT, PILOT_EVENT, PILOT_MACHINES, PILOT_RELOAD_UI, PILOT_RESTART_APP, PILOT_RESTART_CORE,
  PILOT_OPEN_EXTERNAL, PILOT_SHELL_MOUNTED,
  isPilotPage, pilotFrameScheme, pilotHtmlScheme, pilotPage,
} from "../../contract/pilot-wire";
import { servePilotAttachment } from "./attachments";
import { localPilotConnection, pilotConnections } from "./connections";
import { allowPilotFrameNavigation, servePilotAsset } from "./frame-assets";
import { allowPilotResource, servePilotHtml } from "./html-render";
import { pilotIpc } from "./ipc";
import { loadPilotMachines } from "./machines";
import { pilotMenuTemplate } from "./menu";
import { pilotNotificationBody, pilotNotifications } from "./notifications";
import { pilotShellAssets } from "./overrides";
import { claimPilotProfile, pilotDirs, pilotSocket } from "./paths";
import { pilotRuntime, sidecarSpec, startSidecar } from "./sidecar";
import { PilotSocket } from "./socket";
import { startSshForward } from "./ssh";
import { pilotWindowState } from "./window-state";

export async function runPilot({ smoke = false, durable = false } = {}) {
  const env = smoke ? {} : process.env;
  const smokeRoot = smoke ? mkdtempSync("/tmp/botling-pilot-smoke-") : undefined;
  const dataRoot = env.BOTLING_CORE_V5_DATA_DIR ?? (durable
    ? join(app.getPath("appData"), "Botling Core Pilot") : `/tmp/botling-pilot-${process.getuid?.()}`);
  if (!isAbsolute(dataRoot)) throw new Error("Core pilot data directory must be absolute.");
  const dirs = pilotDirs(smokeRoot ?? dataRoot);
  if (!claimPilotProfile(app, dirs.profile)) { app.quit(); return; }
  const { registry, defaultMachine } = loadPilotMachines(dirs.profile, env);
  protocol.registerSchemesAsPrivileged(["botling-pilot", pilotFrameScheme, pilotHtmlScheme].map((scheme) => ({
    scheme, privileges: { standard: true, secure: true },
  })));
  app.commandLine.appendSwitch("force-webrtc-ip-handling-policy", "disable_non_proxied_udp");
  await app.whenReady();

  const out = resolve(__dirname, "..");
  const runtime = pilotRuntime(out, app.isPackaged ? process.resourcesPath : undefined);
  const externalState = env.BOTLING_CORE_V5_EXTERNAL_STATE;
  const assets = pilotShellAssets(join(out, "pilot"), smoke ? undefined : join(dirs.profile, "pilot-overrides"));
  const pool = pilotConnections((machineId) => {
    const entry = registry.get(machineId);
    if (!entry) return;
    try {
      if (entry.target) {
        const forward = startSshForward(dirs.runtime, entry.target);
        return { client: new PilotSocket(forward.socketPath, undefined, forward), stop: forward.close };
      }
      const client = new PilotSocket(pilotSocket(externalState ?? dirs.state));
      if (externalState !== undefined) return { client };
      return localPilotConnection(client, () => {
        const spec = sidecarSpec(smoke ? { PATH: process.env.PATH } : env, runtime.root, {
          state: dirs.state, workspace: dirs.workspace, profile: smoke ? undefined : dirs.profile,
        }, runtime.node);
        const sidecar = startSidecar(spec, smoke);
        if (smoke) void sidecar.ready.then((ready) => { if (!ready) app.quit(); });
        return sidecar;
      });
    } catch {
      return undefined;
    }
  }, (event) => {
    void notifications?.event(event)?.catch(() => {
      process.stderr.write("Core pilot could not refresh desktop notifications.\n");
    });
    if (!contents.isDestroyed() && isPilotPage(contents.getURL())) contents.send(PILOT_EVENT, event);
  });
  protocol.handle(pilotFrameScheme, (request) => servePilotAsset(request, pool.get));
  protocol.handle(pilotHtmlScheme, (request) => servePilotHtml(request, pool.get));
  protocol.handle("botling-pilot", async (request) =>
    await assets.serve(request) ?? servePilotAttachment(request, pool.get));

  const geometry = smoke ? undefined : pilotWindowState(dirs.profile);
  const bounds = geometry?.restore(screen.getPrimaryDisplay().workArea, screen.getAllDisplays().map(({ workArea }) => workArea));
  const window = new BrowserWindow({
    show: !smoke, title: "Botling Core Pilot", ...bounds,
    // Same as the v3 window (src/main/main.ts): the traffic lights sit inside the page's own top bar.
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences: {
      preload: join(out, "preload", "pilot.cjs"), contextIsolation: true, sandbox: true,
      nodeIntegration: false, navigateOnDragDrop: false, spellcheck: false,
    },
  });
  const saveBounds = () => {
    if (!window.isDestroyed()) geometry?.save(window.getNormalBounds());
  };
  window.on("close", saveBounds);
  const activate = () => {
    if (window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    if (!window.isVisible()) window.show();
    window.focus();
  };
  const activeBanners = new Set<Notification>();
  const notifications = !smoke && process.platform === "darwin" ? pilotNotifications({
    post: (input) => pool.get("local")?.post(input) ?? Promise.resolve({ ok: false, status: 503 }),
    setBadge: (label) => app.dock?.setBadge(label),
    isFocused: () => window.isDestroyed() || window.isFocused(),
    show: (notice, onClick) => {
      if (!Notification.isSupported()) return;
      const banner = new Notification({ title: "Botling Core Pilot", body: pilotNotificationBody[notice] });
      activeBanners.add(banner);
      const release = () => activeBanners.delete(banner);
      banner.once("click", () => { if (release()) onClick(); });
      banner.once("close", release);
      banner.once("failed", release);
      banner.show();
    },
    activate,
  }) : undefined;
  const closeNotifications = () => {
    notifications?.close();
    for (const banner of activeBanners) banner.close();
    activeBanners.clear();
  };
  const contents = window.webContents;
  const reload = () => { if (!contents.isDestroyed()) contents.reloadIgnoringCache(); };
  const reloadUi = () => {
    if (contents.isDestroyed()) return;
    assets.refresh();
    assets.watchBoot(reload);
    reload();
  };
  if (!smoke && process.platform === "darwin") {
    Menu.setApplicationMenu(Menu.buildFromTemplate(pilotMenuTemplate(reloadUi)));
  }
  contents.on("render-process-gone", () => assets.bootFailed());
  contents.once("destroyed", assets.shellMounted);
  contents.on("will-frame-navigate", (event) => {
    if (!allowPilotFrameNavigation(contents.mainFrame, event)) event.preventDefault();
  });
  contents.on("will-redirect", (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.session.webRequest.onBeforeRequest(({ url }, callback) => {
    callback({ cancel: !allowPilotResource(url) });
  });
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  contents.session.setPermissionCheckHandler(() => false);

  let smokeExit = 1;
  let smokeTimer: ReturnType<typeof setTimeout> | undefined;
  const ipc = pilotIpc(contents.id, {
    inventory: {
      machines: [...registry.values()].map(({ id, label }) => ({ id, label })), defaultMachine,
      canRestartCore: !smoke && externalState === undefined,
    },
    updates: smoke ? undefined : {
      reloadUi,
      shellMounted: assets.shellMounted,
      shellNotice: assets.shellNotice,
      restartCore: pool.restartLocalSidecar,
      close: pool.close,
      relaunch: () => app.relaunch(),
      exit: (code) => {
        saveBounds();
        closeNotifications();
        app.exit(code);
      },
    },
    shell,
    connect: pool.connect,
    async post(machineId, input) {
      const client = pool.get(machineId);
      if (!client) return { ok: false, status: 503 };
      const result = await client.post(input);
      if (smoke && result.ok && input.type === "plugins") {
        process.stdout.write(`CORE_PILOT_SMOKE ${JSON.stringify(result.value)}\n`);
        smokeExit = 0;
        setImmediate(() => app.quit());
      }
      return result;
    },
  });
  const handlers = {
    [PILOT_OPEN_EXTERNAL]: ipc.openExternal,
    [PILOT_POST]: ipc.post,
    [PILOT_CONNECT]: ipc.connect,
    [PILOT_MACHINES]: ipc.machines,
    [PILOT_SHELL_MOUNTED]: ipc.shellMounted,
    [PILOT_RELOAD_UI]: ipc.reloadUi,
    [PILOT_RESTART_CORE]: ipc.restartCore,
    [PILOT_RESTART_APP]: ipc.restartApp,
  };
  for (const [channel, handle] of Object.entries(handlers)) ipcMain.handle(channel, handle);
  app.on("second-instance", activate);

  let stopping = false;
  let quitting = false;
  const quitOnSignal = () => app.quit();
  process.on("SIGTERM", quitOnSignal);
  process.on("SIGINT", quitOnSignal);
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    if (stopping) return;
    stopping = true;
    closeNotifications();
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
    clearTimeout(smokeTimer);
    void (async () => {
      try {
        await pool.close();
        if (smokeRoot) rmSync(smokeRoot, { recursive: true, force: true });
      } catch {
        smokeExit = 1;
        process.stderr.write("Core pilot could not clean up its connection.\n");
      } finally {
        process.removeListener("SIGTERM", quitOnSignal);
        process.removeListener("SIGINT", quitOnSignal);
        quitting = true;
        if (smoke) app.exit(smokeExit);
        else app.quit();
      }
    })();
  });
  app.on("window-all-closed", () => app.quit());
  if (smoke) {
    smokeTimer = setTimeout(() => app.quit(), 20_000);
    contents.once("render-process-gone", () => app.quit());
  }
  if (notifications && defaultMachine === "local") pool.connect("local");
  assets.watchBoot(reload);
  try { await window.loadURL(pilotPage); }
  catch { assets.initialLoadFailed(() => app.quit()); }
}
