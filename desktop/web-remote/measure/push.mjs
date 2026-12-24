// What the phone page costs to use, on fixture data: botlingd seeded to a busy computer's shape, the real host agent,
// relay and page (headless Chromium, 390×844, CPU slowed 4×), the phone's line delayed by proxy.mjs. Needs
// `npm run build` first. One network per run, about two minutes:
//
//   node web-remote/measure/push.mjs <phone round trip ms> [list,tap,line,live,send,sleep,idle]
//
// Each figure is the median of the runs. ms are split by what was going on at each instant of the wait, in this order of
// claim: botlingd (a request of the agent's out), agent (its gateway at work), relay, network (a frame between page and
// agent on its way), phone (the page from the tap to its first frame, and from the last frame to the words on screen),
// wait (nothing of those: a timer). Bytes are what crossed the phone's line, both ways, as sent (compressed).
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
const rtt = Number(process.argv[2] ?? 40);
const want = new Set((process.argv[3] ?? "list,tap,line,live,send,sleep,idle").split(","));
const out = mkdtempSync(join(tmpdir(), "phone-push-"));
await buildWebRemote({ outdir: join(out, "page") });
await build({ entryPoints: [join(here, "push-host.ts")], bundle: true, platform: "node", format: "cjs", outfile: join(out, "host.cjs"), logLevel: "error",
  define: { __dirname: JSON.stringify(join(desktop, "test")), __BOTLING_BUILD_VERSION__: '"4.0.0"' } });
const { startHost } = await import(pathToFileURL(join(out, "host.cjs")).href);
let agentProxy;
// The computer to its relay: about 10 ms a round trip, as measured on the Mac.
const started = Date.now();
const step = (text) => console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${text}`);
const host = await startHost(join(out, "page"), async (port) => { agentProxy = await startProxy(port); agentProxy.set({ delayMs: 5 }); return agentProxy.port; });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const proxy = await startProxy(host.relayPort);
proxy.set({ delayMs: rtt / 2 });
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ bypassCSP: true, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-US" });
await context.addInitScript(() => {
  const at = () => performance.timeOrigin + performance.now();
  window.__frames = [];
  // The opening's own steps, ms from the navigation (the first of each).
  window.__marks = {};
  if (window.__style) addEventListener("DOMContentLoaded", () => { const style = document.createElement("style"); style.textContent = window.__style; document.head.append(style); });
  const stamp = (name) => { window.__marks[name] ??= Math.round(performance.now()); };
  stamp("head");
  addEventListener("DOMContentLoaded", () => stamp("dom"));
  new MutationObserver(() => { if (document.querySelector(".bot-line > .bot")) stamp("rows"); }).observe(document, { childList: true, subtree: true });
  const Real = window.WebSocket;
  window.WebSocket = class extends Real {
    constructor(url) {
      super(url);
      stamp("wsNew");
      this.addEventListener("open", () => stamp("wsOpen"));
      this.addEventListener("message", (event) => { const t = String(event.data); if (t.startsWith('{"t":"joined"')) stamp("joined"); else if (t.startsWith('{"t":"d"')) { stamp("ready"); if (t.length > 600) stamp("answer"); } });
      this.addEventListener("message", (event) => { if (String(event.data).startsWith('{"t":"d"')) window.__frames.push({ dir: "down", at: at(), bytes: event.data.length }); });
    }
    send(data) {
      const text = String(data);
      if (text.startsWith('{"t":"d"')) {
        const inner = JSON.parse(JSON.parse(text).d);
        if (inner.op === "bots.list") stamp("asked");
        window.__frames.push({ dir: "up", at: at(), bytes: text.length, kind: inner.op ?? inner.t });
      }
      super.send(data);
    }
  };
  window.__when = (test) => new Promise((resolve, reject) => {
    const look = () => {
      if (!new Function(`return ${test}`)()) {
        if (at() - began > 30_000) { observer.disconnect(); clearInterval(timer); reject(new Error(`never: ${test} :: lines ${document.querySelectorAll(".lines .line").length} :: ${document.body.innerText.slice(0, 600)}`)); }
        return false;
      }
      observer.disconnect(); clearInterval(timer); resolve(at()); return true;
    };
    const began = at();
    const observer = new MutationObserver(look);
    observer.observe(document, { childList: true, subtree: true, characterData: true, attributes: true });
    const timer = setInterval(look, 5);
    look();
  });
});
// An experiment's own styles (never the page's): STYLE="..." node ...
if (process.env.STYLE) await context.addInitScript((css) => { window.__style = css; }, process.env.STYLE);
const open = async () => {
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  return page;
};
step("seeded and up");
let page = await open();
page.on("console", (m) => step(`console ${m.text().slice(0, 200)}`));
page.on("pageerror", (e) => step(`pageerror ${String(e).slice(0, 300)}`));
page.on("crash", () => step("page crashed"));
await page.goto(`http://127.0.0.1:${proxy.port}/${host.pairFragment()}`);
await page.click(".pair-btn");
await page.waitForFunction(() => document.querySelectorAll(".bot").length >= 20, null, { timeout: 60_000 });
await sleep(4_000);

