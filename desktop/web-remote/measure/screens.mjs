// Screenshots of the Remote v1 page on fixture data, and what a unit test cannot show, in headless Chrome (no window):
// the keyboard shortcuts and drops of a second computer, the address, Back after a reload, the slide and the drag that
// puts the keyboard away. Needs `npm run build` first.
//
//   node web-remote/measure/screens.mjs <output folder>
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { buildWebRemote } from "../build.mjs";
import { writeServiceWorker } from "../sw-build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../..");
const shots = process.argv[2];
mkdirSync(shots, { recursive: true });
const out = mkdtempSync(join(tmpdir(), "phone-screens-"));
await buildWebRemote({ outdir: join(out, "page") });
writeServiceWorker(join(out, "page"));
await build({ entryPoints: [join(here, "host.ts")], bundle: true, platform: "node", format: "cjs", outfile: join(out, "host.cjs"), logLevel: "error",
  define: { __dirname: JSON.stringify(join(desktop, "test")), __BOTLING_BUILD_VERSION__: '"4.0.0"' } });
const { startHost } = await import(pathToFileURL(join(out, "host.cjs")).href);
const host = await startHost(join(out, "page"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const checks = {};
const check = (name, value) => { checks[name] = value; console.log(`${name}: ${JSON.stringify(value)}`); };
for (const text of ["Three things are done.", "The build passed; `npm run build` took under a second.", "Which one should go first?"]) { await host.send(`/say ${text}`); await sleep(700); }
const second = await host.addBot("Second bot");
await sleep(1_000);

const browser = await chromium.launch({ channel: "chrome", headless: true });
const origin = `http://127.0.0.1:${host.relayPort}`;
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const DESK = { viewport: { width: 1440, height: 900 } };
const paired = async (options) => {
  const context = await browser.newContext({ locale: "zh-TW", ...options });
  const page = await context.newPage();
  page.on("pageerror", (error) => check("page error", error.message));
  await page.goto(`${origin}/${host.pairFragment()}`);
  await page.click(".pair-btn");
  await page.waitForSelector(".bot", { timeout: 60_000 });
  await sleep(1_500);
  return { context, page };
};
const state = (page) => page.evaluate(() => ({ chat: document.querySelector(".app").classList.contains("chat-open"), hash: location.hash.replace(/\/.{8}.*$/, (m) => m.slice(0, 9)), focus: document.activeElement?.className || document.activeElement?.tagName }));
const bot = (page, id) => page.locator(`[data-bot="${id}"] .bot, .sub-bot[data-bot="${id}"]`).first();

for (const scheme of ["light", "dark"]) {
  const phone = await paired({ ...PHONE, colorScheme: scheme });
  await phone.page.screenshot({ path: join(shots, `phone-list-${scheme}.png`) });
  await bot(phone.page, host.botId).click();
  await sleep(1_500);
  await phone.page.screenshot({ path: join(shots, `phone-chat-${scheme}.png`) });
  await phone.context.close();
  const desk = await paired({ ...DESK, colorScheme: scheme });
  await bot(desk.page, host.botId).click();
  await sleep(1_500);
  await desk.page.screenshot({ path: join(shots, `desktop-chat-${scheme}.png`) });
  await desk.context.close();
}

{
  const { context, page } = await paired(DESK);
  await bot(page, host.botId).click();
  await sleep(1_000);
  check("desktop: chat opened", await state(page));
  const box = page.locator(".composer-input");
  await box.fill("first");
  await box.press("Shift+Enter");
  check("desktop: Shift+Enter breaks the line", await box.inputValue() === "first\n");
  await box.fill("組字中");
  await box.evaluate((el) => { for (const init of [{ isComposing: true }, { keyCode: 229 }]) el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init })); });
  await sleep(800);
  check("desktop: Enter while composing sends nothing", await box.inputValue() === "組字中");
  await box.fill("/say sent with Enter");
  await box.press("Enter");
  await page.waitForFunction(() => document.querySelector(".lines").textContent.includes("sent with Enter"), null, { timeout: 20_000 });
  check("desktop: Enter sends", await box.inputValue() === "");
  await page.keyboard.press("Alt+ArrowDown");
  await sleep(800);
  check("desktop: Alt+Down", await state(page));
  await page.keyboard.press("Alt+ArrowUp");
  await sleep(500);
  check("desktop: Alt+Up", await state(page));
  await page.keyboard.press("Meta+k");
  check("desktop: Cmd+K", await state(page));
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+,");
  await sleep(400);
  check("desktop: Cmd+, opens settings", await page.evaluate(() => [...document.querySelectorAll(".app > *")].filter((el) => /settings/.test(el.className) && el.offsetParent !== null || /settings/.test(el.className) && !el.hidden && getComputedStyle(el).display !== "none").map((el) => el.className)));
  await page.reload();
  await page.waitForSelector(".bot");
  await sleep(1_000);
  check("desktop: reload keeps the chat", await state(page));
  const url = page.url();
  const dropped = await page.evaluate(() => {
    const data = new DataTransfer();
    data.items.add(new File(["x"], "notes.txt", { type: "text/plain" }));
    const event = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data });
    document.querySelector(".lines").dispatchEvent(event);
    return { prevented: event.defaultPrevented, notice: document.querySelector(".notice")?.textContent };
  });
  check("desktop: a dropped text file", { ...dropped, stayed: page.url() === url });
  const pictured = await page.evaluate(async () => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 40, height: 40 });
    canvas.getContext("2d").fillRect(0, 0, 20, 40);
    const data = new DataTransfer();
    data.items.add(new File([await new Promise((done) => canvas.toBlob(done, "image/png"))], "dot.png", { type: "image/png" }));
    const before = document.querySelectorAll(".composer img").length;
    const event = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data });
    document.querySelector(".lines").dispatchEvent(event);
    await new Promise((done) => setTimeout(done, 1500));
    return { prevented: event.defaultPrevented, added: document.querySelectorAll(".composer img").length - before };
  });
  check("desktop: a dropped picture", pictured);
  // A second window of the same browser, on the other bot; then an address naming no bot.
  const other = await context.newPage();
  await other.goto(`${origin}/`);
  await other.waitForSelector(".bot");
  await bot(other, second).click();
  await sleep(800);
  await page.reload();
  await page.waitForSelector(".bot");
  await sleep(1_000);
  check("two windows keep their own chats", [(await state(page)).hash, (await state(other)).hash]);
  const hostId = await page.evaluate(() => location.hash.slice(6).split("/")[0]);
  await other.goto(`${origin}/#chat=${hostId}/nobody`);
  await other.reload();
  await sleep(2_000);
  check("an address naming no bot", await state(other));
  await context.close();
}

