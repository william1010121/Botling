// Coming back to the Remote v1 page, on fixture data (docs/remote-v1.md), headless Chrome at 390×844 with the CPU slowed
// 4×, over proxy.mjs (no window is shown). Needs `npm run build` first. Three runs each, the median is printed.
//
//   node web-remote/measure/return.mjs [open,reopen,recover,idle]   (default: all; about 6 minutes)
// open: the first tap on an unread chat this page never showed. reopen: the page closed and opened again, to the chat's
// lines (a tap counted where the list comes first). recover: the connection gone silent, the page told it is back, to a
// reply written meanwhile. idle: bytes in a minute with the list on screen.
import { build } from "esbuild";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { buildWebRemote } from "../build.mjs";
import { startProxy } from "./proxy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../..");
const want = new Set((process.argv[2] ?? "open,reopen,recover,idle").split(","));
const out = mkdtempSync(join(tmpdir(), "phone-return-"));
await buildWebRemote({ outdir: join(out, "page") });
if (existsSync(join(here, "../sw-build.mjs"))) (await import("../sw-build.mjs")).writeServiceWorker(join(out, "page"));
await build({ entryPoints: [join(here, "host.ts")], bundle: true, platform: "node", format: "cjs", outfile: join(out, "host.cjs"), logLevel: "error",
  define: { __dirname: JSON.stringify(join(desktop, "test")), __BOTLING_BUILD_VERSION__: '"4.0.0"' } });
const { startHost } = await import(pathToFileURL(join(out, "host.cjs")).href);
const host = await startHost(join(out, "page"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = {};
const note = (name, runs) => {
  const sorted = [...runs].sort((a, b) => a - b);
  results[name] = { median: sorted[Math.floor(sorted.length / 2)], runs };
  console.log(`${name}: ${results[name].median} (${runs.join(", ")})`);
};
const onHost = async (text) => {
  const read = await host.call("chat.read", { botId: host.botId, limit: 80 });
  return read.ok && read.result.lines.some((line) => line.role === "bot" && line.text.startsWith(text));
};
async function say(text) {
  await host.send(`/say ${text}`);
  while (!await onHost(text)) await sleep(50);
}
const filler = "A line of fixture chat with `code`, **bold** and enough words to wrap on a phone screen a few times over.";
for (let i = 0; i < 40; i++) await say(`${i} ${filler}`);

const proxy = await startProxy(host.relayPort);
const browser = await chromium.launch({ channel: "chrome", headless: true });
const PROFILES = [["good", { delayMs: 0, jitterMs: 0, bytesPerSec: 0 }, 4_000], ["bad", { delayMs: 400, jitterMs: 100, bytesPerSec: 12_500 }, 12_000]];

async function slow(context) {
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  return page;
}
async function phone() {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-US" });
  const page = await slow(context);
  await page.goto(`http://127.0.0.1:${proxy.port}/${host.pairFragment()}`);
  await page.click(".pair-btn");
  await page.waitForSelector(".bot", { timeout: 60_000 });
  return { context, page };
}
const atLeast = (page, n) => page.waitForFunction((count) => document.querySelectorAll(".lines .line").length >= count, n, { timeout: 120_000, polling: 5 });

for (const [name, profile, settle] of PROFILES) {
  if (want.has("open")) {
    const first = [], all = [];
    for (let run = 0; run < 3; run++) {
      proxy.set(PROFILES[0][1]);
      await say(`unread ${name} ${run}`);
      proxy.set(profile);
      const { context, page } = await phone();
      await sleep(settle);
      const start = Date.now();
      await page.click(".bot");
      await atLeast(page, 1);
      first.push(Date.now() - start);
      await atLeast(page, 40);
      all.push(Date.now() - start);
      await context.close();
    }
    note(`${name}: tap an unread chat, first lines (ms)`, first);
    note(`${name}: tap an unread chat, 40+ lines (ms)`, all);
  }
  if (want.has("reopen")) {
    proxy.set(PROFILES[0][1]);
    const { context, page } = await phone();
    await page.click(".bot");
    await atLeast(page, 40);
    await sleep(4_000); // long enough for the chat to be kept and the page's files to be taken
    await page.close();
    proxy.set(profile);
    const times = [];
    for (let run = 0; run < 3; run++) {
      const again = await slow(context);
      const start = Date.now();
      await again.goto(`http://127.0.0.1:${proxy.port}/`, { waitUntil: "commit", timeout: 120_000 });
      await again.waitForFunction(() => document.querySelector(".app.chat-open") || document.querySelector(".bot"), null, { timeout: 120_000, polling: 5 });
      if (!await again.evaluate(() => document.querySelector(".app.chat-open") !== null)) await again.click(".bot");
      await atLeast(again, 20);
      times.push(Date.now() - start);
      await sleep(settle / 2);
      await again.close();
    }
    note(`${name}: page opened again, to the chat's lines (ms)`, times);
    await context.close();
  }
  if (want.has("recover")) {
    proxy.set(PROFILES[0][1]);
    const { context, page } = await phone();
    await page.click(".bot");
    await atLeast(page, 40);
    proxy.set(profile);
    const times = [];
    for (let run = 0; run < 3; run++) {
      await sleep(settle / 2);
      const marker = `recovered ${name} ${run}`;
      proxy.blackhole();
      await say(marker);
      const start = Date.now();
      await page.evaluate(() => { dispatchEvent(new Event("online")); });
      await page.waitForFunction((text) => document.querySelector(".lines").textContent.includes(text), marker, { timeout: 120_000, polling: 5 });
      times.push(Date.now() - start);
    }
    note(`${name}: back with a dead connection, to the missed reply (ms)`, times);
    await context.close();
  }
}
if (want.has("idle")) {
  proxy.set(PROFILES[0][1]);
  const bytes = [];
  const { context, page } = await phone();
  await sleep(8_000);
  for (let run = 0; run < 3; run++) {
    const before = proxy.net.bytesDown + proxy.net.bytesUp;
    await sleep(60_000);
    bytes.push(proxy.net.bytesDown + proxy.net.bytesUp - before);
  }
  note("idle with the list on screen, bytes a minute (both ways, on the wire)", bytes);
  await page.close();
  await context.close();
}

console.log(JSON.stringify({ synthetic: true, results }, null, 2));
await browser.close();
proxy.close();
await host.close();
rmSync(out, { recursive: true, force: true });
