// Sandboxed Chromium preview using the chat document and frame size.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { BrowserServer, BrowserType, Page } from "playwright-core";
import { HTML_COLUMN_WIDEST, HTML_MAX_HEIGHT, HTML_PREVIEW_WIDTH, HTML_RESERVED_HEIGHT_MAX } from "../../contract/html-render";
import { contactSheet, measurePreview, previewTabs, type PreviewSheet, type PreviewShot, type PreviewState, type PreviewTab } from "./html-preview-tabs";
import { HTML_RENDER_CSP } from "./html-render";

const url = "http://render.invalid/";
const launchLimit = 10_000;
const renderLimit = 10_000;
// Tab states stop here, inside renderLimit, leaving time to check phones and compose the sheet.
const captureBudget = 6_000;
const shotLimit = 3 * 1024 * 1024;
const shotsLimit = 8 * 1024 * 1024;
const phoneWidth = 360;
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
/** Data files of the previewed page, by the name the page reads them with and the real file on disk. */
export type PreviewFile = { name: string; path: string };

/**
 * The preview's side of `botling.text(name)` (the chat page's, in a shown card): the page is the top frame here, so it asks
 * itself. The files come in through a file input that Chromium fills by path (same host), so their bytes are never sent to it.
 */
const DATA_HOST = `{
  const asked = [];
  let files;
  const answer = ({ id, name }) => postMessage({ type: 'botling-data', id, blob: files.get(name) }, '*');
  addEventListener('message', event => {
    if (event.data?.type !== 'botling-data-request') return;
    if (files) answer(event.data); else asked.push(event.data);
  });
  window.__botlingFiles = list => { files = new Map(list); asked.splice(0).forEach(answer); };
}`;

async function giveData(page: Page, files: readonly PreviewFile[]) {
  // Not Playwright's setInputFiles: over `connect` it sends every byte through the WebSocket (200 MiB takes 20 s).
  const session = await page.context().newCDPSession(page);
  const { result } = await session.send("Runtime.evaluate", { expression: `(() => {
    const element = document.createElement("input");
    element.type = "file";
    element.multiple = true;
    element.hidden = true;
    document.documentElement.append(element);
    return window.__botlingInput = element;
  })()` });
  await session.send("DOM.setFileInputFiles", { files: files.map(file => file.path), objectId: result.objectId! });
  const input = await page.evaluateHandle(() => (window as unknown as { __botlingInput: HTMLInputElement }).__botlingInput);
  await input.evaluate((element, names) => {
    (window as unknown as { __botlingFiles(list: Array<[string, File]>): void })
      .__botlingFiles(names.map((name, index) => [name, element.files![index]!]));
    element.remove();
  }, files.map(file => file.name));
  // What the page does with the bytes (parse, draw) starts in message tasks; let those and a paint run.
  await page.evaluate(() => new Promise<void>(done => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => done())), 100)));
}

export type PreviewDiagnostics = { console: string[]; pageErrors: string[]; blockedRequests: number };
/** Heights are CSS px of the 728px frame (screenshotHeight: the tallest crop); `sheet` is the image itself when tabs are composed. */
export type PreviewCapture = { contentHeight: number; screenshotHeight: number; png: Buffer; states?: PreviewState[]; sheet?: PreviewSheet };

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

type Measurement = Awaited<ReturnType<typeof measurePreview>>;

function frameWarnings(measurement: Measurement, width: number) {
  const warnings = [...measurement.warnings];
  if (measurement.width > width) warnings.push(`Content overflows the ${width}px preview (${measurement.width}px wide).`);
  if (measurement.textOverflow) warnings.push("Text extends past the edge of the frame.");
  if (measurement.clipped) warnings.push("Text may be clipped by a container.");
  return warnings;
}

