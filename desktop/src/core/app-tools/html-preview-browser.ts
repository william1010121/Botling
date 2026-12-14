// Sandboxed Chromium preview using the chat document and frame size.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { BrowserServer, BrowserType, Page } from "playwright-core";
import { HTML_COLUMN_WIDEST, HTML_MAX_HEIGHT, HTML_PREVIEW_WIDTH, HTML_RESERVED_HEIGHT_MAX } from "../../contract/html-render";
import { contactSheet, maxTabStates, measurePreview, previewTabs, type PreviewShot, type PreviewState } from "./html-preview-tabs";
import { HTML_RENDER_CSP } from "./html-render";

const url = "http://render.invalid/";
const launchLimit = 10_000;
const renderLimit = 10_000;
const exitLimit = 2_000;
const timeout = new Error("HTML preview timed out.");
const systemBrowsers = new Map([
  ["darwin", ["Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser"]
    .map(name => `/Applications/${name}.app/Contents/MacOS/${name}`)],
  ["linux", ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]],
]);

async function within<T>(operation: Promise<T>, ms: number): Promise<T> {
  let rejectDeadline: (reason: Error) => void;
  const deadline = new Promise<never>((_resolve, reject) => {
    rejectDeadline = reject;
  });
  const timer = setTimeout(() => rejectDeadline(timeout), ms);
  try { return await Promise.race([operation, deadline]); }
  finally { clearTimeout(timer); }
}

// Bundles stage the intact package beside the entry directories. Resolve it at runtime so
// packagers and tests can bundle the core without traversing Playwright's optional drivers.
const loadRuntime = () => require(join(__dirname, "../chart-preview-runtime/index.js")) as typeof import("playwright-core");

export type PreviewTheme = "light" | "dark" | "system";
export type PreviewDiagnostics = { console: string[]; pageErrors: string[]; blockedRequests: number };
export type PreviewCapture = { contentHeight: number; screenshotHeight: number; png: Buffer; states?: PreviewState[] };

async function svgGrowth(page: Page): Promise<number> {
  const before = await page.evaluateHandle(() => Array.from(document.querySelectorAll<SVGSVGElement>("svg[viewBox]"))
    .filter(svg => !svg.parentElement?.closest("svg"))
    .map(svg => ({ svg, matrix: svg.getScreenCTM() })));
  await page.setViewportSize({ width: HTML_COLUMN_WIDEST, height: HTML_RESERVED_HEIGHT_MAX });
  return before.evaluate(async measurements => {
    // A viewport resize lets responsive charts redraw before their coordinate scale is measured again.
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    let growth = 1;
    for (const { svg, matrix } of measurements) {
      if (!matrix?.a || !matrix.d || !svg.isConnected) continue;
      const resized = svg.getScreenCTM();
      if (resized) growth = Math.max(growth, Math.min(Math.abs(resized.a / matrix.a), Math.abs(resized.d / matrix.d)));
    }
    return growth;
  });
}