/** Waits until the agent has read the chats its list needs (80 bots, a few a list): what a computer long on has done. */
const warm = async () => {
  for (let i = 0; i < 20; i++) {
    const at = host.spans.length;
    await sleep(12_000);
    if (!host.spans.slice(at).some((s) => s.kind === "botlingd" && s.name === "chat.open")) return step("warm");
  }
  step("never warm");
};
if (process.env.WARM === "1") await warm();
const clock = () => page.evaluate(() => performance.timeOrigin + performance.now());
const median = (values) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.floor(sorted.length / 2)]; };
const row = (id) => `.bot-line > .bot >> nth=${id}`;

/** The time in [from, to] each kind claims, earlier kinds first. */
function split(from, to, layers) {
  const points = [from, to];
  for (const [, spans] of layers) for (const [a, b] of spans) { if (a > from && a < to) points.push(a); if (b > from && b < to) points.push(b); }
  points.sort((a, b) => a - b);
  const out = Object.fromEntries([...layers.map(([name]) => [name, 0]), ["wait", 0]]);
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i], mid = (a + b) / 2;
    const layer = layers.find(([, spans]) => spans.some(([x, y]) => x <= mid && mid < y));
    out[layer ? layer[0] : "wait"] += b - a;
  }
  return out;
}

/** Runs one action and what came of it: `trigger` returns [start, end] in the page's clock. */
async function run(trigger, settle = 2_500, byPhone = true) {
  const before = { bytes: proxy.net.bytesDown + proxy.net.bytesUp, spans: host.spans.length, agent: host.frames.length };
  const mine = await page.evaluate(() => window.__frames?.length ?? 0);
  const [from, to] = await trigger();
  await sleep(settle);
  const bytes = proxy.net.bytesDown + proxy.net.bytesUp - before.bytes;
  const phone = await page.evaluate((skip) => window.__frames.slice(window.__frames.length < skip ? 0 : skip), mine);
  const spans = host.spans.slice(before.spans);
  const agent = host.frames.slice(before.agent);
  const wire = [];
  for (const dir of ["up", "down"]) {
    const sent = (dir === "up" ? phone : agent).filter((f) => f.dir === dir);
    const got = (dir === "up" ? agent : phone).filter((f) => f.dir === dir);
    // In order, one connection each way: each frame reaches the other side before the next one does.
    let j = 0;
    for (const f of sent) { while (j < got.length && got[j].at < f.at) j++; if (j < got.length) wire.push([f.at, got[j++].at]); }
  }
  const of = (kind) => spans.filter((s) => s.kind === kind).map((s) => [s.from, s.to]);
  const inPage = [];
  const firstUp = phone.find((f) => f.dir === "up" && f.at >= from && f.at <= to);
  const lastDown = phone.filter((f) => f.dir === "down" && f.at <= to).at(-1);
  // A change that starts on the computer: the time before the phone asks is nobody's work (a timer).
  if (firstUp && byPhone) inPage.push([from, firstUp.at]);
  inPage.push([Math.max(from, lastDown?.at ?? from), to]);
  const parts = split(from, to, [["botlingd", of("botlingd")], ["agent", of("agent")], ["relay", of("relay")], ["network", wire], ["phone", inPage]]);
  return {
    ms: to - from, parts, bytes, frames: phone.length, requests: phone.filter((f) => f.dir === "up" && !["watch", "follow", "unfollow", "got", "check"].includes(f.kind)).length,
    ops: phone.filter((f) => f.dir === "up").map((f) => f.kind), reads: spans.filter((s) => s.kind === "botlingd").length, read: spans.filter((s) => s.kind === "botlingd").reduce((n, s) => n + (s.bytes ?? 0), 0),
    byCommand: spans.filter((s) => s.kind === "botlingd").reduce((all, s) => ({ ...all, [s.name]: (all[s.name] ?? 0) + 1 }), {}),
  };
}
const results = {};
const spread = (values) => `${Math.round(median(values))} (${Math.round(Math.min(...values))}-${Math.round(Math.max(...values))})`;
const note = (name, runs) => {
  const round = (value) => Math.round(value);
  const pick = (key) => median(runs.map((r) => r[key]));
  const result = {
    ms: round(pick("ms")), bytes: pick("bytes"), frames: pick("frames"), requests: pick("requests"), botlingdReads: pick("reads"), botlingdBytes: pick("read"),
    split: Object.fromEntries(Object.keys(runs[0].parts).map((key) => [key, round(median(runs.map((r) => r.parts[key])))])),
    spread: { ms: spread(runs.map((r) => r.ms)), bytes: spread(runs.map((r) => r.bytes)), reads: spread(runs.map((r) => r.reads)), read: spread(runs.map((r) => r.read)), requests: spread(runs.map((r) => r.requests)) },
    allMs: runs.map((r) => round(r.ms)), ops: runs[0].ops.join(" "), byCommand: runs[0].byCommand,
  };
  results[name] = result;
  console.log(name, JSON.stringify(result));
};
const rows = () => page.locator(".bot-line > .bot");
const back = async () => { await page.evaluate(() => history.back()); await sleep(600); };

