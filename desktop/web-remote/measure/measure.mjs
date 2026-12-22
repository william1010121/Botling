// How smooth the Remote v1 page is, on fixture data (docs/remote-v1.md): a real botlingd with the fake engine, the real
// host agent and relay on loopback, the built page in headless Chrome at 390×844 with the CPU slowed 4×, and a bad
// network (proxy.mjs) between page and relay. No window is shown. Needs `npm run build` first.
//
//   node web-remote/measure/measure.mjs [smooth,network,drops]   (default: all; drops takes about 4 minutes)
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { buildWebRemote } from "../build.mjs";
import { startProxy } from "./proxy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../..");
const want = new Set((process.argv[2] ?? "smooth,network,drops").split(","));
const out = mkdtempSync(join(tmpdir(), "phone-measure-"));
await buildWebRemote({ outdir: join(out, "page") });
await build({ entryPoints: [join(here, "host.ts")], bundle: true, platform: "node", format: "cjs", outfile: join(out, "host.cjs"), logLevel: "error",
  define: { __dirname: JSON.stringify(join(desktop, "test")), __BOTLING_BUILD_VERSION__: '"4.0.0"' } });
const { startHost } = await import(pathToFileURL(join(out, "host.cjs")).href);
const host = await startHost(join(out, "page"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = {};
const note = (name, value) => { results[name] = value; console.log(`${name}: ${value}`); };

async function until(test, timeout = 60_000, step = 20) {
  const start = Date.now();
  for (;;) {
    if (await test()) return Date.now() - start;
    if (Date.now() - start > timeout) return null;
    await sleep(step);
  }
}
const lines = async () => {
  const read = await host.call("chat.read", { botId: host.botId, limit: 80 });
  if (!read.ok) throw new Error(`chat.read: ${JSON.stringify(read)}`);
  return read.result.lines;
};
const onHost = async (marker) => (await lines()).filter((line) => line.role === "user" && line.text === marker).length;

// 40 exchanges: 80 lines on screen.
const filler = "A line of fixture chat with `code`, **bold** and enough words to wrap on a phone screen a few times over.";
for (let i = 0; i < 40; i++) {
  await host.send(`/say ${i} ${filler}`);
  await until(async () => (await lines()).some((line) => line.role === "bot" && line.text.startsWith(`${i} `)));
}

const proxy = await startProxy(host.relayPort);
const browser = await chromium.launch({ channel: "chrome", headless: true });
const GOOD = { delayMs: 0, jitterMs: 0, bytesPerSec: 0 };
const BAD = { delayMs: 400, jitterMs: 100, bytesPerSec: 12_500 };

/** A new phone: paired, on the bot list. `sockets` counts its connections to the relay. */
async function phone() {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-US" });
  const page = await context.newPage();
  const sockets = [];
  page.on("websocket", () => sockets.push(Date.now()));
  await page.addInitScript(() => {
    window.__words = {};
    window.__added = [];
    new MutationObserver((records) => {
      let added = 0;
      for (const record of records) for (const node of record.addedNodes) added += 1 + (node.querySelectorAll ? node.querySelectorAll("*").length : 0);
      if (added) window.__added.push(added);
      for (const line of document.querySelectorAll(".lines .line.streaming")) {
        const found = line.textContent.match(/word\d+ /g);
        if (found) for (let i = found.length - 1; i >= 0; i--) { const n = Number(found[i].slice(4)); if (window.__words[n]) break; window.__words[n] = Date.now(); }
      }
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  await page.goto(`http://127.0.0.1:${proxy.port}/${host.pairFragment()}`);
  await page.click(".pair-btn");
  await page.waitForSelector(".host-chip .dot.live", { timeout: 15_000 }).catch(async (error) => { console.log(await page.evaluate(() => document.body.innerText)); throw error; });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await page.click(".tab[aria-label^='Chat']");
  await page.waitForSelector(".bot");
  return { context, page, sockets };
}
const count = (page) => page.locator(".lines .line").count();
async function open(page, at = 40) {
  const start = Date.now();
  await page.click(".bot");
  await page.waitForFunction((n) => document.querySelectorAll(".lines .line").length >= n, 1, { timeout: 120_000 });
  const first = Date.now() - start;
  await page.waitForFunction((n) => document.querySelectorAll(".lines .line").length >= n, at, { timeout: 120_000 });
  return { first, all: Date.now() - start };
}
/** The marker is on screen as the phone's own line. */
const shown = (page, marker) => page.evaluate((m) => [...document.querySelectorAll(".lines .line.role-user")].some((el) => el.textContent.includes(m)), marker);
/** Nothing on screen still says it is waiting. */
const settled = (page, marker) => page.evaluate((m) => ![...document.querySelectorAll(".lines .line.pending, .unconfirmed-item")].some((el) => el.textContent.includes(m)), marker);
const type = async (page, text) => { await page.fill(".composer-input", text); await page.click(".send"); };
const q = (values, at) => values.length ? [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * at))] : null;

async function smooth(name, profile) {
  proxy.set(profile);
  const { context, page } = await phone();
  const unseen = await open(page);
  note(`${name} open never-seen chat (ms, first lines / 40+ lines)`, `${unseen.first} / ${unseen.all}`);
  await page.click(".back");
  const seen = await open(page);
  note(`${name} open seen chat (ms)`, `${seen.first} / ${seen.all}`);
  await sleep(1500);
  const marker = `hello-${name}`;
  let start = Date.now();
  await type(page, marker);
  await until(() => shown(page, marker), 60_000, 5);
  note(`${name} Send to own message visible (ms)`, Date.now() - start);
  await until(async () => await shown(page, marker) && await settled(page, marker), 60_000, 5);
  note(`${name} Send to confirmed (ms)`, Date.now() - start);
  await until(async () => (await lines()).some((line) => line.text === `You said: ${marker}`));
  await sleep(3000);
  host.words.clear();
  await host.send("/slow go");
  await until(async () => host.words.size > 0);
  await sleep(2000);
  await page.evaluate(() => { window.__added.length = 0; });
  const before = proxy.net.bytesDown;
  await browser.startTracing(page, { categories: ["toplevel", "devtools.timeline", "disabled-by-default-devtools.timeline"] });
  await sleep(8000);
  const trace = JSON.parse((await browser.stopTracing()).toString());
  const bytes = proxy.net.bytesDown - before;
  const main = new Set(trace.traceEvents.filter((e) => e.name === "thread_name" && e.args?.name === "CrRendererMain").map((e) => `${e.pid}/${e.tid}`));
  const tasks = trace.traceEvents.filter((e) => e.name === "RunTask" && e.dur && main.has(`${e.pid}/${e.tid}`)).map((e) => e.dur / 1000);
  const { words, added } = await page.evaluate(() => ({ words: window.__words, added: window.__added }));
  const delays = Object.entries(words).filter(([n]) => host.words.has(Number(n)) && Number(n) > 40).map(([n, at]) => at - host.words.get(Number(n)));
  const jumps = [...new Set(Object.values(words))].sort((a, b) => a - b).map((at, i, all) => i ? at - all[i - 1] : 0).slice(1);
  note(`${name} new text delay host→screen (ms, median / p95)`, `${q(delays, 0.5)} / ${q(delays, 0.95)} (${delays.length} words)`);
  note(`${name} gap between screen updates (ms, median / max)`, `${q(jumps, 0.5)} / ${q(jumps, 1)}`);
  note(`${name} longest main-thread task while streaming (ms, CPU 4x)`, Math.round(Math.max(0, ...tasks)));
  note(`${name} nodes added per DOM update (median / max)`, added.length ? `${q(added, 0.5)} / ${q(added, 1)}` : "0 / 0 (text appended in place)");
  note(`${name} KiB downloaded in 8 s of streaming`, Math.round(bytes / 1024));
  await host.send("stop");
  await until(async () => !(await host.call("chat.read", { botId: host.botId, limit: 1 })).result.running);
  await context.close();
}

async function drops() {
  proxy.set(BAD);
  const { context, page, sockets } = await phone();
  await open(page);
  await sleep(2000);
  const usable = async (label) => note(`${label}: chat lines on screen / composer usable`, `${await count(page)} / ${await page.locator(".composer-input").isEditable()}`);

  let before = sockets.length;
  proxy.stall(5000);
  await sleep(8000);
  note("5 s stall: needless reconnects", sockets.length - before);

  for (const [label, ms] of [["20 s drop", 20_000], ["2 min drop", 120_000]]) {
    proxy.down(ms);
    await sleep(2000);
    const markers = [`${label} first`, `${label} second`];
    for (const marker of markers) await type(page, marker);
    await usable(label);
    note(`${label}: the two messages sent meanwhile are on screen`, `${await shown(page, markers[0])} ${await shown(page, markers[1])}`);
    await sleep(ms - 2000);
    const back = Date.now();
    const arrived = await until(async () => await onHost(markers[0]) >= 1 && await onHost(markers[1]) >= 1, 60_000, 200);
    note(`${label}: both on the host after the network returns (ms; null = never)`, arrived);
    await sleep(3000);
    note(`${label}: copies on the host`, `${await onHost(markers[0])} ${await onHost(markers[1])}`);
    await host.send(`/say ${label} reply while away`);
    const caught = await until(() => page.evaluate((m) => document.querySelector(".lines").textContent.includes(m), `${label} reply while away`), 90_000, 100);
    note(`${label}: a new reply on screen (ms after it was asked; network back ${Math.round((Date.now() - back) / 1000)} s)`, caught);
  }

  const marker = "cut right after send";
  await type(page, marker);
  await sleep(650);
  proxy.down(5000);
  await sleep(5000);
  const done = await until(async () => await onHost(marker) >= 1 && await shown(page, marker) && await settled(page, marker), 60_000, 200);
  note("drop after Send: confirmed after the network returns (ms; null = never)", done);
  note("drop after Send: copies on the host", await onHost(marker));

  await sleep(3000);
  before = sockets.length;
  proxy.blackhole();
  const at = Date.now();
  await until(async () => sockets.length > before, 90_000, 100);
  note("dead connection (silent, not closed): noticed after (ms)", Date.now() - at);
  await context.close();
}

try {
  if (want.has("smooth")) await smooth("good network", GOOD);
  if (want.has("network")) await smooth("bad network", BAD);
  if (want.has("drops")) await drops();
} finally {
  console.log(JSON.stringify({ fixture: true, results }, null, 2));
  await browser.close();
  proxy.close();
  await host.close();
  rmSync(out, { recursive: true, force: true });
}
