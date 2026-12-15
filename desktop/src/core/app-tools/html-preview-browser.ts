// Sandboxed Chromium preview using the chat document and frame size.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { BrowserServer, BrowserType, Page } from "playwright-core";
import { HTML_COLUMN_WIDEST, HTML_MAX_HEIGHT, HTML_PREVIEW_WIDTH, HTML_RESERVED_HEIGHT_MAX } from "../../contract/html-render";
import { contactSheet, measurePreview, previewTabs, type PreviewSheet, type PreviewShot, type PreviewState } from "./html-preview-tabs";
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

/** Whether the page is dark now, and each element's opaque background (large ones only) and its own text's color. */
function pageColors(page: Page) {
  return page.evaluate(() => {
    const opaque = (color: string) => !!color && color !== "transparent" && !/^rgba\(.*,\s*0\)$/.test(color);
    const root = document.documentElement.getBoundingClientRect();
    const quarter = root.width * root.height / 4;
    const elements = [document.body, ...Array.from(document.body.querySelectorAll<HTMLElement>("*"))];
    const filled = new Set<Element>();
    const colors = elements.map(element => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      if (opaque(style.backgroundColor)) filled.add(element);
      const background = opaque(style.backgroundColor) && box.width * box.height >= quarter ? style.backgroundColor : "";
      const ownText = Array.from(element.childNodes).some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim());
      // Text on the page itself: no filled box under it, so the theme's page color is behind it.
      let onPage = ownText;
      for (let up: Element | null = element; onPage && up; up = up.parentElement) if (filled.has(up)) onPage = false;
      return { background, text: onPage ? style.color : "" };
    });
    return { dark: matchMedia("(prefers-color-scheme: dark)").matches, colors };
  });
}

/** Colors that stay the same when the theme flips: a fixed page-sized background, or fixed text drawn on the page. */
function fixedColors(before: Awaited<ReturnType<typeof pageColors>>, after: Awaited<ReturnType<typeof pageColors>>) {
  if (before.colors.length !== after.colors.length) return "";
  const fixed = (key: "background" | "text") => before.colors
    .filter((color, index) => color[key] && color[key] === after.colors[index]![key]).map(color => color[key]);
  const backgrounds = fixed("background"), texts = fixed("text");
  if (!backgrounds.length && !texts.length) return "";
  const parts = [
    ...(backgrounds.length ? [`${backgrounds.length} large background(s) (${backgrounds[0]})`] : []),
    ...(texts.length ? [`${texts.length} text color(s) on the page (${texts[0]})`] : []),
  ];
  return `Hard-coded colors look the same in light and dark: ${parts.join(", ")}. Take them from the theme variables (--fg, --fg-2, --surface, --bg) so the card reads in both.`;
}

function frameWarnings(measurement: Measurement, width: number) {
  const warnings = [...measurement.warnings];
  if (measurement.width > width) warnings.push(`Content overflows the ${width}px preview (${measurement.width}px wide).`);
  if (measurement.textOverflow) warnings.push("Text extends past the edge of the frame.");
  if (measurement.clipped) warnings.push("Text may be clipped by a container.");
  return warnings;
}

async function screenshot(chromium: BrowserType, server: BrowserServer, html: string, theme: PreviewTheme,
  diagnostics: PreviewDiagnostics, live: () => boolean, bothThemes: boolean): Promise<PreviewCapture> {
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
    const measurement = await measurePreview(page, tab);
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
  // The other theme: the last state shown again, and the colors that did not change with it.
  if (bothThemes && !late()) {
    if (!live()) throw new Error("Preview scope expired.");
    const before = await pageColors(page);
    const other = before.dark ? "light" : "dark";
    await page.emulateMedia({ colorScheme: other });
    const after = await pageColors(page);
    const fixed = fixedColors(before, after);
    if (fixed) warn(fixed);
    const tab = runs[taken - 1];
    const { height } = await measurePreview(page, tab);
    const crop = Math.max(1, Math.min(Number.isSafeInteger(height) ? height : 1, HTML_RESERVED_HEIGHT_MAX));
    if (!live()) throw new Error("Preview scope expired.");
    const png = await page.screenshot({
      animations: "disabled", timeout: renderLimit, clip: { x: 0, y: 0, width: HTML_PREVIEW_WIDTH, height: crop },
    });
    if (png.length > shotLimit) throw new Error("Preview exceeds image size limit.");
    if (single) {
      shots.push({ label: before.dark ? "dark" : "light", height: screenshotHeight, png: single.toString("base64") });
      single = undefined;
    }
    if (bytes + png.length > shotsLimit) warn(`The ${other} theme is left out of the sheet: it would pass the ${shotsLimit / 1024 / 1024} MB screenshot budget.`);
    else shots.push({ label: tab ? `${tab.label} · ${other}` : other, height: crop, png: png.toString("base64") });
  } else if (bothThemes) warn(`The other light/dark theme was not captured: the ${captureBudget / 1000} s time budget ran out.`);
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
    const measurement = await measurePreview(page, tab);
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

/** `bothThemes`: also shoot the last state in the other light/dark theme (beside the first in one sheet) and warn about colors that did not change. */
export function captureHtmlPreview(html: string, theme: PreviewTheme, diagnostics: PreviewDiagnostics,
  live: () => boolean, load = loadRuntime, options: { bothThemes?: boolean } = {}): Promise<PreviewCapture> {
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
      return await within(screenshot(chromium, server, html, theme, diagnostics, live, options.bothThemes === true), renderLimit);
    } finally {
      await within(server.close(), exitLimit).catch(() => within(server.kill(), exitLimit));
    }
  });
  queue = result.catch(() => undefined);
  return result;
}