{
  const { context, page } = await paired(PHONE);
  await bot(page, host.botId).click();
  check("phone: sliding into the chat", await page.evaluate(() => getComputedStyle(document.querySelector(".stack")).animationName));
  await sleep(800);
  check("phone: chat opened, composer not focused", await state(page));
  await page.locator(".composer-input").focus();
  const cdp = await context.newCDPSession(page);
  const drag = async (from, to) => {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 200, y: from }] });
    for (let i = 1; i <= 8; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 200, y: from + (to - from) * i / 8 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(300);
  };
  await drag(500, 300);
  check("phone: drag up keeps the keyboard", (await state(page)).focus);
  await drag(250, 420);
  check("phone: drag down puts it away", (await state(page)).focus);
  await page.reload();
  await page.waitForSelector(".app.chat-open .lines .line");
  await sleep(1_000);
  check("phone: reload comes back to the chat", await state(page));
  await page.goBack();
  await sleep(600);
  check("phone: Back after the reload", { ...await state(page), stillHere: page.url().startsWith(origin) });
  await context.close();
  const reduced = await paired({ ...PHONE, reducedMotion: "reduce" });
  await bot(reduced.page, host.botId).click();
  check("phone, reduced motion: no slide", await reduced.page.evaluate(() => getComputedStyle(document.querySelector(".stack")).animationName));
  await reduced.context.close();
}

console.log(JSON.stringify({ synthetic: true, checks }, null, 2));
await browser.close();
await host.close();
rmSync(out, { recursive: true, force: true });
