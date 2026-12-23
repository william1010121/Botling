// Reading a linked file from the Remote v1 page (docs/remote-v1.md), on fixture data, over measure.mjs's harness: how long
// a 1 MB and a 7 MB PDF and a 30 MB video take on a fast and a slow network, what a message's way to the chat costs
// meanwhile, and screenshots at 390×844 in both themes. Headless. Needs `npm run build`, Chrome and ffmpeg.
//
//   node web-remote/measure/files.mjs [shots,times,resume] [folder]
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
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
const out = mkdtempSync(join(tmpdir(), "phone-files-"));
await buildWebRemote({ outdir: join(out, "page") });
await build({ entryPoints: [join(here, "host.ts")], bundle: true, platform: "node", format: "cjs", outfile: join(out, "host.cjs"), logLevel: "error",
  define: { __dirname: JSON.stringify(join(desktop, "test")), __BOTLING_BUILD_VERSION__: '"4.0.0"' } });
const { startHost } = await import(pathToFileURL(join(out, "host.cjs")).href);
const host = await startHost(join(out, "page"));
const proxy = await startProxy(host.relayPort);
const browser = await chromium.launch({ channel: "chrome", headless: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// bytesPerSec 0: no cap. "slow" is a fair mobile link (4 Mbit/s, 80 ms each way).
const NETS = { fast: { delayMs: 0, jitterMs: 0, bytesPerSec: 0 }, slow: { delayMs: 80, jitterMs: 20, bytesPerSec: 500_000 } };

// ---------- Fixtures: files as a bot would link them ----------

const files = join(out, "files");
mkdirSync(files);
const maker = await browser.newPage();
/** A PDF of about `bytes`: pages of words and a noisy picture each, drawn by Chrome. */
async function pdf(name, pages, bytes) {
  const each = Math.round(bytes / pages);
  await maker.setContent(`<style>body{font:14px sans-serif;margin:0}section{height:260mm;page-break-after:always;padding:20px}img{width:100%}h1{font-size:26px}</style><div></div>`);
  await maker.evaluate(async ({ pages, each }) => {
    let r = 7;
    const random = () => (r = (r * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32;
    const root = document.querySelector("div");
    for (let n = 1; n <= pages; n++) {
      // JPEG of noise: about one byte a pixel at this quality.
      const side = Math.round(Math.sqrt(each / 0.75));
      const canvas = document.createElement("canvas");
      canvas.width = side; canvas.height = side;
      const g = canvas.getContext("2d");
      const image = g.createImageData(side, side);
      for (let i = 0; i < image.data.length; i += 4) { const v = 150 + random() * 105; image.data[i] = v; image.data[i + 1] = v * 0.9 + n * 3; image.data[i + 2] = 220; image.data[i + 3] = 255; }
      g.putImageData(image, 0, 0);
      const section = document.createElement("section");
      section.innerHTML = `<h1>Quarterly report, page ${n}</h1><p>測試報告第 ${n} 頁：這是一段中文內文，用來確認字型。Revenue grew in every region.</p><p><a href="https://example.com/">A link in the document</a></p><img>`;
      section.querySelector("img").src = canvas.toDataURL("image/jpeg", 0.92);
      await section.querySelector("img").decode();
      root.append(section);
    }
  }, { pages, each });
  const path = join(files, name);
  await maker.pdf({ path, format: "A4" });
  return path;
}
const small = await pdf("report-1mb.pdf", 4, 1_000_000);
const big = await pdf("report-7mb.pdf", 12, 7_000_000);
const video = join(files, "demo-30mb.mp4");
execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30", "-t", "20", "-vf", "noise=alls=18:allf=t", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-b:v", "12M", "-maxrate", "12M", "-bufsize", "12M", "-movflags", "+faststart", video]);
const picture = join(files, "chart.png");
execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=900x560:rate=1", "-frames:v", "1", picture]);
for (const path of [small, big, video, picture]) console.log(`fixture ${path.slice(files.length + 1)}: ${statSync(path).size} bytes`);
await maker.close();

const url = (path) => pathToFileURL(path).href;
const linked = [
  "Here are the files.",
  "",
  `![The chart](${url(picture)})`,
  "",
  `- [report-1mb.pdf](${url(small)})`,
  `- [report-7mb.pdf](${url(big)})`,
  `- [Demo video](${url(video)})`,
  "",
  "That is all.",
].join("\n");

async function reply(text) {
  await host.send(`/say ${text}`);
  for (let i = 0; i < 300; i++) {
    const read = await host.call("chat.read", { botId: host.botId, limit: 80 });
    const last = read.ok ? read.result.lines.at(-1) : null;
    if (last?.role === "bot" && last.state !== "streaming" && last.text.includes(text.slice(-12)) && !read.result.running) return;
    await sleep(100);
  }
  throw new Error(`no reply\n${host.trouble()}`);
}
await reply(linked);

async function phone(scheme = "light") {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-US", colorScheme: scheme });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(`page error: ${error.message}`));
  page.on("console", (message) => { if (message.type() === "error" || message.type() === "warning") errors.push(`console ${message.type()}: ${message.text()}`); });
  await page.goto(`http://127.0.0.1:${proxy.port}/${host.pairFragment()}`);
  await page.click(".pair-btn");
  await page.waitForSelector(".host-chip .dot.live", { timeout: 30_000 });
  await page.click(".bot");
  await page.waitForSelector(".file-chip", { timeout: 30_000 });
  return { context, page, errors };
}
const chip = (page, name) => page.locator(".file-chip", { hasText: name });
const snap = async (page, name) => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`) }); };
/** What is on screen once the whole file is in: the save button works and the content is drawn. */
const READY = { pdf: ".viewer .pdf-page canvas", video: ".viewer video", image: ".viewer-content img" };
async function opened(page, kind, timeout = 600_000) {
  await page.waitForSelector(".viewer-save:not([disabled])", { timeout });
  if (kind === "video") await page.waitForFunction(() => document.querySelector(".viewer video")?.readyState >= 2, null, { timeout });
  else await page.waitForSelector(READY[kind], { timeout });
}

async function screenshots(theme) {
  proxy.set(NETS.fast);
  const { context, page, errors } = await phone(theme);
  await page.waitForSelector(".file-shot img", { timeout: 60_000 });
  await page.waitForFunction(() => [...document.querySelectorAll(".file-chip .file-meta")].every((meta) => meta.textContent), null, { timeout: 30_000 });
  await page.evaluate(() => { document.querySelector(".main").scrollTop = 1e6; });
  await sleep(300);
  await snap(page, `${theme}-1-reply`);
  proxy.set(NETS.slow);
  await chip(page, "report-7mb").click();
  await page.waitForFunction(() => Number(document.querySelector(".viewer-progress")?.getAttribute("aria-valuenow")) >= 25, null, { timeout: 120_000 });
  await snap(page, `${theme}-2-progress`);
  await page.click(".viewer-close");
  proxy.set(NETS.fast);
  await chip(page, "report-1mb").click();
  await opened(page, "pdf");
  await sleep(800);
  await snap(page, `${theme}-3-pdf`);
  await page.evaluate(() => { document.querySelector(".viewer-body").scrollTop = 900; });
  await sleep(800);
  await snap(page, `${theme}-3b-pdf-scrolled`);
  console.log(`${theme} pdf links: ${await page.locator(".viewer .pdf-page a").count()}`);
  // Two fingers apart: the pages get wider and are drawn again.
  const cdp = await context.newCDPSession(page);
  const fingers = (gap) => [{ x: 195 - gap, y: 420, id: 0 }, { x: 195 + gap, y: 420, id: 1 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: fingers(30) });
  for (const gap of [45, 60]) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: fingers(gap) });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(1200);
  await snap(page, `${theme}-3c-pdf-zoomed`);
  console.log(`${theme} zoomed width: ${await page.evaluate(() => `${document.querySelector(".viewer-content").style.width}, page scale ${window.visualViewport.scale}`)}`);
  await page.goBack();
  await page.waitForSelector(".viewer", { state: "hidden" });
  console.log(`${theme} back closes the preview, chat still open: ${await page.locator(".composer").isVisible()}`);
  await chip(page, "Demo video").click();
  await opened(page, "video");
  await page.evaluate(async () => { const video = document.querySelector(".viewer video"); video.muted = true; video.currentTime = 12; await new Promise((resolve) => video.addEventListener("seeked", resolve, { once: true })); });
  await snap(page, `${theme}-4-video`);
  console.log(`${theme} video: ${await page.evaluate(() => { const video = document.querySelector(".viewer video"); return `${video.videoWidth}x${video.videoHeight}, ${video.duration}s, at ${video.currentTime}`; })}`);
  // Both ways of saving: the share sheet (stood in for: headless Chrome has none to show), then the download.
  await page.evaluate(() => { navigator.canShare = () => true; navigator.share = async ({ files }) => { window.__shared = `${files[0].name} ${files[0].type} ${files[0].size}`; }; });
  await page.click(".viewer-save");
  console.log(`${theme} shared: ${await page.evaluate(() => window.__shared ?? "nothing")}`);
  await page.evaluate(() => { navigator.canShare = () => false; });
  const download = page.waitForEvent("download", { timeout: 15_000 }).catch(() => null);
  await page.click(".viewer-save");
  const saved = await download;
  console.log(`${theme} download: ${saved ? `${saved.suggestedFilename()} ${statSync(await saved.path()).size} bytes` : "no download event"}`);
  await page.click(".viewer-close");
  await page.locator(".file-shot").click();
  await opened(page, "image");
  await snap(page, `${theme}-5-picture`);
  await page.click(".viewer-close");
  await page.goBack();
  await page.waitForSelector(".composer", { state: "hidden" });
  console.log(`${theme} then back leaves the chat: true`);
  await page.click(".bot");
  await page.waitForSelector(".file-shot img", { timeout: 60_000 });
  console.log(`${theme} chat reopened, chips: ${await page.locator(".file-chip").count()}, pictures: ${await page.locator(".file-shot img").count()}`);
  proxy.down(600_000);
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await page.waitForFunction(() => document.querySelector(".file-chip")?.textContent.includes("connection"), null, { timeout: 30_000 }).catch(() => undefined);
  await snap(page, `${theme}-6-offline`);
  proxy.up();
  for (const error of errors.filter((text) => !/ERR_|WebSocket|Failed to load resource/.test(text))) console.log(`${theme} ${error}`);
  await context.close();
}

/** How long one bot list read takes from the harness's side of the relay is not the page's; the page's own is timed here. */
async function chatRoundTrip(page) {
  return page.evaluate(() => new Promise((resolve) => {
    // Words sent from the page until its receipt draws them as the host's line: what a user waits for.
    const input = document.querySelector(".composer-input");
    const before = document.querySelectorAll(".lines .line.role-user").length;
    const started = performance.now();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, `ping ${Math.round(started)}`);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector(".send").click();
    const seen = new MutationObserver(() => {
      const lines = [...document.querySelectorAll(".lines .line.role-bot")];
      if (document.querySelectorAll(".lines .line.role-user:not(.pending)").length > before && lines.at(-1)?.textContent.includes(`You said: ping ${Math.round(started)}`)) { seen.disconnect(); resolve(Math.round(performance.now() - started)); }
    });
    seen.observe(document.querySelector(".lines"), { childList: true, subtree: true, characterData: true, attributes: true });
  }));
}

async function times(net, path, kind) {
  proxy.set(NETS.fast);
  const { context, page, errors } = await phone();
  await page.waitForSelector(".file-shot img", { timeout: 60_000 });
  proxy.set(NETS[net]);
  const idle = await chatRoundTrip(page);
  // The reply's own links are still in the chat above; the newest of each name is the same file.
  const name = path.endsWith("mp4") ? "Demo video" : path.slice(files.length + 1, -4);
  const started = Date.now();
  await chip(page, name).first().click();
  await page.waitForSelector(".viewer-progress", { timeout: 30_000 });
  await sleep(1000);
  // Meanwhile a message is sent and answered: the preview is closed for the tap, so it is sent underneath it.
  const during = await chatRoundTrip(page);
  const stillLoading = await page.locator(".viewer-save[disabled]").count() === 1;
  await opened(page, kind);
  const total = Date.now() - started;
  console.log(`${net} ${path.slice(files.length + 1)}: ${(total / 1000).toFixed(1)} s to shown; a message to its reply: ${idle} ms idle, ${during} ms during${stillLoading ? "" : " (the file had arrived)"}`);
  for (const error of errors.filter((text) => !/ERR_|WebSocket|Failed to load resource/.test(text))) console.log(error);
  await context.close();
}

/** A preview closed halfway asks nothing more; a connection cut halfway goes on from where it was. */
async function resume() {
  proxy.set(NETS.fast);
  const { context, page } = await phone();
  await page.waitForSelector(".file-shot img", { timeout: 60_000 });
  const asked = [];
  const watch = (socket) => socket.on("framesent", ({ payload }) => {
    const frame = JSON.parse(String(payload));
    const call = frame.t === "d" ? JSON.parse(frame.d) : null;
    if (call?.op === "file.read") asked.push({ offset: call.args.offset, length: call.args.length });
  });
  // Sockets opened from here on are watched: cut once, so the page's next connection is one of them.
  page.on("websocket", watch);
  proxy.cut();
  await page.waitForSelector(".host-chip .dot.live, .chat-state .dot.live", { timeout: 30_000 }).catch(() => undefined);
  await sleep(2_000);
  proxy.set(NETS.slow);
  const at = (percent) => page.waitForFunction((want) => Number(document.querySelector(".viewer-progress")?.getAttribute("aria-valuenow")) >= want, percent, { timeout: 120_000 });
  await chip(page, "report-7mb").first().click();
  await at(30);
  await page.click(".viewer-close");
  await sleep(1_500);
  const atClose = asked.length;
  await sleep(3_000);
  console.log(`closed halfway: ${asked.length - atClose} requests in the 3 s after`);
  asked.length = 0;
  await chip(page, "report-7mb").first().click();
  await at(30);
  const before = asked.length;
  proxy.cut();
  await opened(page, "pdf");
  const offsets = asked.map((call) => call.offset);
  console.log(`cut at 30%: ${before} requests before, ${offsets.length - before} after; starts from 0: ${offsets.filter((offset) => offset === 0).length}, never backwards: ${offsets.every((offset, i) => !i || offset >= offsets[i - 1])}, shown: true`);
  await context.close();
}

try {
  if (want.has("resume")) { await resume(); }
  if (want.has("shots")) for (const theme of ["dark", "light"]) await screenshots(theme);
  if (want.has("times")) for (const net of ["fast", "slow"]) for (const [path, kind] of [[small, "pdf"], [big, "pdf"], [video, "video"]]) { await reply(linked); await times(net, path, kind); }
} finally {
  await browser.close();
  proxy.close();
  await host.close();
  rmSync(out, { recursive: true, force: true });
}
