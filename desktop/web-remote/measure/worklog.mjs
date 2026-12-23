// A reply's and a worker's steps on the Remote v1 page (docs/remote-v1.md), on made-up data: screenshots at 390×844, 2x,
// in both themes, and how far the composer and the line being read move while steps come in. Headless. Needs
// `npm run build` first.
//
//   node web-remote/measure/worklog.mjs [screenshot folder]
import { build } from "esbuild";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium, webkit } from "playwright";
import { buildWebRemote } from "../build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../..");
const shots = process.argv[2];
if (shots) mkdirSync(shots, { recursive: true });
const out = mkdtempSync(join(tmpdir(), "phone-worklog-"));
await buildWebRemote({ outdir: join(out, "page") });
await build({ entryPoints: [join(here, "worklog-host.ts")], bundle: true, platform: "node", format: "cjs", outfile: join(out, "host.cjs"), logLevel: "error",
  define: { __dirname: JSON.stringify(join(desktop, "test")), __BOTLING_BUILD_VERSION__: '"4.0.0"' } });
const { startHost } = await import(pathToFileURL(join(out, "host.cjs")).href);
const useWebkit = existsSync(webkit.executablePath());
console.log(`browser: ${useWebkit ? "WebKit" : "Chrome (headless)"}`);
const browser = useWebkit ? await webkit.launch() : await chromium.launch({ channel: "chrome", headless: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

for (const scheme of ["light", "dark"]) {
  const host = await startHost(join(out, "page"));
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-US", colorScheme: scheme });
  const page = await context.newPage();
  page.on("pageerror", (error) => console.log(`page error: ${error.message}`));
  page.on("console", (message) => { if (message.type() === "error") console.log(`page console: ${message.text()}`); });
  const shot = async (name) => { if (shots) await page.screenshot({ path: join(shots, `${scheme}-${name}.png`) }); };
  await page.goto(`http://127.0.0.1:${host.relayPort}/${host.pairFragment()}`);
  await page.click(".pair-btn");
  await page.waitForSelector(".host-chip .dot.live", { timeout: 30_000 });
  await page.click(".bot");
  await page.waitForSelector('[data-line="r2"] .log-head', { timeout: 30_000 });
  await sleep(500);
  await shot("1-closed");
  await page.click("button.work-text");
  await page.waitForSelector('[data-line="r2"] .log-row.tool', { timeout: 15_000 });
  await sleep(600);
  await shot("2-running");
  const measure = () => page.evaluate(() => {
    const box = document.querySelector('[data-line="r2"] .log-box');
    const rows = [...box.querySelectorAll(".log-row")];
    return { composer: document.querySelector(".composer").getBoundingClientRect().top, question: document.querySelector('[data-line="u2"]').getBoundingClientRect().top,
      rows: rows.length, last: rows.at(-1)?.textContent, atFoot: box.scrollHeight - box.scrollTop - box.clientHeight, height: box.getBoundingClientRect().height };
  });
  const before = await measure();
  for (let i = 0; i < 4; i++) { host.more(); await sleep(3_300); }
  const after = await measure();
  console.log(`${scheme}: while steps came in: rows ${before.rows} -> ${after.rows}, newest "${after.last}", box ${before.height} -> ${after.height} px, from its foot ${after.atFoot} px; composer moved ${Math.abs(after.composer - before.composer).toFixed(2)} px, the message above moved ${Math.abs(after.question - before.question).toFixed(2)} px`);
  // A worker's list inside the reply's: scrolled up, one step opened to read and words selected, over several reads.
  const inner = '[data-line="r2"] .log-box > .log';
  await page.click(`${inner} > .log-head`);
  await page.waitForSelector(`${inner} .log-row.tool`, { timeout: 15_000 });
  await sleep(600);
  await page.evaluate((selector) => {
    const log = document.querySelector(selector), box = log.querySelector(".log-box");
    const row = box.querySelector('[data-step="x3"]');
    row.click();
    getSelection().selectAllChildren(row.querySelector(".log-title"));
    box.scrollTop = 200;
    const outer = document.querySelector('[data-line="r2"] .log-box');
    outer.scrollTop = outer.scrollHeight;
  }, inner);
  await sleep(300);
  const nested = () => page.evaluate((selector) => {
    const box = document.querySelector(`${selector} .log-box`);
    return { top: box.scrollTop, rows: box.querySelectorAll(".log-row").length, all: box.querySelector('[data-step="x3"]').classList.contains("all"), selected: String(getSelection()) };
  }, inner);
  const was = await nested(), placed = await measure();
  const tops = [];
  for (let i = 0; i < 4; i++) { host.more(); await sleep(3_300); tops.push((await nested()).top); }
  const now = await nested(), then = await measure();
  console.log(`${scheme}: nested list over 4 reads: rows ${was.rows} -> ${now.rows}, scroll ${was.top} -> ${tops.join(", ")}; opened step stays open ${now.all}; selection "${now.selected}"; composer moved ${Math.abs(then.composer - placed.composer).toFixed(2)} px, the message above moved ${Math.abs(then.question - placed.question).toFixed(2)} px`);
  await page.click(`${inner} > .log-head`);
  await page.click('[data-line="r2"] .log-more');
  await sleep(800);
  console.log(`${scheme}: after "earlier": ${(await measure()).rows} rows`);
  await page.click("button.work-text");
  await sleep(300);
  console.log(`${scheme}: closed again: ${await page.evaluate(() => document.querySelector('[data-line="r2"] .log-body').hidden)}`);
  await page.click('[data-line="r1"] .log-head');
  await page.waitForSelector('[data-line="r1"] .log-row.tool', { timeout: 15_000 });
  await page.evaluate(() => document.querySelector('[data-line="r1"]').scrollIntoView({ block: "start" }));
  await sleep(400);
  await shot("3-finished");
  console.log(`${scheme}: the page holds input or output of a tool: ${await page.evaluate(() => document.body.textContent.includes("SECRET-"))}`);
  await page.click(".crew > summary");
  await page.click(".crew > .log:nth-of-type(1) > .log-head");
  await page.waitForSelector(".crew .log-row.tool", { timeout: 15_000 });
  await page.evaluate(() => { const main = document.querySelector(".main"); main.scrollTop = main.scrollHeight; });
  await sleep(500);
  await shot("4-worker-running");
  await page.click(".crew > .log:nth-of-type(1) > .log-head");
  // The finished worker is not under the chat: its report is reached through the reply that started it.
  await page.click('[data-line="r1"] .log-box > .log > .log-head');
  await page.waitForSelector('[data-line="r1"] .log-report', { timeout: 15_000 });
  await page.evaluate(() => document.querySelector('[data-line="r1"] .log-report').scrollIntoView({ block: "end" }));
  await sleep(500);
  await shot("5-worker-report");
  await context.close();
  await host.close();
}
await browser.close();
rmSync(out, { recursive: true, force: true });
process.exit(0);