async function screenshot(chromium: BrowserType, server: BrowserServer, html: string, theme: PreviewTheme,
  diagnostics: PreviewDiagnostics, live: () => boolean): Promise<PreviewCapture> {
  const browser = await chromium.connect(server.wsEndpoint(), { timeout: renderLimit });
  const context = await browser.newContext({
    viewport: { width: HTML_PREVIEW_WIDTH, height: HTML_RESERVED_HEIGHT_MAX }, colorScheme: theme === "system" ? null : theme,
    offline: true, serviceWorkers: "block", acceptDownloads: false,
  });
  let served = false;
  await context.route("**/*", async route => {
    const request = route.request();
    if (!served && request.url() === url && request.isNavigationRequest()) {
      served = true;
      await route.fulfill({ body: html, headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "sandbox allow-scripts; " + HTML_RENDER_CSP,
        "X-Content-Type-Options": "nosniff", "X-DNS-Prefetch-Control": "off",
      } });
    } else {
      diagnostics.blockedRequests++;
      await route.abort("blockedbyclient");
    }
  });
  const page = await context.newPage();
  const collect = (list: string[], text: string) => { if (list.length < 24) list.push(text.slice(0, 512)); };
  page.on("console", message => {
    if (message.type() === "error" || message.type() === "warning") {
      collect(diagnostics.console, `${message.type()}: ${message.text()}`);
    }
  });
  page.on("pageerror", error => collect(diagnostics.pageErrors, error.message));
  if (!live()) throw new Error("Preview scope expired.");
  await page.goto(url, { waitUntil: "load", timeout: renderLimit });
  if (!live()) throw new Error("Preview scope expired.");
  const { tabs, capped } = await previewTabs(page);
  if (capped) {
    diagnostics.console.unshift(`warning: Tab preview capped at ${maxTabStates} states. Heights cover captured states only.`);
    if (diagnostics.console.length > 24) diagnostics.console.pop();
  }
  const states: PreviewState[] = [];
  const shots: PreviewShot[] = [];
  const imageLimit = 3 * 1024 * 1024;
  let contentHeight = 0;
  let single: PreviewCapture | undefined;
  for (const width of [HTML_PREVIEW_WIDTH, 360]) {
    if (!live()) throw new Error("Preview scope expired.");
    if (width !== HTML_PREVIEW_WIDTH) await page.setViewportSize({ width, height: HTML_RESERVED_HEIGHT_MAX });
    for (const tab of tabs.length ? tabs.slice(0, maxTabStates) : [undefined]) {
      if (!live()) throw new Error("Preview scope expired.");
      const measurement = await measurePreview(page, tab);
      const { height, textOverflow, clipped } = measurement;
      if (!Number.isSafeInteger(height) || height < 0 || (width === HTML_PREVIEW_WIDTH && height > HTML_MAX_HEIGHT)) {
        throw new Error("Preview exceeds height limit.");
      }
      const warnings: string[] = [];
      if (measurement.width > width) warnings.push(`Content overflows the ${width}px preview (${measurement.width}px wide).`);
      if (textOverflow) warnings.push("Text extends past the edge of the frame.");
      if (clipped) warnings.push("Text may be clipped by a container.");
      const capture = !!tab || width === HTML_PREVIEW_WIDTH;
      if (capture && height > HTML_RESERVED_HEIGHT_MAX) warnings.push(`Only the first ${HTML_RESERVED_HEIGHT_MAX}px are captured.`);
      if (height > HTML_MAX_HEIGHT) warnings.push("Content exceeds the chat frame height limit.");
      if (tab) states.push({ label: tab.label, width, contentHeight: height, warnings });
      for (const warning of warnings) collect(diagnostics.console, `warning: ${tab ? tab.label + " " : ""}${width}px: ${warning}`);
      if (!capture) continue;
      if (width === HTML_PREVIEW_WIDTH) contentHeight = Math.max(contentHeight, height);
      const screenshotHeight = Math.max(1, Math.min(height, HTML_RESERVED_HEIGHT_MAX));
      // Crop a fixed viewport. Resizing it before capture can leave Chromium's screenshot on a stale paint.
      if (!live()) throw new Error("Preview scope expired.");
      const png = await page.screenshot({
        animations: "disabled", timeout: renderLimit, clip: { x: 0, y: 0, width, height: screenshotHeight },
      });
      if (png.length > imageLimit) throw new Error("Preview exceeds image size limit.");
      if (tab) shots.push({ label: tab.label, width, png: png.toString("base64") });
      else single = { contentHeight, screenshotHeight, png };
    }
    if (width === HTML_PREVIEW_WIDTH) {
      if (!live()) throw new Error("Preview scope expired.");
      const grown = await svgGrowth(page).catch(() => 1);
      if (grown > 1.1) {
        collect(diagnostics.console, `warning: An SVG scales its viewBox with the frame: in a ${HTML_COLUMN_WIDEST}px chat column it and its text `
          + `grow ${grown.toFixed(2)}×. Size it in pixels or lay it out with HTML.`);
      }
    }
  }
  if (single) return single;
  if (!live()) throw new Error("Preview scope expired.");
  const blank = await context.newPage();
  if (!live()) throw new Error("Preview scope expired.");
  const sheet = await contactSheet(blank, shots, imageLimit);
  return { contentHeight, states, ...sheet };
}

let queue: Promise<unknown> = Promise.resolve();

export function captureHtmlPreview(html: string, theme: PreviewTheme, diagnostics: PreviewDiagnostics,
  live: () => boolean, load = loadRuntime): Promise<PreviewCapture> {
  const result = queue.then(async () => {
    if (!live()) throw new Error("Preview scope expired.");
    const { chromium, errors } = load();
    const executablePath = process.env.BOTLING_HTML_CHROMIUM ?? systemBrowsers.get(process.platform)?.find(existsSync);
    let server: BrowserServer;
    try {
      server = await chromium.launchServer({
        executablePath, host: "127.0.0.1", headless: true, timeout: launchLimit, chromiumSandbox: true,
        handleSIGTERM: false, handleSIGINT: false, handleSIGHUP: false,
        args: ["--host-resolver-rules=MAP * ~NOTFOUND", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
      });
    } catch (error) {
      if (error instanceof errors.TimeoutError) throw timeout;
      throw new Error("Sandboxed Chromium is unavailable. Install Chrome or configure BOTLING_HTML_CHROMIUM on the Botling host.");
    }
    try {
      return await within(screenshot(chromium, server, html, theme, diagnostics, live), renderLimit);
    } finally {
      await within(server.close(), exitLimit).catch(() => within(server.kill(), exitLimit));
    }
  });
  queue = result.catch(() => undefined);
  return result;
}
