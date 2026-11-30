// A separate, in-memory Chromium session for the report CLI. Figure data never enters the app window.
import type { PlotlyRenderResult } from "../../builtin-plugins/botling.report/src/lib/plotly-figure";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";

const HOST_URL = "data:text/html;charset=utf-8," + encodeURIComponent(
  `<!doctype html><html lang="zh-Hant"><meta charset="utf-8">
   <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:">
   <body><div id="chart"></div></body></html>`,
);
const SVG_URL = "data:image/svg+xml,";
const TIMEOUT_MS = 15_000;

async function deadline<T>(work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Plotly rendering timed out in Botling")), TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createPlotlyRenderer(
  electron: Pick<typeof import("electron"), "app" | "BrowserWindow" | "session">,
  pluginDir: string,
) {
  let win: Electron.BrowserWindow | undefined;
  const close = () => {
    if (win && !win.isDestroyed()) win.destroy();
    win = undefined;
  };

  return {
    close,
    async render(figureJson: string): Promise<PlotlyRenderResult> {
      if (!win) {
        const plotly = brotliDecompressSync(readFileSync(join(pluginDir, "assets", "plotly.min.js.br"))).toString("utf8");
        await electron.app.whenReady();
        await deadline(async () => {
          const session = electron.session.fromPartition("botling-report-plotly");
          session.webRequest.onBeforeRequest(({ url }, callback) => {
            callback({ cancel: !url.startsWith("data:") && !url.startsWith("blob:") });
          });
          session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
          session.setPermissionCheckHandler(() => false);
          win = new electron.BrowserWindow({
            show: false,
            focusable: false,
            webPreferences: {
              session,
              offscreen: true,
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              backgroundThrottling: false,
            },
          });
          win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
          win.webContents.on("will-frame-navigate", (event) => event.preventDefault());
          await win.loadURL(HOST_URL);
          await win.webContents.executeJavaScript(plotly + "\n;void 0");
        }).catch((error: unknown) => {
          close();
          throw error;
        });
      }

      // Quote the entire JSON string before interpolating it into trusted code. Plotly receives only data.
      if (!win) throw new Error("Plotly renderer is unavailable");
      const contents = win.webContents;
      const dataUrl: unknown = await deadline(() => contents.executeJavaScript(`(async () => {
        const { data, layout } = JSON.parse(${JSON.stringify(figureJson)});
        const chart = document.getElementById("chart");
        try {
          await Plotly.newPlot(chart, data, layout, { staticPlot: true, displayModeBar: false });
          return await Plotly.toImage(chart, { format: "svg", width: layout.width, height: layout.height });
        } catch (error) {
          // Only transport or host failures reject executeJavaScript.
          return { figureError: error instanceof Error ? error.message.slice(0, 1024) : "" };
        } finally {
          Plotly.purge(chart);
          chart.replaceChildren();
        }
      })()`)).catch((error: unknown) => {
        close();
        throw error;
      });
      if (dataUrl && typeof dataUrl === "object" && "figureError" in dataUrl && typeof dataUrl.figureError === "string") {
        return { figureError: dataUrl.figureError };
      }
      if (typeof dataUrl !== "string" || !dataUrl.startsWith(SVG_URL)) {
        close();
        throw new Error("Plotly did not return an SVG");
      }
      return decodeURIComponent(dataUrl.slice(SVG_URL.length));
    },
  };
}
