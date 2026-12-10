// The sandboxed Chromium preview from core-v5/src/visuals/preview.ts, using the chat document and frame size.
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, errors, type BrowserServer } from "playwright-core";
import { HTML_MAX_HEIGHT, HTML_RENDER_WIDTH, HTML_RESERVED_HEIGHT_MAX } from "../../contract/html-render";
import { HTML_RENDER_CSP } from "./html-render";

const url = "http://render.invalid/";
const launchLimit = 3_000;
const renderLimit = 3_000;
const exitLimit = 2_000;
const timeout = new Error("HTML preview timed out.");
const systemBrowsers = new Map([
  ["darwin", ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]],
  ["linux", ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]],
]);

async function within<T>(operation: Promise<T>, ms: number, error = timeout): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([operation, delay(ms, undefined, { signal: timer.signal }).then(() => { throw error; })]);
  } finally { timer.abort(); }
}

async function retire(server: BrowserServer, force: boolean) {
  const pid = server.process().pid;
  if (force) await within(server.kill(), exitLimit);
  else await within(server.close(), exitLimit).catch(() => within(server.kill(), exitLimit));
  if (!pid || process.platform === "win32") return;
  const deadline = performance.now() + exitLimit;
  const forceAt = force ? performance.now() : deadline - exitLimit / 2;
  let signalled = false;
  while (true) {
    try {
      process.kill(-pid, 0);
      if (!signalled && performance.now() >= forceAt) {
        process.kill(-pid, "SIGKILL");
        signalled = true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    if (performance.now() >= deadline) throw new Error("Preview process group exit unconfirmed.");
    await delay(20);
  }
}

export type PreviewTheme = "light" | "dark" | "system";
export type PreviewDiagnostics = { console: string[]; pageErrors: string[]; blockedRequests: number };
export type PreviewCapture = { contentHeight: number; screenshotHeight: number; png: Buffer };

async function screenshot(server: BrowserServer, html: string, theme: PreviewTheme,
  diagnostics: PreviewDiagnostics, live: () => boolean): Promise<PreviewCapture> {
  const browser = await chromium.connect(server.wsEndpoint(), { timeout: renderLimit });
  const context = await browser.newContext({
    viewport: { width: HTML_RENDER_WIDTH, height: 1 }, colorScheme: theme === "system" ? null : theme,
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
  const { height, width, textOverflow } = await page.evaluate(async () => {
    await document.fonts.ready;
    // Give ResizeObserver and the first animation-frame callbacks a chance to draw.
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    const root = document.documentElement;
    const body = document.body;
    root.style.backgroundColor = "var(--bg)";
    const bodyEnd = body.getBoundingClientRect().top + scrollY + body.scrollHeight + parseFloat(getComputedStyle(root).paddingBottom);
    const width = Math.max(root.scrollWidth, body.scrollWidth);
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let textOverflow = false;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent?.trim()) continue;
      range.selectNodeContents(node);
      if (Array.from(range.getClientRects()).some(rect => rect.width > innerWidth || rect.right > innerWidth + 1)) {
        textOverflow = true;
        break;
      }
    }
    return { height: Math.ceil(Math.max(root.getBoundingClientRect().height, bodyEnd)), width, textOverflow };
  });
  if (!Number.isSafeInteger(height) || height < 0 || height > HTML_MAX_HEIGHT) throw new Error("Preview exceeds height limit.");
  if (width > HTML_RENDER_WIDTH) collect(diagnostics.console, `warning: Content overflows the ${HTML_RENDER_WIDTH}px frame (${width}px wide).`);
  if (textOverflow) collect(diagnostics.console, "warning: Text extends past the right edge of the frame.");
  if (height > HTML_RESERVED_HEIGHT_MAX) collect(diagnostics.console, `warning: Only the first ${HTML_RESERVED_HEIGHT_MAX}px are captured.`);
  const screenshotHeight = Math.max(1, Math.min(height, HTML_RESERVED_HEIGHT_MAX));
  await page.setViewportSize({ width: HTML_RENDER_WIDTH, height: screenshotHeight });
  const png = await page.screenshot({ animations: "disabled", timeout: renderLimit });
  if (png.length > 3 * 1024 * 1024) throw new Error("Preview exceeds image size limit.");
  return { contentHeight: height, screenshotHeight, png };
}

let running = false;
let retiring: BrowserServer | undefined;

export async function captureHtmlPreview(html: string, theme: PreviewTheme, diagnostics: PreviewDiagnostics,
  live: () => boolean): Promise<PreviewCapture> {
  if (running) throw new Error("HTML preview is busy.");
  running = true;
  let force = true;
  try {
    if (retiring) {
      await retire(retiring, true);
      retiring = undefined;
    }
    if (!live()) throw new Error("Preview scope expired.");
    const executablePath = process.env.BOTLING_HTML_CHROMIUM ?? systemBrowsers.get(process.platform)?.find(existsSync);
    try {
      retiring = await chromium.launchServer({
        executablePath, host: "127.0.0.1", headless: true, timeout: launchLimit, chromiumSandbox: true,
        handleSIGTERM: false, handleSIGINT: false, handleSIGHUP: false,
        args: ["--host-resolver-rules=MAP * ~NOTFOUND", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
      });
    } catch (error) {
      if (error instanceof errors.TimeoutError) throw timeout;
      throw new Error("Sandboxed Chromium is unavailable. Install Chrome or configure BOTLING_HTML_CHROMIUM on the Botling host.");
    }
    if (!live()) throw new Error("Preview scope expired.");
    const result = await within(screenshot(retiring, html, theme, diagnostics, live), renderLimit);
    force = false;
    return result;
  } finally {
    try {
      if (retiring) {
        await retire(retiring, force);
        retiring = undefined;
      }
    } finally { running = false; }
  }
}
