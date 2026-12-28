// A long paste on the Remote v1 page (docs/remote-v1.md), on fixture data, over measure.mjs's harness, in headless
// Chrome at 390×844 (no window): the chip in the composer, the window (also with a shorter viewport, as the keyboard
// leaves it), the sent message, and the too-long warning, in both themes. Needs `npm run build` first.
//
//   node web-remote/measure/paste.mjs <output folder>
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { buildWebRemote } from "../build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../..");
const shots = process.argv[2];
mkdirSync(shots, { recursive: true });
const out = mkdtempSync(join(tmpdir(), "phone-paste-"));
await buildWebRemote({ outdir: join(out, "page") });
await build({ entryPoints: [join(here, "host.ts")], bundle: true, platform: "node", format: "cjs", outfile: join(out, "host.cjs"), logLevel: "error",
  define: { __dirname: JSON.stringify(join(desktop, "test")), __BOTLING_BUILD_VERSION__: '"4.0.0"' } });
const { startHost } = await import(pathToFileURL(join(out, "host.cjs")).href);
// The fixture's engine answers what is not a `/say` in one short line, so the sent message stays on screen.
const host = await startHost(join(out, "page"), { FAKE_CLAUDE_MODE: "resume" });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
await host.send("/say Paste the log here and I will read it.");
await sleep(1_000);

const PASTED = ["2026-12-28T09:14:02.118Z ERROR worker exited with code 1", ...Array.from({ length: 60 }, (_, i) => `    at step ${i + 1} (/Users/me/project/desktop/src/core/server/a-long-module-name.ts:${100 + i}:17)`), "<b>shown as text, not as HTML</b>"].join("\n");
const paste = (page, text) => page.evaluate((text) => {
  const data = new DataTransfer();
  data.setData("text/plain", text);
  document.querySelector(".composer-input").dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
}, text);
const measure = (page) => page.evaluate(() => {
  const box = (selector) => { const r = document.querySelector(selector)?.getBoundingClientRect(); return r ? [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] : null; };
  const body = document.querySelector(".paste-body");
  return { window: box(".paste-window"), chip: box(".composer .paste-chip"), sent: box(".line.role-user .paste-chip"), scrolls: body ? body.scrollHeight > body.clientHeight : null,
    sideways: body ? body.scrollWidth > body.clientWidth : null, page: document.documentElement.scrollWidth };
});

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  for (const scheme of ["light", "dark"]) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "zh-TW", colorScheme: scheme });
    const page = await context.newPage();
    page.on("pageerror", (error) => console.log(`page error: ${error.message}`));
    await page.goto(`http://127.0.0.1:${host.relayPort}/${host.pairFragment()}`);
    await page.click(".pair-btn");
    await page.waitForSelector(".bot", { timeout: 60_000 });
    await page.click(".bot");
    await page.waitForSelector(".line.role-bot");
    await sleep(1_000);
    const shot = async (name) => { await sleep(400); await page.screenshot({ path: join(shots, `${name}-${scheme}.png`) }); console.log(`${name}-${scheme}: ${JSON.stringify(await measure(page))}`); };
    await paste(page, PASTED);
    await page.fill(".composer-input", "這個錯誤是什麼原因？");
    await shot("1-composer-chip");
    await page.click(".composer .paste-chip");
    await shot("2-window");
    // What is left above a phone's keyboard.
    await page.setViewportSize({ width: 390, height: 500 });
    await shot("2b-window-short");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click(".paste-close");
    await page.click(".composer .send");
    await page.waitForSelector(".line.role-user[data-line] .paste-chip", { timeout: 30_000 });
    // The fixture's engine says the message back, which is long: wait for it to end, then bring the sent one into view.
    await page.waitForFunction(() => !document.querySelector(".lines .line.streaming") && document.querySelector(".work")?.hidden !== false, null, { timeout: 90_000 });
    await sleep(1_000);
    await page.evaluate(() => [...document.querySelectorAll(".line.role-user[data-line] .paste-chip")].at(-1).closest(".line").scrollIntoView({ block: "center" }));
    await shot("3-sent-message");
    await page.locator(".line.role-user[data-line] .paste-chip").last().click();
    await shot("3b-sent-window");
    await page.click(".paste-close");
    await paste(page, PASTED.repeat(3));
    await shot("4-too-long");
    await page.click(".paste-remove");
    await context.close();
  }
} finally {
  await browser.close();
  await host.close?.();
  rmSync(out, { recursive: true, force: true });
}
process.exit(0);
