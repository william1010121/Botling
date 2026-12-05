import { app, BrowserWindow, ipcMain, protocol } from "electron";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PILOT_POST, PILOT_CONNECT, PILOT_EVENT, pilotFrameScheme, pilotOrigin, pilotPage } from "../../contract/pilot-wire";
import { servePilotAttachment } from "./attachments";
import { allowPilotFrameNavigation, servePilotAsset } from "./frame-assets";
import { pilotIpc } from "./ipc";
import { claimPilotProfile, pilotDirs, pilotSocket } from "./paths";
import { sidecarSpec, startSidecar, stopSidecar } from "./sidecar";
import { PilotSocket } from "./socket";

const csp = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "base-uri 'none'", "form-action 'none'",
  "frame-ancestors 'none'", `frame-src ${pilotFrameScheme}:`,
].join("; ");
const assets = new Map([
  [pilotPage, ["index.html", "text/html"]],
  [pilotOrigin + "/index.js", ["index.js", "text/javascript"]],
  [pilotOrigin + "/index.css", ["index.css", "text/css"]],
]);

export async function runPilot() {
  const dirs = pilotDirs(`/tmp/botling-pilot-${process.getuid?.()}`);
  if (!claimPilotProfile(app, dirs.profile)) { app.quit(); return; }
  protocol.registerSchemesAsPrivileged(["botling-pilot", pilotFrameScheme].map((scheme) => ({
    scheme, privileges: { standard: true, secure: true },
  })));
  await app.whenReady();

  const externalState = process.env.BOTLING_CORE_V5_EXTERNAL_STATE;
  let client: PilotSocket | undefined;
  try { client = new PilotSocket(pilotSocket(externalState ?? dirs.state)); }
  catch { client = undefined; }
  protocol.handle(pilotFrameScheme, (request) => servePilotAsset(request, client));
  const out = resolve(__dirname, "..");
  protocol.handle("botling-pilot", async (request) => {
    const asset = request.method === "GET" ? assets.get(request.url) : undefined;
    if (!asset) return servePilotAttachment(request, client);
    const [file, type] = asset;
    const body = await readFile(join(out, "pilot", file));
    return new Response(new Uint8Array(body), {
      headers: { "Content-Type": type, "Content-Security-Policy": csp, "X-Content-Type-Options": "nosniff" },
    });
  });

  const window = new BrowserWindow({
    title: "Botling Core Pilot", width: 980, height: 760, minWidth: 560, minHeight: 440,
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
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  contents.session.setPermissionCheckHandler(() => false);

  const emit: Parameters<PilotSocket["subscribe"]>[0] = (event) => {
    if (!contents.isDestroyed() && contents.getURL() === pilotPage) contents.send(PILOT_EVENT, event);
  };
  const sidecar = client && externalState === undefined
    ? startSidecar(sidecarSpec(process.env, resolve(out, "..", "..", "core-v5"), dirs))
    : undefined;
  const ipc = pilotIpc(contents.id, client ?? { post: async () => ({ ok: false, status: 503 }) }, () => {
    void (sidecar?.ready ?? Promise.resolve(true)).then((ready) => {
      if (ready && client) client.subscribe(emit);
      else emit({ type: "offline" });
    });
  });
  ipcMain.handle(PILOT_POST, ipc.post);
  ipcMain.handle(PILOT_CONNECT, ipc.connect);
  app.on("second-instance", () => {
    if (window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });

  let stopping = false;
  let quitting = false;
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    if (stopping) return;
    stopping = true;
    client?.close();
    ipcMain.removeHandler(PILOT_POST);
    ipcMain.removeHandler(PILOT_CONNECT);
    void (sidecar ? stopSidecar(sidecar.child) : Promise.resolve()).finally(() => {
      quitting = true;
      app.quit();
    });
  });
  app.on("window-all-closed", () => app.quit());
  await window.loadURL(pilotPage);
}
