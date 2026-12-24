// Formulas on the Remote v1 page, in headless Chrome (no window) through the real relay and so under its real CSP: what
// is typeset, what the page scrolls, what is loaded and when, and the chat offline. Needs `npm run build` first.
//
//   node web-remote/measure/math.mjs <output folder>
import { build, stop } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { chromium, webkit } from "playwright";
import { buildWebRemote } from "../build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../..");
const shots = process.argv[2];
mkdirSync(shots, { recursive: true });
const out = mkdtempSync(join(tmpdir(), "phone-math-"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (name, value) => console.log(`${name}: ${JSON.stringify(value)}`);
let host, browser;
try {
  await buildWebRemote({ outdir: join(out, "page") });
  await build({ entryPoints: [join(here, "host.ts")], bundle: true, platform: "node", format: "cjs", outfile: join(out, "host.cjs"), logLevel: "error",
    define: { __dirname: JSON.stringify(join(desktop, "test")), __BOTLING_BUILD_VERSION__: '"4.0.0"' } });
  const { startHost } = await import(pathToFileURL(join(out, "host.cjs")).href);
  host = await startHost(join(out, "page"));
  await host.send("/say 還沒有公式的回覆。門票 $5 到 $10。");
  await sleep(900);
  const engine = process.argv[3] === "webkit" ? webkit : chromium;
  browser = await engine.launch(engine === chromium ? { channel: "chrome", headless: true } : { headless: true });
  const origin = `http://127.0.0.1:${host.relayPort}`;
  const reply = [
    "行內 $e^{i\\pi}+1=0$ 與 \\(a^2+b^2=c^2\\)，根號 $\\sqrt{x^2+y^2}$，寬帽 $\\widehat{ABCD}$。",
    "$$\\sqrt[3]{\\frac{1+\\sqrt{5}}{2}}\\quad \\overbrace{a+b+c}^{3} \\quad \\vec{v}\\cdot\\overrightarrow{AB}$$",
    "\\[\\begin{pmatrix} 1 & 2 & 3 \\\\ 4 & 5 & 6 \\\\ 7 & 8 & 9 \\end{pmatrix}\\]",
    "很寬的公式：",
    "$$f(x)=a_0+a_1x+a_2x^2+a_3x^3+a_4x^4+a_5x^5+a_6x^6+a_7x^7+a_8x^8+a_9x^9+a_{10}x^{10}+a_{11}x^{11}$$",
    "很長的行內 $\\begin{matrix}aaaaaaaa & bbbbbbbbbb & cccccccccc & dddddddddd & eeeeeeeeee & ffffffff\\end{matrix}$ 之後。",
    "價格 $5 和 $10 不是公式，`$x$` 是程式，壞掉的 $\\frac{1}{$ 保持原樣。$\\boxed{y}$ $\\text{當 } x>0$ $$E=mc^2 \\tag{1}$$",
    "```\necho $HOME $$\n```",
  // (One paragraph to the fake engine: it reads `/say` in a message's last one. Display math cuts its own blocks.)
  ].join("\n");

  for (const [scheme, width] of [["light", 390], ["dark", 360]]) {
    const context = await browser.newContext({ locale: "zh-TW", viewport: { width, height: 844 }, deviceScaleFactor: 2, hasTouch: true, ...(engine === chromium ? { isMobile: true } : {}), colorScheme: scheme });
    await context.addInitScript(() => { window.violations = []; document.addEventListener("securitypolicyviolation", (e) => window.violations.push(`${e.violatedDirective} ${e.blockedURI} ${e.sample}`)); });
    const page = await context.newPage();
    const loaded = [];
    page.on("response", (response) => { const url = new URL(response.url()); loaded.push({ name: url.pathname, status: response.status(), type: response.headers()["content-type"], response }); });
    page.on("pageerror", (error) => check("page error", error.message));
    page.on("console", (message) => { if (message.type() === "error") check("console error", message.text()); });
    await page.goto(`${origin}/${host.pairFragment()}`);
    await page.click(".pair-btn");
    await page.waitForSelector(".bot", { timeout: 60_000 });
    await page.locator(`[data-bot="${host.botId}"] .bot`).first().click();
    await page.waitForSelector(".line.role-bot .text", { timeout: 30_000 });
    await sleep(1_500);
    const sizes = async (from) => {
      let bytes = 0, gz = 0;
      for (const item of loaded.slice(from)) {
        const body = await item.response.body().catch(() => Buffer.alloc(0));
        bytes += body.length;
        gz += item.name.endsWith(".woff2") ? body.length : gzipSync(body).length;
      }
      return { files: loaded.slice(from).map((item) => item.name), bytes, gzip: gz };
    };
    if (scheme === "light") {
      check("math files before the first formula", loaded.filter((item) => /katex|fonts/.test(item.name)).map((item) => item.name));
      const before = loaded.length;
      await host.send(`/say ${reply}`);
      await page.waitForSelector(".line.role-bot .math[data-done]", { timeout: 30_000 });
      await page.evaluate(() => document.fonts.ready);
      await sleep(1_500);
      check("loaded at the first formula", await sizes(before));
      check("types", loaded.filter((item) => /katex|fonts/.test(item.name)).map((item) => `${item.name} ${item.status} ${item.type}`));
    } else await sleep(2_000);
    await page.evaluate(() => document.fonts.ready);
    const state = await page.evaluate(() => {
      const main = document.querySelector(".lines").parentElement;
      const math = [...document.querySelectorAll(".line .math")];
      return {
        math: math.length, done: math.filter((el) => el.dataset.done !== undefined).length, bad: math.filter((el) => el.dataset.bad !== undefined).map((el) => el.textContent),
        pageSideways: [document.documentElement.scrollWidth - innerWidth, main.scrollWidth - main.clientWidth],
        outside: [...math, ...document.querySelectorAll(".line .bubble")].filter((el) => !el.closest(".math:is([data-math=display], [data-wide]) .katex") && (el.getBoundingClientRect().right > innerWidth + 0.5 || el.getBoundingClientRect().left < -0.5)).length,
        // How far each inline formula's baseline is from the words' beside it (a zero-height inline-block sits on it).
        baseline: math.filter((el) => el.dataset.math === "inline" && el.dataset.done !== undefined && el.dataset.wide === undefined).slice(0, 6).map((el) => {
          const mark = () => Object.assign(document.createElement("span"), { textContent: "" });
          const outer = mark(), inner = mark();
          outer.style.display = inner.style.display = "inline-block";
          el.before(outer); el.querySelector(".katex-base").append(inner);
          const off = +(inner.getBoundingClientRect().bottom - outer.getBoundingClientRect().bottom).toFixed(1);
          outer.remove(); inner.remove();
          return off;
        }),
        scrolling: math.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => `${el.dataset.math} ${el.scrollWidth}>${el.clientWidth}`),
        clipped: math.filter((el) => el.scrollHeight > el.clientHeight + 1).map((el) => `${el.dataset.tex.slice(0, 30)} ${el.scrollHeight}>${el.clientHeight}`),
        fonts: [...document.fonts].filter((font) => font.family.startsWith("KaTeX") && font.status !== "unloaded").map((font) => `${font.family} ${font.status}`),
        code: [...document.querySelectorAll(".line code")].map((el) => el.textContent),
        violations: window.violations,
        // Styles the policy refused: an attribute that says something and applies nothing.
        refused: [...document.querySelectorAll(".math [style]")].filter((el) => el.getAttribute("style") && !el.style.length).map((el) => `${el.tagName} ${el.getAttribute("style")}`),
      };
    });
    check(`${scheme} ${width}`, state);
    await page.screenshot({ path: join(shots, `chat-end-${scheme}-${width}.png`) });
    await page.locator(".line.role-bot .math").first().evaluate((el) => el.closest(".line").scrollIntoView({ block: "start" }));
    await sleep(500);
    await page.screenshot({ path: join(shots, `chat-reply-${scheme}-${width}.png`) });
    await page.locator(".line.role-user .math").first().evaluate((el) => el.closest(".line").scrollIntoView({ block: "start" }));
    await sleep(500);
    await page.screenshot({ path: join(shots, `chat-user-${scheme}-${width}.png`) });
    check(`${scheme} copy of the reply`, await page.evaluate(() => {
      const p = [...document.querySelectorAll(".line.role-bot .md p")].find((el) => el.querySelector(".math"));
      const selection = getSelection(); selection.removeAllRanges();
      const range = document.createRange(); range.selectNodeContents(p); selection.addRange(range);
      const data = new DataTransfer();
      const event = new ClipboardEvent("copy", { clipboardData: data, cancelable: true, bubbles: true });
      document.dispatchEvent(event);
      return data.getData("text/plain");
    }));
    if (scheme === "light") {
      await page.evaluate(() => navigator.serviceWorker?.ready);
      // The second open is under the worker: what it asks for is kept.
      await page.reload();
      await page.waitForSelector(".math[data-done]", { timeout: 30_000 });
      await page.evaluate(() => document.fonts.ready);
      await sleep(1_500);
      check("kept by the service worker", await page.evaluate(async () => (await Promise.all((await caches.keys()).map(async (name) => (await (await caches.open(name)).keys()).map((r) => new URL(r.url).pathname)))).flat()));
      await context.setOffline(true);
      await page.reload();
      await page.waitForSelector(".math", { timeout: 30_000 });
      await sleep(2_500);
      check("offline", await page.evaluate(() => ({ math: document.querySelectorAll(".math").length, done: document.querySelectorAll(".math[data-done]").length, violations: window.violations })));
      await page.screenshot({ path: join(shots, `offline-${scheme}-${width}.png`) });
    }
    await context.close();
  }
} finally {
  await browser?.close();
  await host?.close();
  rmSync(out, { recursive: true, force: true });
  await stop();
}
