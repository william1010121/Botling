// Formulas on the Remote v1 page in WebKit (the phone's engine; here the Mac's, in an offscreen WKWebView) through the
// real relay and under its CSP, at a phone's width, light and dark. Needs `npm run build` first and /usr/bin/swift.
//
//   node web-remote/measure/math-webkit.mjs <output folder>
import { execFile } from "node:child_process";
import { build, stop } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { buildWebRemote } from "../build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../..");
const shots = process.argv[2];
mkdirSync(shots, { recursive: true });
const out = mkdtempSync(join(tmpdir(), "phone-webkit-"));
const run = promisify(execFile);
let host;
try {
  await buildWebRemote({ outdir: join(out, "page") });
  await build({ entryPoints: [join(here, "host.ts")], bundle: true, platform: "node", format: "cjs", outfile: join(out, "host.cjs"), logLevel: "error",
    define: { __dirname: JSON.stringify(join(desktop, "test")), __BOTLING_BUILD_VERSION__: '"4.0.0"' } });
  const { startHost } = await import(pathToFileURL(join(out, "host.cjs")).href);
  host = await startHost(join(out, "page"));
  // (One paragraph to the fake engine: it reads `/say` in a message's last one.)
  await host.send("/say " + [
    "行內 $e^{i\\pi}+1=0$，根號 $\\sqrt{x^2+y^2}$，寬帽 $\\widehat{ABCD}$。",
    "$$\\overbrace{a+b+c}^{3}\\quad\\underbrace{d+e+f}_{3}\\quad\\vec{v}$$",
    "$$\\overrightarrow{AB}\\;\\overleftarrow{CD}\\;\\overleftrightarrow{EF}\\;A\\xrightarrow{\\text{long label}}B$$",
    "$$\\sqrt[3]{\\frac{1+\\sqrt{5}}{2}}\\quad\\begin{pmatrix} 1 & 2 & 3 \\\\ 4 & 5 & 6 \\\\ 7 & 8 & 9 \\end{pmatrix}$$",
    "很寬的公式：",
    "$$f(x)=a_0+a_1x+a_2x^2+a_3x^3+a_4x^4+a_5x^5+a_6x^6+a_7x^7+a_8x^8+a_9x^9$$",
    "很長的行內 $\\begin{matrix}aaaaaaaa & bbbbbbbbbb & cccccccccc & dddddddddd\\end{matrix}$ 之後。價格 $5 和 $10。",
  ].join("\n"));
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  for (const scheme of ["light", "dark"]) {
    writeFileSync(join(out, "script.js"), `
      const violations = [];
      document.addEventListener("securitypolicyviolation", (event) => violations.push(event.violatedDirective));
      const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
      // A view in no window on screen counts as hidden and runs no frames: a timer stands in for them.
      window.requestAnimationFrame = (run) => setTimeout(() => run(performance.now()), 16);
      const until = async (selector) => {
        for (let i = 0; i < 600; i++) { const el = document.querySelector(selector); if (el) return el; await sleep(100); }
        throw new Error("no " + selector + ": " + document.body.innerText.slice(0, 300));
      };
      (await until(".pair-btn")).click();
      (await until('[data-bot="${host.botId}"] .bot')).click();
      await until(".line.role-bot .math[data-done]");
      await document.fonts.ready;
      await sleep(2000);
      document.querySelector(".line.role-bot .math").closest(".line").scrollIntoView({ block: "start" });
      await sleep(1500);
      const math = [...document.querySelectorAll(".line.role-bot .math")];
      const main = document.querySelector(".lines").parentElement;
      return JSON.stringify({
        width: innerWidth, theme: document.documentElement.dataset.theme, math: math.length, done: math.filter((el) => el.dataset.done !== undefined).length,
        wide: math.filter((el) => el.dataset.wide !== undefined).length, scrolling: math.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.dataset.math),
        sideways: [document.documentElement.scrollWidth - innerWidth, main.scrollWidth - main.clientWidth],
        fonts: [...document.fonts].filter((font) => font.family.includes("KaTeX") && font.status !== "unloaded").map((font) => font.family + " " + font.status),
        drawings: [...document.querySelectorAll(".line.role-bot .math svg")].map((svg) => Math.round(svg.getBoundingClientRect().width)),
        violations: violations.length,
      });`);
    // Tall enough for the whole reply in one picture.
    const { stdout } = await run("/usr/bin/swift", [join(here, "math-webkit.swift"), `http://127.0.0.1:${host.relayPort}/${host.pairFragment()}`, scheme, "390", "1100", join(out, "script.js"), join(shots, `webkit-${scheme}-390.png`)], { timeout: 180_000 });
    console.log(scheme, stdout.trim());
  }
} finally {
  await host?.close();
  rmSync(out, { recursive: true, force: true });
  await stop();
}
