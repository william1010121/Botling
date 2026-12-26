// The app page's only bridge: post an envelope, receive envelopes. No ipcRenderer, no Node, no
// event objects (they would expose `sender`). Main validates everything posted here; this file
// stays tiny on purpose so there is little privileged code to get wrong.
import { contextBridge, ipcRenderer, webFrame, webUtils } from "electron";
import {editorBridge} from "./editor-bridge";
import { dispatchPreload } from "./dispatch-resources";
import { chatDiagramPreload } from "./chat-diagram";
import { BROWSER_CHANNEL } from "../browser-wire";

const browserListeners = new Set<(message: unknown) => void>();
if (process.isMainFrame) ipcRenderer.on(BROWSER_CHANNEL, (_event, message: unknown) => { for (const listener of browserListeners) listener(message); });

const listeners = new Set<(message: unknown) => void>();
ipcRenderer.on("botling:message", (_event, message: unknown) => {
  for (const listener of listeners) listener(message);
});

contextBridge.exposeInMainWorld("botling", Object.freeze({
  protocol: 2,
  ...dispatchPreload(process.isMainFrame, process.argv.includes("--botling-editor-shell=1"), globalThis.location?.href ?? "",
    channel => ipcRenderer.invoke(channel)),
  ...chatDiagramPreload(process.isMainFrame, (channel, source) => ipcRenderer.invoke(channel, source)),
  ...(process.isMainFrame ? { shortcuts: Object.freeze({
    /** Settings > Shortcuts is recording a key: main takes the menu's accelerators off meanwhile. */
    suspend: (on: boolean) => ipcRenderer.send('botling:shortcuts:suspend', on === true),
  }) } : {}),
  // The in-app browser pane (browser-wire.ts): main checks every message; child frames never get this.
  ...(process.isMainFrame ? { browser: Object.freeze({
    post: (message: unknown) => ipcRenderer.send(BROWSER_CHANNEL, message),
    subscribe(listener: (message: unknown) => void) {
      if (typeof listener !== "function") throw new TypeError("subscribe takes a function");
      browserListeners.add(listener);
      return () => { browserListeners.delete(listener); };
    },
  }) } : {}),
  // Only main selects the native-editor shell; child frames never receive this bridge.
  // The Storage tab's drop (StorageTab.tsx): the on-disk path of a File dropped from Finder ('' when it has none). Main
  // still checks every path is a file before the core remembers it.
  // The page's zoom (View > Zoom In / Out): ui-zoom.ts keeps the sidebar toggle clear of the native traffic lights, which do not zoom. Read only.
  ...(process.isMainFrame ? { zoomFactor: () => webFrame.getZoomFactor() } : {}),
  ...(process.isMainFrame ? { pathForFile: (file: unknown) => { try { return webUtils.getPathForFile(file as File); } catch { return ""; } } } : {}),
  ...(process.isMainFrame ? { shellStorage: Object.freeze({
    load: (namespace: string) => ipcRenderer.invoke("botling:shellStorage", { op: "load", namespace }),
    save: (namespace: string, json: string | null) => ipcRenderer.invoke("botling:shellStorage", { op: "save", namespace, json }),
  }) } : {}),
  ...(process.isMainFrame&&process.argv.includes("--botling-editor-shell=1")?{editorHost:editorBridge(ipcRenderer,"shell")} : {}),
  platform: process.platform,
  // Startup timing (startup-marks.ts): main takes only the names it lists.
  ...(process.isMainFrame ? { startupMark: (name: string) => ipcRenderer.send("botling:startup-mark", name) } : {}),
  post(envelope: unknown, via?: { plugin: string }) {
    if (via !== undefined) ipcRenderer.send("botling:post", envelope, via);
    else ipcRenderer.send("botling:post", envelope);
  },
  subscribe(listener: (message: unknown) => void) {
    if (typeof listener !== "function") throw new TypeError("subscribe takes a function");
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
}));

// Main adds this argument only for unpackaged fake-agent runs with a verified synthetic data dir.
// Main must independently gate/validate the writer; this capability never grants a core command.
if (process.isMainFrame && process.argv.includes("--botling-test-trace=1")) {
  contextBridge.exposeInMainWorld("__botlingTestTrace", Object.freeze({
    protocol: 1,
    emit(record: unknown) { ipcRenderer.send("botling:test-trace", record); },
  }));
}