async function screenshot(chromium: BrowserType, server: BrowserServer, html: string, theme: PreviewTheme,
  diagnostics: PreviewDiagnostics, live: () => boolean, files: readonly PreviewFile[]): Promise<PreviewCapture> {
  const started = Date.now();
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
  if (files.length) await context.addInitScript(DATA_HOST);
  const page = await context.newPage();
  // The author's messages have their own cap, so the tool's warnings never push them out (or the reverse).
  let authored = 0;
  const collect = (text: string) => { if (authored++ < 24) diagnostics.console.push(text.slice(0, 512)); };
  const warn = (text: string) => diagnostics.console.push(`warning: ${text}`);
  page.on("console", message => {
    if (message.type() === "error" || message.type() === "warning") collect(`${message.type()}: ${message.text()}`);
  });
  page.on("pageerror", error => { if (diagnostics.pageErrors.length < 24) diagnostics.pageErrors.push(error.message.slice(0, 512)); });
  if (!live()) throw new Error("Preview scope expired.");
  await page.goto(url, { waitUntil: "load", timeout: renderLimit });
  // Waits for the data reads still out, inside the capture budget; says once when it stops waiting.
  let gaveUp = false;
  const settle = async () => {
    const read = await page.evaluate(async limit => {
      const reading = () => (window as unknown as { botlingReading?(): number }).botlingReading?.();
      for (const end = Date.now() + limit; reading() && Date.now() < end;) await new Promise(next => setTimeout(next, 20));
      return !reading();
    }, Math.max(0, captureBudget - (Date.now() - started)));
    if (read || gaveUp) return;
    gaveUp = true;
    warn("Stopped waiting for a data file read; the image may show the page before its data.");
  };
  // A tab may read its data when opened: wait, then measure what it drew, without clicking again.
  const measure = async (tab?: PreviewTab) => {
    const opened = await measurePreview(page, tab);
    if (!files.length || !tab) return opened;
    await settle();
    return { ...await measurePreview(page), warnings: opened.warnings };
  };
  if (files.length) {
    await giveData(page, files);
    await settle();
  }
  if (!live()) throw new Error("Preview scope expired.");
  const { tabs, total } = await previewTabs(page);
  if (total > tabs.length) warn(`Tab preview capped at ${tabs.length} of ${total} tab states. Heights cover captured states only.`);
  const states: PreviewState[] = [];
  const shots: PreviewShot[] = [];
  let bytes = 0;
  let contentHeight = 0;
  let screenshotHeight = 1;
  let single: Buffer | undefined;
  let stop = "";
  const runs = tabs.length ? tabs : [undefined];
  // Keep the rest of renderLimit for the phone check and the sheet: stop taking states, never lose the ones taken.
  const late = () => Date.now() - started > captureBudget;
  for (const tab of runs) {
    if (!live()) throw new Error("Preview scope expired.");
    if (shots.length && late()) { stop = `the ${captureBudget / 1000} s time budget`; break; }
    const measurement = await measure(tab);
    const { height } = measurement;
    if (!Number.isSafeInteger(height) || height < 0 || height > HTML_MAX_HEIGHT) throw new Error("Preview exceeds height limit.");
    const warnings = frameWarnings(measurement, HTML_PREVIEW_WIDTH);
    if (height > HTML_RESERVED_HEIGHT_MAX) warnings.push(`Only the first ${HTML_RESERVED_HEIGHT_MAX}px are captured.`);
    const crop = Math.max(1, Math.min(height, HTML_RESERVED_HEIGHT_MAX));
    // Crop a fixed viewport. Resizing it before capture can leave Chromium's screenshot on a stale paint.
    if (!live()) throw new Error("Preview scope expired.");
    const png = await page.screenshot({
      animations: "disabled", timeout: renderLimit, clip: { x: 0, y: 0, width: HTML_PREVIEW_WIDTH, height: crop },
    });
    if (png.length > shotLimit) throw new Error("Preview exceeds image size limit.");
    if (!tab) {
      single = png;
      for (const warning of warnings) warn(`${HTML_PREVIEW_WIDTH}px: ${warning}`);
    } else {
      if (bytes + png.length > shotsLimit) { stop = `the ${shotsLimit / 1024 / 1024} MB screenshot budget`; break; }
      bytes += png.length;
      shots.push({ label: tab.label, height: crop, png: png.toString("base64") });
      states.push({ label: tab.label, width: HTML_PREVIEW_WIDTH, contentHeight: height, warnings });
    }
    contentHeight = Math.max(contentHeight, height);
    screenshotHeight = Math.max(screenshotHeight, crop);
  }
  const taken = tabs.length ? shots.length : 1;
  if (stop) warn(`Tab preview stopped at ${stop} after ${taken} of ${total} tab states. Heights cover captured states only.`);
  if (!live()) throw new Error("Preview scope expired.");
  const grown = await svgGrowth(page).catch(() => 1);
  if (grown > 1.1) {
    warn(`An SVG scales its viewBox with the frame: in a ${HTML_COLUMN_WIDEST}px chat column it and its text `
      + `grow ${grown.toFixed(2)}×. Size it in pixels or lay it out with HTML.`);
  }
  // Phones: measure and warn only. Their pixels are not sent; the 728px states already show the content.
  await page.setViewportSize({ width: phoneWidth, height: HTML_RESERVED_HEIGHT_MAX });
  let checked = 0;
  for (const tab of runs.slice(0, taken)) {
    if (!live()) throw new Error("Preview scope expired.");
    if (late()) {
      warn(`The ${phoneWidth}px checks stopped at the ${captureBudget / 1000} s time budget after ${checked} of ${taken} states.`);
      break;
    }
    checked++;
    const measurement = await measure(tab);
    const { height } = measurement;
    if (!Number.isSafeInteger(height) || height < 0) throw new Error("Preview exceeds height limit.");
    const warnings = frameWarnings(measurement, phoneWidth);
    if (height > HTML_MAX_HEIGHT) warnings.push("Content exceeds the chat frame height limit.");
    if (tab) states.push({ label: tab.label, width: phoneWidth, contentHeight: height, warnings });
    else for (const warning of warnings) warn(`${phoneWidth}px: ${warning}`);
  }
  if (single) return { contentHeight, screenshotHeight, png: single };
  if (!live()) throw new Error("Preview scope expired.");
  const blank = await context.newPage();
  if (!live()) throw new Error("Preview scope expired.");
  const { png, sheet } = await contactSheet(blank, shots, HTML_PREVIEW_WIDTH, shotLimit);
  if (sheet.scale < 1) warn(`The tab sheet is scaled to ${sheet.scale}×. Each state's exact height is in states[].contentHeight.`);
  return { contentHeight, screenshotHeight, png, states, sheet };
}

let queue: Promise<unknown> = Promise.resolve();

export function captureHtmlPreview(html: string, theme: PreviewTheme, diagnostics: PreviewDiagnostics,
  live: () => boolean, load = loadRuntime, files: readonly PreviewFile[] = []): Promise<PreviewCapture> {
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
      return await within(screenshot(chromium, server, html, theme, diagnostics, live, files), renderLimit);
    } finally {
      await within(server.close(), exitLimit).catch(() => within(server.kill(), exitLimit));
    }
  });
  queue = result.catch(() => undefined);
  return result;
}
