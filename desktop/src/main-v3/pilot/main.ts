import { app, BrowserWindow, ipcMain, protocol } from "electron";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  PILOT_POST, PILOT_CONNECT, PILOT_EVENT, PILOT_MACHINES, isPilotPage, pilotFrameScheme, pilotHtmlScheme, pilotOrigin, pilotPage,
} from "../../contract/pilot-wire";
import { servePilotAttachment } from "./attachments";
import { pilotConnections } from "./connections";
import { allowPilotFrameNavigation, servePilotAsset } from "./frame-assets";
import { allowPilotResource, servePilotHtml } from "./html-render";
import { pilotIpc } from "./ipc";
import { loadPilotMachines } from "./machines";
import { claimPilotProfile, pilotDirs, pilotSocket } from "./paths";
import { pilotRuntime, sidecarSpec, startSidecar, stopSidecar } from "./sidecar";
import { PilotSocket } from "./socket";
import { startSshForward } from "./ssh";

const csp = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "base-uri 'none'", "form-action 'none'",
  "img-src data:", "frame-ancestors 'none'", `frame-src ${pilotFrameScheme}: ${pilotHtmlScheme}:`,
].join("; ");
const assets = new Map([
  [pilotPage, ["index.html", "text/html"]],
  [pilotOrigin + "/index.js", ["index.js", "text/javascript"]],
  [pilotOrigin + "/index.css", ["index.css", "text/css"]],
]);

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
      const sidecar = startSidecar(sidecarSpec(smoke ? { PATH: process.env.PATH } : env, runtime.root, dirs, runtime.node), smoke);
      if (smoke) void sidecar.ready.then((ready) => { if (!ready) app.quit(); });
      return { client, ready: sidecar.ready, stop: () => stopSidecar(sidecar.child) };
    } catch {
      return undefined;
    }
  }, (event) => {
    if (!contents.isDestroyed() && isPilotPage(contents.getURL())) contents.send(PILOT_EVENT, event);
  });
  protocol.handle(pilotFrameScheme, (request) => servePilotAsset(request, pool.get));
  protocol.handle(pilotHtmlScheme, (request) => servePilotHtml(request, pool.get));
  protocol.handle("botling-pilot", async (request) => {
    const asset = request.method === "GET" ? assets.get(request.url) : undefined;
    if (!asset) return servePilotAttachment(request, pool.get);
    const [file, type] = asset;
    const body = await readFile(join(out, "pilot", file));
    return new Response(new Uint8Array(body), {
      headers: { "Content-Type": type, "Content-Security-Policy": csp, "X-Content-Type-Options": "nosniff" },
    });
  });

  const window = new BrowserWindow({
    show: !smoke, title: "Botling Core Pilot", width: 980, height: 760, minWidth: 560, minHeight: 440,
    webPreferences: {
      preload: join(out, "preload", "pilot.cjs"), contextIsolation: true, sandbox: true,
      nodeIntegration: false, navigateOnDragDrop: false, spellcheck: false,
    },
  });
  const contents = window.webContents;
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
    inventory: { machines: [...registry.values()].map(({ id, label }) => ({ id, label })), defaultMachine },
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
  ipcMain.handle(PILOT_POST, ipc.post);
  ipcMain.handle(PILOT_CONNECT, ipc.connect);
  ipcMain.handle(PILOT_MACHINES, ipc.machines);
  app.on("second-instance", () => {
    if (window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });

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
    ipcMain.removeHandler(PILOT_POST);
    ipcMain.removeHandler(PILOT_CONNECT);
    ipcMain.removeHandler(PILOT_MACHINES);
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
  try { await window.loadURL(pilotPage); }
  catch { app.quit(); }
}
