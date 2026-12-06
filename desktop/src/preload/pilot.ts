import { contextBridge, ipcRenderer } from "electron";
import { PILOT_POST, PILOT_CONNECT, PILOT_EVENT, PILOT_MACHINES, PILOT_RELOAD_UI, PILOT_RESTART_APP, PILOT_RESTART_CORE } from "../contract/pilot-wire";
import type { PilotBridge } from "../contract/pilot";

if (process.isMainFrame) {
  const bridge: PilotBridge = {
    post: (input, machineId) => ipcRenderer.invoke(PILOT_POST, { machineId, input }),
    connect: (machineId) => ipcRenderer.invoke(PILOT_CONNECT, { machineId }),
    machines: () => ipcRenderer.invoke(PILOT_MACHINES),
    pilotReloadUi: () => ipcRenderer.invoke(PILOT_RELOAD_UI),
    pilotRestartCore: () => ipcRenderer.invoke(PILOT_RESTART_CORE),
    pilotRestartApp: () => ipcRenderer.invoke(PILOT_RESTART_APP),
    subscribe(listener) {
      const onEvent = (_event: Electron.IpcRendererEvent, event: Parameters<typeof listener>[0]) => listener(event);
      ipcRenderer.on(PILOT_EVENT, onEvent);
      return () => ipcRenderer.removeListener(PILOT_EVENT, onEvent);
    },
  };
  contextBridge.exposeInMainWorld("pilot", bridge);
}
