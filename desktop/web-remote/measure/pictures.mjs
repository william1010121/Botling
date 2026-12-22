// Sending a picture from the Remote v1 page (docs/remote-v1.md), on fixture data, over measure.mjs's harness: how long a
// photo takes on a good and a bad network, that a 20 s drop halfway resumes and it arrives once, what live text does
// meanwhile, and screenshots at 390×844 in both themes. Headless. Needs `npm run build` first.
//
//   node web-remote/measure/pictures.mjs [shots,times] [screenshot folder]
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { buildWebRemote } from "../build.mjs";
import { startProxy } from "./proxy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../..");
const want = new Set((process.argv[2] ?? "shots,times").split(","));
const shots = process.argv[3];
if (shots) mkdirSync(shots, { recursive: true });
const out = mkdtempSync(join(tmpdir(), "phone-pictures-"));
await buildWebRemote({ outdir: join(out, "page") });
await build({ entryPoints: [join(here, "host.ts")], bundle: true, platform: "node", format: "cjs", outfile: join(out, "host.cjs"), logLevel: "error",
  define: { __dirname: JSON.stringify(join(desktop, "test")), __BOTLING_BUILD_VERSION__: '"4.0.0"' } });
const { startHost } = await import(pathToFileURL(join(out, "host.cjs")).href);
const host = await startHost(join(out, "page"));
const proxy = await startProxy(host.relayPort);
const browser = await chromium.launch({ channel: "chrome", headless: true });
const GOOD = { delayMs: 0, jitterMs: 0, bytesPerSec: 0 };
const BAD = { delayMs: 400, jitterMs: 100, bytesPerSec: 12_500 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = {};
const note = (name, value) => { results[name] = value; console.log(`${name}: ${value}`); };

async function until(test, timeout = 180_000, step = 50) {
  const start = Date.now();
  for (;;) {
    if (await test()) return Date.now() - start;
    if (Date.now() - start > timeout) return null;
    await sleep(step);
  }
}
const pictureLines = async () => {
  const read = await host.call("chat.read", { botId: host.botId, limit: 80 });
  if (!read.ok) throw new Error(`chat.read: ${JSON.stringify(read)}\n${host.trouble()}`);
  return read.result.lines.filter((line) => line.role === "user" && line.attachments?.length);
};

async function phone(scheme = "light") {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-US", colorScheme: scheme });
  const page = await context.newPage();
  const sockets = [];
  page.on("websocket", () => sockets.push(Date.now()));
  page.on("pageerror", (error) => console.log(`page error: ${error.message}`));
  page.on("console", (message) => { if (message.type() === "error") console.log(`page console: ${message.text()}`); });
  await page.addInitScript(() => {
    window.__words = {};
    new MutationObserver(() => {
      for (const line of document.querySelectorAll(".lines .line.streaming")) {
        for (const word of line.textContent.match(/word\d+ /g) ?? []) { const n = Number(word.slice(4)); window.__words[n] ??= Date.now(); }
      }
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  await page.goto(`http://127.0.0.1:${proxy.port}/${host.pairFragment()}`);
  await page.click(".pair-btn");
  await page.waitForSelector(".host-chip .dot.live", { timeout: 30_000 });
  await page.click(".tab[aria-label^='Chat']");
  await page.click(".bot");
  await page.waitForSelector(".composer .plus:not([hidden])", { timeout: 30_000 });
  return { context, page, sockets };
}

/** A photo-like fixture as a camera gives it (large JPEG): soft shapes and grain, drawn in the page. */
async function photo(page, seed = 1) {
  const data = await page.evaluate((seed) => {
    const canvas = document.createElement("canvas");
    canvas.width = 4032; canvas.height = 3024;
    const g = canvas.getContext("2d");
    const sky = g.createLinearGradient(0, 0, 0, 3024);
    sky.addColorStop(0, "#4a7fc1"); sky.addColorStop(1, "#e8c9a0");
    g.fillStyle = sky; g.fillRect(0, 0, 4032, 3024);
    let r = seed * 2654435761 % 2 ** 32;
    const random = () => (r = (r * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32;
    for (let i = 0; i < 2600; i++) {
      g.fillStyle = `hsla(${random() * 90 + seed * 40}, 45%, ${20 + random() * 50}%, .7)`;
      g.beginPath(); g.arc(random() * 4032, 1500 + random() * 1600, 10 + random() * 110, 0, 7); g.fill();
    }
    for (let i = 0; i < 60_000; i++) { g.fillStyle = random() < .5 ? "rgba(0,0,0,.25)" : "rgba(255,255,255,.2)"; g.fillRect(random() * 4032, random() * 3024, 5, 5); }
    return canvas.toDataURL("image/jpeg", .92).split(",")[1];
  }, seed);
  return { name: `IMG_${seed}.jpg`, mimeType: "image/jpeg", buffer: Buffer.from(data, "base64") };
}
const choose = (page, files) => page.setInputFiles(".pick-pictures", files);
const snap = async (page, name) => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`) }); };
/** The bytes the page made of the chosen photo, read from its own store. */
const storedSize = (page) => page.evaluate(() => new Promise((resolve) => {
  const open = indexedDB.open("botling-remote-pictures");
  open.onsuccess = () => { const all = open.result.transaction("pictures").objectStore("pictures").getAll(); all.onsuccess = () => resolve(all.result.map((record) => record.size)); };
}));

async function screenshots(theme) {
  proxy.set(GOOD);
  const { context, page } = await phone(theme);
  const before = (await pictureLines()).length;
  proxy.set(BAD);
  await choose(page, [await photo(page, 1), await photo(page, 2)]);
  await page.waitForFunction(() => document.querySelectorAll(".composer .shot img").length === 2, null, { timeout: 60_000 });
  await page.fill(".composer-input", "What is in these?");
  await until(() => page.evaluate(() => [...document.querySelectorAll(".composer .shot progress")].some((bar) => Number(bar.value) >= 20)));
  await snap(page, `${theme}-1-choosing`);
  await page.click(".send");
  await sleep(1500);
  await snap(page, `${theme}-2-uploading`);
  proxy.set(GOOD);
  await until(async () => (await pictureLines()).length > before);
  await page.waitForFunction(() => !document.querySelector("[data-out]") && document.querySelector(".line.role-user .shots img"), null, { timeout: 30_000 }).catch(async (error) => {
    await snap(page, "debug");
    console.log(await page.evaluate(() => document.querySelector(".lines").innerHTML.replace(/data:[^"]{40,}/g, "data:…").slice(-2500)));
    console.log(JSON.stringify((await pictureLines()).slice(-2)));
    throw error;
  });
  await snap(page, `${theme}-5-sent`);
  await choose(page, [await photo(page, 3)]);
  await page.waitForSelector(".composer .shot.done", { timeout: 60_000 });
  await snap(page, `${theme}-1b-ready`);
  await page.click(".send");
  await until(async () => (await pictureLines()).length > before + 1);
  await page.waitForFunction(() => !document.querySelector("[data-out]"), null, { timeout: 30_000 });
  await sleep(500);
  await snap(page, `${theme}-6-picture-only`);
  host.disk.full = true;
  await choose(page, [await photo(page, 4)]);
  await page.waitForSelector(".composer .shot.failed", { timeout: 60_000 });
  await snap(page, `${theme}-3-failed-tray`);
  await page.click(".send");
  await page.waitForSelector("[data-out] .shot.failed", { timeout: 30_000 });
  await sleep(300);
  await snap(page, `${theme}-3-failed`);
  host.disk.full = false;
  await page.click("[data-out] .out-btn[title^='Cancel']");
  await page.click(".composer .shot-remove");
  proxy.down(8_000);
  await sleep(1500);
  await choose(page, [await photo(page, 5)]);
  await page.waitForSelector(".composer .shot img", { timeout: 60_000 });
  await page.fill(".composer-input", "Sent while offline");
  await page.click(".send");
  await sleep(800);
  await snap(page, `${theme}-4-queued-offline`);
  note(`${theme}: queued offline arrived after reconnect (ms)`, await until(async () => (await pictureLines()).length > before + 2, 60_000));
  // A reload while a picture waits: kept, uploaded, sent once.
  proxy.set(BAD);
  await page.waitForFunction(() => !document.querySelector("[data-out]"), null, { timeout: 30_000 });
  await choose(page, [await photo(page, 6)]);
  await page.waitForSelector(".composer .shot img", { timeout: 60_000 });
  await page.click(".send");
  await sleep(1500);
  const count = (await pictureLines()).length;
  await page.reload();
  note(`${theme}: reload during an upload, arrived (ms)`, await until(async () => (await pictureLines()).length > count));
  await sleep(4000);
  note(`${theme}: copies after the reload`, (await pictureLines()).length - count);
  await context.close();
}

async function timed(label, profile, drop) {
  proxy.set(GOOD);
  const { context, page, sockets } = await phone();
  proxy.set(profile);
  await sleep(1000);
  const file = await photo(page, 7);
  const before = (await pictureLines()).length;
  const opened = sockets.length;
  const up = proxy.net.bytesUp;
  const start = Date.now();
  await choose(page, [file]);
  await page.waitForSelector(".composer .shot img", { timeout: 60_000 });
  const shrunk = Date.now() - start;
  const [size] = await storedSize(page);
  await page.click(".send");
  if (drop) {
    await until(() => page.evaluate(() => Number(document.querySelector("[data-out] .shot progress")?.value ?? 0) >= 45), 180_000);
    note(`${label}: cut for 20 s at (% uploaded)`, await page.evaluate(() => document.querySelector("[data-out] .shot progress").value));
    proxy.down(20_000);
  }
  await until(async () => (await pictureLines()).length > before);
  const took = Date.now() - start;
  await sleep(4000);
  note(`${label}: photo ${Math.round(file.buffer.length / 1024)} KiB → ${Math.round(size / 1024)} KiB, shrink (ms) / on the host (ms)`, `${shrunk} / ${took}`);
  note(`${label}: copies on the host`, (await pictureLines()).length - before);
  note(`${label}: KiB sent by the phone / new connections`, `${Math.round((proxy.net.bytesUp - up) / 1024)} / ${sockets.length - opened}`);
  await context.close();
}

/** Live text while a picture uploads on the bad network, against the same without one. */
async function live() {
  for (const upload of [false, true]) {
    proxy.set(GOOD);
    const { context, page, sockets } = await phone();
    proxy.set(BAD);
    const file = await photo(page, 8);
    host.words.clear();
    await host.send("/slow go");
    await until(() => host.words.size > 0);
    await sleep(3000);
    const opened = sockets.length;
    if (upload) await choose(page, [file]);
    await sleep(1000);
    const from = Math.max(...host.words.keys());
    await sleep(12_000);
    const words = await page.evaluate(() => window.__words);
    const delays = Object.entries(words).filter(([n]) => Number(n) > from && host.words.has(Number(n))).map(([n, at]) => at - host.words.get(Number(n))).sort((a, b) => a - b);
    const still = upload ? await page.evaluate(() => Number(document.querySelector(".composer .shot progress")?.value ?? 100)) : null;
    note(`bad network, live text ${upload ? "during an upload" : "without one"}: delay ms median / p95 / max (words)`,
      `${delays[delays.length >> 1]} / ${delays[Math.floor(delays.length * .95)]} / ${delays.at(-1)} (${delays.length})${upload ? `, upload at ${still}% after 13 s, new connections ${sockets.length - opened}` : ""}`);
    await host.send("stop");
    await until(async () => !(await host.call("chat.read", { botId: host.botId, limit: 1 })).result.running);
    await context.close();
  }
}

try {
  if (want.has("shots")) for (const theme of ["light", "dark"]) await screenshots(theme);
  if (want.has("times")) {
    await timed("good network", GOOD, false);
    await timed("bad network", BAD, false);
    await timed("bad network with a 20 s drop", BAD, true);
    await live();
  }
} finally {
  console.log(JSON.stringify({ fixture: true, results }, null, 2));
  await browser.close();
  proxy.close();
  await host.close();
  rmSync(out, { recursive: true, force: true });
}
