import type { MenuItemConstructorOptions } from "electron";

export function pilotMenuTemplate(reloadUi: () => void): MenuItemConstructorOptions[] {
  return [
    { role: "appMenu" },
    { role: "editMenu" },
    { label: "View", submenu: [
      { label: "Reload UI", accelerator: "Command+R", click: reloadUi },
      { type: "separator" },
      { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { role: "togglefullscreen" },
    ] },
    { role: "windowMenu" },
  ];
}
