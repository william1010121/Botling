import { contextBridge, ipcRenderer } from "electron";
import { PILOT_POST, PILOT_CONNECT, PILOT_EVENT } from "../contract/pilot-wire";
import type { PilotBridge, PilotEvent } from "../contract/pilot";

if (process.isMainFrame) {
  const bridge: PilotBridge = {
    post: (input) => ipcRenderer.invoke(PILOT_POST, input),
    connect: () => ipcRenderer.invoke(PILOT_CONNECT),
    subscribe(listener) {
      const onEvent = (_event: Electron.IpcRendererEvent, event: PilotEvent) => listener(event);
      ipcRenderer.on(PILOT_EVENT, onEvent);
      return () => ipcRenderer.removeListener(PILOT_EVENT, onEvent);
    },
  };
  contextBridge.exposeInMainWorld("pilot", bridge);
}
