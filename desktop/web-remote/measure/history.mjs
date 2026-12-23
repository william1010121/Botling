// Older lines on the Remote v1 page (docs/remote-v1.md), on made-up data: a long chat loaded to its start, how far the
// line in view moves at each load (scroll anchoring off, as Safari has none), what stays in the page, and screenshots at
// 390×844, 2x, in both themes. Headless. Needs `npm run build` first.
//
//   node web-remote/measure/history.mjs [screenshot folder]
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium, webkit } from "playwright";
import { existsSync } from "node:fs";
import { buildWebRemote } from "../build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../..");
const shots = process.argv[2];
const TOTAL = 1_200;
if (shots) mkdirSync(shots, { recursive: true });
const out = mkdtempSync(join(tmpdir(), "phone-history-"));
await buildWebRemote({ outdir: join(out, "page") });
await build({ entryPoints: [join(here, "history-host.ts")], bundle: true, platform: "node", format: "cjs", outfile: join(out, "host.cjs"), logLevel: "error",
  define: { __dirname: JSON.stringify(join(desktop, "test")), __BOTLING_BUILD_VERSION__: '"4.0.0"' } });
const { startHost } = await import(pathToFileURL(join(out, "host.cjs")).href);
const host = await startHost(join(out, "page"), TOTAL);
const useWebkit = existsSync(webkit.executablePath());
console.log(`browser: ${useWebkit ? "WebKit" : "Chrome (headless)"}`);
const browser = useWebkit ? await webkit.launch() : await chromium.launch({ channel: "chrome", headless: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function phone(scheme) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-US", colorScheme: scheme });
  const page = await context.newPage();
  page.on("pageerror", (error) => console.log(`page error: ${error.message}`));
  page.on("console", (message) => { if (message.type() === "error") console.log(`page console: ${message.text()}`); });
  await page.goto(`http://127.0.0.1:${host.relayPort}/${host.pairFragment()}`);
  await page.click(".pair-btn");
  await page.waitForSelector(".host-chip .dot.live", { timeout: 30_000 });
  await page.click(".bot");
  await page.waitForSelector(`[data-line="n${TOTAL - 1}"]`, { timeout: 30_000 });
  await page.evaluate(() => { document.querySelector(".main").style.overflowAnchor = "none"; });
  await sleep(800);
  return { context, page };
}
const shot = async (page, name) => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`) }); };
const state = (page) => page.evaluate(() => {
  const lines = [...document.querySelectorAll("[data-line]")];
  return { first: lines[0]?.dataset.line, last: lines.at(-1)?.dataset.line, drawn: lines.length, older: !!document.querySelector(".older, .more"), nodes: document.querySelectorAll("*").length, frames: document.querySelectorAll("iframe").length };
});

/** Scrolls near the top of what is drawn, and follows the first line in view, frame by frame, while more comes in. */
const step = (page, towards) => page.evaluate(async (towards) => {
  const main = document.querySelector(".main");
  main.scrollTop = towards === "up" ? 300 : main.scrollHeight - main.clientHeight - 300;
  const top = main.getBoundingClientRect().top;
  const anchor = [...document.querySelectorAll("[data-line]")].find((el) => el.getBoundingClientRect().bottom > top);
  const id = anchor.dataset.line, at = anchor.getBoundingClientRect().top;
  const edge = () => { const lines = document.querySelectorAll("[data-line]"); return `${lines[0]?.dataset.line}/${lines[lines.length - 1]?.dataset.line}`; };
  const was = edge();
  let worst = 0, changed = 0;
  const start = performance.now();
  await new Promise((resolve) => {
    const frame = () => {
      const now = document.querySelector(`[data-line="${id}"]`);
      // Seen as painted: after the frame's own layout.
      setTimeout(() => {
        if (now?.isConnected) worst = Math.max(worst, Math.abs(now.getBoundingClientRect().top - at));
        if (!changed && edge() !== was) changed = performance.now();
        if ((changed && performance.now() - changed > 500) || performance.now() - start > 3_000) resolve(); else requestAnimationFrame(frame);
      }, 0);
    };
    requestAnimationFrame(frame);
  });
  const end = document.querySelector(`[data-line="${id}"]`);
  return { moved: end ? Math.abs(end.getBoundingClientRect().top - at) : null, worst, changed: !!changed, ms: changed ? Math.round(changed - start) : null };
}, towards);

async function toStart(page, label) {
  const moves = [];
  let most = 0, mostNodes = 0;
  for (let i = 0; i < 80; i++) {
    const before = await state(page);
    if (before.first === "n0" && !before.older) break;
    const result = await step(page, "up");
    if (result.changed) moves.push(result);
    const now = await state(page);
    most = Math.max(most, now.drawn); mostNodes = Math.max(mostNodes, now.nodes);
  }
  const end = await state(page);
  const worst = (key) => Math.max(...moves.map((m) => m[key] ?? Infinity)).toFixed(2);
  console.log(`${label}: up ${moves.length} loads to ${end.first}; line in view moved after each load max ${worst("moved")} px, in any frame max ${worst("worst")} px; per load px ${moves.map((m) => m.moved.toFixed(1)).join(" ")}`);
  console.log(`${label}: most lines in the page ${most}, most elements ${mostNodes}, chart frames now ${end.frames}, older row at start: ${end.older}; load applied after ms median ${[...moves.map((m) => m.ms)].sort((a, b) => a - b)[moves.length >> 1]}`);
}

async function toEnd(page, label) {
  const moves = [];
  for (let i = 0; i < 60 && (await state(page)).last !== `n${TOTAL - 1}`; i++) {
    const result = await step(page, "down");
    if (result.changed) moves.push(result);
  }
  console.log(`${label}: back down ${moves.length} steps to ${(await state(page)).last}; moved max ${Math.max(0, ...moves.map((m) => m.moved ?? Infinity)).toFixed(2)} px`);
}

for (const scheme of ["light", "dark"]) {
  const { context, page } = await phone(scheme);
  await shot(page, `${scheme}-1-newest`);
  await toStart(page, scheme);
  await page.evaluate(() => { document.querySelector(".main").scrollTop = 0; });
  await sleep(600);
  await shot(page, `${scheme}-2-start`);
  // A chart and a picture far back.
  for (const [name, id, ready] of [["3-old-chart", "n41", "iframe"], ["4-old-picture", "n57", "img"]]) {
    await page.evaluate((id) => document.querySelector(`[data-line="${id}"]`).scrollIntoView({ block: "center" }), id);
    const ok = await page.waitForSelector(`[data-line="${id}"] ${ready}`, { timeout: 15_000 }).then(() => true, () => false);
    await sleep(1_500);
    console.log(`${scheme}: ${name} ${id} ${ok ? "drawn" : "NOT drawn"}`);
    await shot(page, `${scheme}-${name}`);
  }
  // Actions, a quote and a selection.
  await page.click('[data-line="n65"] .bubble', { position: { x: 5, y: 5 } });
  await page.evaluate(() => document.querySelector('[data-line="n65"]').scrollIntoView({ block: "center" }));
  await sleep(300);
  await shot(page, `${scheme}-5-actions`);
  await page.click('.line-actions [data-act="quote"]');
  await sleep(300);
  await shot(page, `${scheme}-6-quoted`);
  await page.fill(".composer-input", "");
  await page.evaluate(() => {
    const words = document.querySelector('[data-line="n65"] .bubble');
    const node = document.createTreeWalker(words, NodeFilter.SHOW_TEXT).nextNode();
    const range = document.createRange();
    range.setStart(node, 0); range.setEnd(node, Math.min(18, node.length));
    getSelection().removeAllRanges(); getSelection().addRange(range);
  });
  await sleep(300);
  await shot(page, `${scheme}-7-selection`);
  await page.evaluate(() => getSelection().removeAllRanges());
  await sleep(500);
  await toEnd(page, scheme);
  await context.close();

  // The retry line: a page that fails.
  host.fault.older = true;
  const failing = await phone(scheme);
  await failing.page.evaluate(() => { document.querySelector(".main").scrollTop = 0; });
  await failing.page.waitForSelector(".older-retry", { timeout: 15_000 });
  const before = await state(failing.page);
  await shot(failing.page, `${scheme}-8-retry`);
  host.fault.older = false;
  await failing.page.click(".older-retry");
  await sleep(1_500);
  console.log(`${scheme}: retry: first line ${before.first} -> ${(await state(failing.page)).first}`);
  await failing.context.close();
}
await browser.close();
await host.close();
rmSync(out, { recursive: true, force: true });
process.exit(0);
