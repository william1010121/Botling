// Searching the chats on the Remote v1 page (docs/remote-v1.md), on made-up data: screenshots at 390×844, 2x, in both
// themes, and how long a result takes and a tap takes to reach a line far back. Headless. Needs `npm run build` first.
//
//   node web-remote/measure/search.mjs [screenshot folder]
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
if (shots) mkdirSync(shots, { recursive: true });
const out = mkdtempSync(join(tmpdir(), "phone-search-"));
await buildWebRemote({ outdir: join(out, "page") });
await build({ entryPoints: [join(here, "search-host.ts")], bundle: true, platform: "node", format: "cjs", outfile: join(out, "host.cjs"), logLevel: "error",
  define: { __dirname: JSON.stringify(join(desktop, "test")), __BOTLING_BUILD_VERSION__: '"4.0.0"' } });
const { startHost } = await import(pathToFileURL(join(out, "host.cjs")).href);
const browser = await chromium.launch({ channel: "chrome", headless: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

for (const scheme of ["light", "dark"]) {
  const host = await startHost(join(out, "page"));
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "zh-TW", colorScheme: scheme });
  const page = await context.newPage();
  page.on("pageerror", (error) => console.log(`page error: ${error.message}`));
  const shot = async (name) => { if (shots) await page.screenshot({ path: join(shots, `${scheme}-${name}.png`) }); };
  await page.goto(`http://127.0.0.1:${host.relayPort}/${host.pairFragment()}`);
  await page.click(".pair-btn");
  await page.waitForSelector(".host-chip .dot.live", { timeout: 30_000 });
  await page.waitForSelector(".bot");
  await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, scheme);
  await sleep(400);
  await shot("0-home");
  let at = Date.now();
  await page.fill(".search-input", "羅勒");
  await page.waitForSelector(".hit", { timeout: 15_000 });
  console.log(`${scheme}: results after ${Date.now() - at} ms (350 ms of it the pause), ${await page.locator(".hit").count()} rows`);
  await sleep(300);
  await shot("1-results");
  at = Date.now();
  await page.locator(".hit", { hasText: "春天" }).click();
  await page.waitForSelector('[data-line="g41"].flash', { timeout: 30_000 });
  console.log(`${scheme}: line 41 of 400 shown ${Date.now() - at} ms after the tap`);
  await sleep(250);
  await shot("2-at-the-line");
  await page.click(".jump");
  await page.waitForSelector('[data-line="g399"]', { timeout: 15_000 });
  await sleep(600);
  await shot("3-back-at-newest-next-bot");
  const next = await page.locator(".next-bot").getAttribute("aria-label");
  await page.click(".next-bot");
  await page.waitForSelector('[data-line="b399"]', { timeout: 15_000 });
  console.log(`${scheme}: ${next} -> ${await page.locator(".chat-head, header").first().textContent()}`);
  await context.close();
  await host.close();
}
await browser.close();
rmSync(out, { recursive: true, force: true });
process.exit(0);
