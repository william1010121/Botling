import { contextBridge, ipcRenderer } from "electron";
import { PILOT_POST, PILOT_CONNECT, PILOT_EVENT, PILOT_MACHINES } from "../contract/pilot-wire";
import type { PilotBridge } from "../contract/pilot";

if (process.isMainFrame) {
  const bridge: PilotBridge = {
    post: (input, machineId) => ipcRenderer.invoke(PILOT_POST, { machineId, input }),
    connect: (machineId) => ipcRenderer.invoke(PILOT_CONNECT, { machineId }),
    machines: () => ipcRenderer.invoke(PILOT_MACHINES),
    subscribe(listener) {
      const onEvent = (_event: Electron.IpcRendererEvent, event: Parameters<typeof listener>[0]) => listener(event);
      ipcRenderer.on(PILOT_EVENT, onEvent);
      return () => ipcRenderer.removeListener(PILOT_EVENT, onEvent);
    },
  };
  contextBridge.exposeInMainWorld("pilot", bridge);
}
