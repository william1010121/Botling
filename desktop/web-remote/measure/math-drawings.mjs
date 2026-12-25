// KaTeX's drawings (braces, arrows, roots, wide accents…) as the phone page draws them, under the relay's real policy,
// against KaTeX as it comes on a page with no policy: every part of each formula in the same place and size, and the same
// pixels. In headless Chrome (no window). Exit code 1 when one differs.
//
//   node web-remote/measure/math-drawings.mjs <output folder>
import { build, stop } from "esbuild";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { buildWebRemote } from "../build.mjs";

export const DRAWINGS = [
  "\\overbrace{a+b+c}^{3}", "\\underbrace{a+b+c+d+e}_{5}", "\\overrightarrow{AB}", "\\overleftarrow{AB}", "\\overleftrightarrow{ABC}",
  "\\xrightarrow{\\text{a rather long label}}", "\\widehat{ABCD}", "\\widetilde{ABCD}", "\\sqrt{x}", "\\sqrt{\\frac{\\frac{a}{b}}{\\frac{c}{\\frac{d}{e}}}}",
  "\\sqrt{a+b+c+d+e+f+g+h}", "\\vec{v}", "\\oiint_S F", "\\cancel{abc}", "\\boxed{y=1}", "\\pmb{x+y}",
  "\\left(\\begin{matrix}a\\\\b\\\\c\\\\d\\\\e\\end{matrix}\\right]\\left\\{\\begin{matrix}a\\\\b\\\\c\\\\d\\\\e\\end{matrix}\\right.",
  "\\begin{cases}1 & x>0\\\\0 & x\\le 0\\end{cases}", "\\begin{aligned}a&=b+c\\\\&=d\\end{aligned}",
];

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../..");
const shots = process.argv[2];
mkdirSync(shots, { recursive: true });
const out = mkdtempSync(join(tmpdir(), "phone-drawings-"));
let relay, plain, browser;
let failed = [];
try {
  const page = join(out, "page");
  await buildWebRemote({ outdir: page });
  await build({ entryPoints: [join(desktop, "../relay/src/server.ts")], bundle: true, platform: "node", format: "cjs", outfile: join(out, "relay.cjs"), logLevel: "error" });
  await build({ entryPoints: [join(desktop, "../relay/src/config.ts")], bundle: true, platform: "node", format: "cjs", outfile: join(out, "config.cjs"), logLevel: "error" });
  const { startRelay } = await import(pathToFileURL(join(out, "relay.cjs")).href);
  const { DEFAULT_CONFIG } = await import(pathToFileURL(join(out, "config.cjs")).href);
  relay = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [], staticDir: page });
  // KaTeX as it comes, with the same styles and fonts and no policy.
  await build({ stdin: { contents: 'import katex from "katex"; export const draw = (el, tex, display) => katex.render(tex, el, { displayMode: display, output: "htmlAndMathml", throwOnError: true, strict: "ignore", trust: false, maxExpand: 1000, maxSize: 50 });', resolveDir: desktop }, bundle: true, format: "esm", outfile: join(page, "vanilla.js"), logLevel: "error" });
  writeFileSync(join(page, "plain.html"), '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/remote.css"><body></body>');
  plain = createServer((req, res) => {
    const name = req.url.split("?")[0].slice(1);
    let body;
    try { body = readFileSync(join(page, name)); } catch { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "Content-Type": name.endsWith(".js") ? "text/javascript" : name.endsWith(".css") ? "text/css" : name.endsWith(".woff2") ? "font/woff2" : "text/html" });
    res.end(body);
  });
  await new Promise((done) => plain.listen(0, "127.0.0.1", done));
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const draw = async (url, script) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light" });
    const tab = await context.newPage();
    await tab.goto(url);
    await tab.evaluate(async ({ script, list }) => {
      await new Promise((done, fail) => {
        const link = document.createElement("link");
        link.rel = "stylesheet"; link.href = "/katex.css"; link.onload = done; link.onerror = fail;
        document.head.append(link);
      });
      const { draw } = await import(script);
      document.documentElement.dataset.theme = "light";
      document.body.replaceChildren();
      // The page's body scrolls in its own boxes: here it simply grows.
      document.documentElement.style.height = document.body.style.height = "auto";
      for (const tex of list) {
        const box = document.body.appendChild(document.createElement("div"));
        box.className = "case";
        box.style.width = "340px";
        box.style.padding = "12px";
        draw(box.appendChild(document.createElement("div")), tex, true);
      }
      await document.fonts.ready;
    }, { script, list: DRAWINGS });
    const cases = [];
    for (const box of await tab.locator(".case").all()) {
      const parts = await box.evaluate((el) => {
        const from = el.getBoundingClientRect();
        return [...el.querySelectorAll(".katex-html, .katex-html *")].map((node) => {
          const r = node.getBoundingClientRect();
          return `${node.nodeName} ${[r.left - from.left, r.top - from.top, r.width, r.height].map((n) => Math.round(n)).join(",")}`;
        });
      });
      cases.push({ parts, picture: await box.screenshot() });
    }
    await context.close();
    return cases;
  };
  const ours = await draw(`http://127.0.0.1:${relay.port}/`, "/katex.js");
  const theirs = await draw(`http://127.0.0.1:${plain.address().port}/plain.html`, "/vanilla.js");
  DRAWINGS.forEach((tex, i) => {
    const a = ours[i], b = theirs[i];
    const at = a.parts.findIndex((part, k) => part !== b.parts[k]);
    const pixels = a.picture.equals(b.picture);
    const same = at === -1 && a.parts.length === b.parts.length && pixels;
    console.log(`${same ? "same  " : "DIFFER"} ${tex.slice(0, 50)}${same ? "" : `  | ${pixels ? "" : "pixels differ; "}${at === -1 ? "" : `${a.parts[at]} (KaTeX: ${b.parts[at]})`}`}`);
    if (!same) {
      failed.push(tex);
      writeFileSync(join(shots, `drawing-${i}-ours.png`), a.picture);
      writeFileSync(join(shots, `drawing-${i}-katex.png`), b.picture);
    }
  });
  console.log(`${DRAWINGS.length - failed.length}/${DRAWINGS.length} the same`);
} finally {
  await browser?.close();
  await relay?.close();
  plain?.closeAllConnections();
  plain?.close();
  rmSync(out, { recursive: true, force: true });
  await stop();
}
process.exitCode = failed.length ? 1 : 0;