// Where the opening's time goes: the steps' times, and the page's own CPU by function (CDP profiler, 100 us).
if (want.has("open")) {
  const marks = [], self = new Map();
  let busy = 0;
  for (let i = 0; i < 5; i++) {
    await page.close();
    page = await open();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.setSamplingInterval", { interval: 100 });
    await cdp.send("Profiler.start");
    await page.goto(`http://127.0.0.1:${proxy.port}/`, { waitUntil: "commit" });
    await page.waitForFunction(() => window.__marks?.answer, null, { polling: 5 });
    await sleep(100);
    marks.push(await page.evaluate(() => ({ ...window.__marks, ...Object.fromEntries(performance.getEntriesByType("resource").filter((r) => /app\.js|remote\.css/.test(r.name)).map((r) => [r.name.split("/").pop(), Math.round(r.responseEnd)])) })));
    const { profile } = await cdp.send("Profiler.stop");
    const names = new Map(profile.nodes.map((n) => [n.id, `${n.callFrame.functionName || "(anonymous)"} ${n.callFrame.url.split("/").pop()}:${n.callFrame.lineNumber}:${n.callFrame.columnNumber}`]));
    profile.samples.forEach((id, at) => {
      const name = names.get(id), ms = (profile.timeDeltas[at] ?? 0) / 1000;
      if (name.startsWith("(idle)")) return;
      busy += ms;
      self.set(name, (self.get(name) ?? 0) + ms);
    });
  }
  // And what the browser itself spends it on (one traced opening).
  await page.close();
  page = await open();
  await browser.startTracing(page, { categories: ["devtools.timeline", "v8", "blink.user_timing", "disabled-by-default-v8.compile"] });
  await page.goto(`http://127.0.0.1:${proxy.port}/`, { waitUntil: "commit" });
  await page.waitForFunction(() => window.__marks?.answer, null, { polling: 5 });
  await sleep(100);
  const traced = JSON.parse((await browser.stopTracing()).toString()).traceEvents.filter((e) => e.ph === "X" && e.dur > 0);
  const byName = new Map();
  for (const e of traced) byName.set(e.name, (byName.get(e.name) ?? 0) + e.dur / 1000);
  for (const [name, ms] of [...byName].sort((a, b) => b[1] - a[1]).slice(0, 18)) console.log("open trace", ms.toFixed(1), name);
  console.log("open steps", JSON.stringify(Object.fromEntries(Object.keys(marks[0]).map((key) => [key, spread(marks.map((m) => m[key] ?? -1))]))));
  console.log("open cpu busy ms per opening", Math.round(busy / 5));
  for (const [name, ms] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 14)) console.log("open cpu", (ms / 5).toFixed(1), name);
}
if (want.has("list")) {
  const runs = [];
  for (let i = 0; i < 5; i++) {
    await page.close();
    page = await open();
    runs.push(await run(async () => {
      await page.goto(`http://127.0.0.1:${proxy.port}/`, { waitUntil: "commit" });
      const from = await clock();
      // Fresh: the first answer that carries the list has come and the rows are drawn (the kept list shows before).
      await page.waitForFunction(() => window.__frames && window.__frames.some((f) => f.dir === "down" && f.bytes > 600), null, { polling: 5 });
      return [from, await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(() => resolve(performance.timeOrigin + performance.now())))))];
    }));
  }
  note("a open page to fresh list", runs);
}
await sleep(1_000);
if (want.has("tap")) {
  const first = [], again = [];
  for (let i = 0; i < 3; i++) {
    const at = 6 + i * 3;
    const tap = () => run(async () => {
      const from = await clock();
      await rows().nth(at).click();
      return [from, await page.evaluate(() => window.__when(`document.querySelectorAll(".lines .line").length >= 15`))];
    });
    step(`tap ${at}: ${await rows().count()} rows`);
    first.push(await tap());
    step("tapped");
    await back();
    again.push(await tap());
    await back();
  }
  note("b tap a chat never read", first);
  note("b2 tap a chat read before (ms: lines on screen)", again);
}
const botAt = async (index) => {
  await rows().nth(index).click();
  await page.waitForFunction(() => document.querySelectorAll(".lines .line").length >= 15);
  await sleep(2_000);
};
/** The bot the open chat is of (from the address). */
const openBot = () => page.evaluate(() => decodeURIComponent(location.hash).split(/[=/]/).pop());
if (want.has("line") || want.has("live") || want.has("send") || want.has("sleep")) await botAt(2);
const bot = want.has("line") || want.has("live") || want.has("send") || want.has("sleep") ? await openBot() : "";
if (want.has("line")) {
  const runs = [];
  for (let i = 0; i < 4; i++) {
    const marker = `newline${i}x${Date.now()}`;
    host.mark(marker);
    const one = await run(async () => {
      const shown = page.evaluate((m) => window.__when(`[...document.querySelectorAll(".lines .line.role-user")].some((l) => l.textContent.includes("${m}"))`), marker);
      await host.send(bot, `/say ok ${marker}`);
      const to = await shown;
      return [host.seen.get(marker) ?? to, to];
    }, 3_000, false);
    runs.push(one);
  }
  note("c new line in the open chat (from botlingd telling the agent)", runs);
}
if (want.has("live")) {
  const runs = [], lags = [];
  for (let i = 0; i < 2; i++) {
    const count = 150;
    const text = Array.from({ length: count }, (_, n) => `w${i}q${n}z`).join(" ");
    for (let n = 0; n < count; n += 5) host.mark(`w${i}q${n}z`);
    runs.push(await run(async () => {
      await page.evaluate(([run, total]) => {
        window.__lag = {};
        const seen = () => {
          const found = document.querySelector(".lines .line.role-bot:last-of-type, .lines")?.textContent ?? "";
          for (let n = 0; n < total; n += 5) if (!window.__lag[n] && found.includes(`w${run}q${n}z`)) window.__lag[n] = performance.timeOrigin + performance.now();
        };
        new MutationObserver(seen).observe(document.querySelector(".lines"), { childList: true, subtree: true, characterData: true });
      }, [i, count]);
      const from = await clock();
      await host.send(bot, `/say ${text}`);
      await page.waitForFunction((n) => window.__lag[n], count - 5, { timeout: 60_000 });
      const shown = await page.evaluate(() => window.__lag);
      for (const [n, at] of Object.entries(shown)) { const sent = host.seen.get(`w${i}q${n}z`); if (sent) lags.push(at - sent); }
      return [from, shown[count - 5]];
    }, 3_000, false));
  }
  note("d a streamed reply of 150 words (ms: whole reply)", runs);
  results["d word lag"] = { medianMs: Math.round(median(lags)), samples: lags.length };
  console.log("d word lag", JSON.stringify(results["d word lag"]));
}
if (want.has("send")) {
  const bubble = [], got = [];
  for (let i = 0; i < 3; i++) {
    const marker = `sent${i}x${Date.now()}`;
    let shownAt = 0;
    const one = await run(async () => {
      await page.fill(".composer-input", `/say answer ${marker}`);
      const from = await clock();
      const shown = page.evaluate((m) => window.__when(`document.querySelector(".lines").textContent.includes("${m}")`), marker);
      // Received: the line is the computer's own (the bubble waiting to be taken is gone).
      const taken = page.evaluate((m) => window.__when(`[...document.querySelectorAll(".lines .line.role-user:not([data-out])")].some((l) => l.textContent.includes("${m}"))`), marker);
      await page.click(".send");
      shownAt = (await shown) - from;
      return [from, await taken];
    }, 3_000);
    bubble.push(shownAt);
    got.push(one);
  }
  results["e send, bubble on screen"] = { ms: Math.round(median(bubble)) };
  console.log("e send, bubble on screen", JSON.stringify(results["e send, bubble on screen"]));
  note("e send until it shows as received", got);
}
// Back after sleep, the connection dead: told by the network (`online`), or by the page coming to the front after being
// hidden a while.
const visibility = (state) => page.evaluate((next) => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => next });
  document.dispatchEvent(new Event("visibilitychange"));
}, state);
if (want.has("sleep")) {
  for (const way of ["online", "shown"]) {
    const runs = [];
    for (let i = 0; i < 5; i++) {
      const marker = `slept${way}${i}x${Date.now()}`;
      await sleep(3_000);
      if (way === "shown") { await visibility("hidden"); await sleep(500); }
      proxy.blackhole();
      await host.send(bot, `/say ${marker}`);
      await sleep(way === "shown" ? 6_000 : 2_000);
      runs.push(await run(async () => {
        const from = await clock();
        const shown = page.evaluate((m) => window.__when(`[...document.querySelectorAll(".lines .line.role-bot")].some((l) => l.textContent.includes("${m}"))`), marker);
        if (way === "shown") await visibility("visible"); else await page.evaluate(() => { dispatchEvent(new Event("online")); });
        return [from, await shown];
      }));
    }
    note(`f back with a dead connection to the missed reply (${way})`, runs);
  }
}
if (want.has("idle")) {
  if (await page.evaluate(() => document.querySelector(".app.chat-open") !== null)) await back();
  await sleep(12_000);
  const minutes = [];
  for (let i = 0; i < Number(process.env.MINUTES ?? 1); i++) minutes.push(await run(async () => { const from = await clock(); await sleep(60_000); return [from, await clock()]; }, 0));
  const of = (key) => spread(minutes.map((r) => r[key]));
  results["g idle minute, list on screen"] = { bytes: of("bytes"), frames: of("frames"), requests: of("requests"), botlingdReads: of("reads"), botlingdBytes: of("read"), byCommand: minutes.map((r) => JSON.stringify(r.byCommand)) };
  console.log("g idle", JSON.stringify(results["g idle minute, list on screen"]));
}
console.log("RESULTS", JSON.stringify({ synthetic: true, rtt, results }));
await browser.close();
proxy.close();
agentProxy.close();
await host.close();
rmSync(out, { recursive: true, force: true });
process.exit(0);
