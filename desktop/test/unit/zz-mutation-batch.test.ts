// TEMPORARY review harness (L-010, CS-09) for bot/traffic-gap: one run, one connection. The related tests once with no mutant (the
// baseline: a failure voids the batch), Web/test/tokens.test.ts with Web's own config, then each mutant in turn (patch, npm run build,
// the first file with --bail, the rest only while the mutant is alive, restore). Removed again before the merge.
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";

const FIRST = ["test/unit/traffic-light-gap.test.ts"];
const RELATED = [
  ...FIRST,
  "test/unit/styles-css-split.test.ts",
  "test/unit/input-trace-preload.test.ts",
  "test/unit/broker-via.test.ts",
  "test/unit/editor-host-security.test.ts",
  "test/unit/preload-build.test.ts",
  "test/unit/rail-foot-overlay-layout.test.ts",
  "test/unit/light-look-colors.test.ts",
  "test/unit/column-resize-layout.test.ts",
  "test/unit/workers-menu-layout.test.ts",
  "test/unit/floating-chat-layout.test.ts",
  "test/unit/note-dock-layout.test.ts",
];
const WEB = ["test/tokens.test.ts"];

const UZ = "src/renderer/ui-zoom.ts";
const PL = "src/preload/preload.ts";
const CS = "src/renderer/styles/08-traffic-lights.css";
const MT = "src/renderer/main.tsx";

/** [name, file, from, to] */
const MUTANTS: Array<[string, string, string, string]> = [
  ["U1 no function check", UZ, '  if (typeof read !== "function") return 1;\n', ''],
  ["U1b function check inverted", UZ, 'if (typeof read !== "function") return 1;', 'if (typeof read === "function") return 1;'],
  ["U2 no try/catch", UZ, '  try { zoom = read(); } catch { return 1; }', '  zoom = read();'],
  ["U3 no number check", UZ, 'typeof zoom !== "number" || ', ''],
  ["U4 no finite check", UZ, '!Number.isFinite(zoom) || ', ''],
  ["U5 no lower bound", UZ, ' || zoom < MIN_ZOOM', ''],
  ["U6 no upper bound", UZ, ' || zoom > MAX_ZOOM', ''],
  ["U7 lower bound 0.3", UZ, 'const MIN_ZOOM = 0.25;', 'const MIN_ZOOM = 0.3;'],
  ["U8 lower bound inclusive", UZ, 'zoom < MIN_ZOOM', 'zoom <= MIN_ZOOM'],
  ["U9 upper bound inclusive", UZ, 'zoom > MAX_ZOOM', 'zoom >= MAX_ZOOM'],
  ["U10 no rounding", UZ, 'return Number(zoom.toFixed(4));', 'return zoom;'],
  ["U11 lights on every platform", UZ, 'if (bridge?.platform === "darwin") root.setAttribute', 'if (true) root.setAttribute'],
  ["U12 lights never", UZ, 'root.setAttribute(TRAFFIC_LIGHTS_ATTRIBUTE, "");', 'void 0;'],
  ["U13 no first apply", UZ, '  apply();\n  win.addEventListener', '  win.addEventListener'],
  ["U14 no resize listener", UZ, '  win.addEventListener("resize", apply);\n', ''],
  ["U15 stop does nothing", UZ, 'return () => win.removeEventListener("resize", apply);', 'return () => {};'],
  ["U16 bridge zoom ignored", UZ, 'uiZoomFrom(bridge?.zoomFactor)', 'uiZoomFrom(undefined)'],
  ["U17 no module hook", UZ, 'if (typeof document !== "undefined" && typeof window !== "undefined") followUiZoom(window as unknown as ZoomWindow, document.documentElement);', ''],
  ["P1 zoom in child frames", PL, '...(process.isMainFrame ? { zoomFactor: () => webFrame.getZoomFactor() } : {}),', '...{ zoomFactor: () => webFrame.getZoomFactor() },'],
  ["P2 zoom read once", PL, 'zoomFactor: () => webFrame.getZoomFactor()', 'zoomFactor: ((z: number) => () => z)(webFrame.getZoomFactor())'],
  ["P3 no zoomFactor", PL, '  ...(process.isMainFrame ? { zoomFactor: () => webFrame.getZoomFactor() } : {}),\n', ''],
  ["C1 gap 4", CS, '--traffic-gap: 10px;', '--traffic-gap: 4px;'],
  ["C2 left ignores zoom", CS, '--rail-toggle-left: calc((var(--traffic-end) + var(--traffic-gap)) / var(--ui-zoom, 1));', '--rail-toggle-left: calc((var(--traffic-end) + var(--traffic-gap)));'],
  ["C3 below ignores zoom", CS, '--rail-toggle-below: calc((var(--traffic-bottom) + var(--traffic-gap)) / var(--ui-zoom, 1));', '--rail-toggle-below: calc((var(--traffic-bottom) + var(--traffic-gap)));'],
  ["C4 folded left not reset", CS, '.rail-strip .rail-toggle { left: 14px; top:', '.rail-strip .rail-toggle { top:'],
  ["C5 opened rule on all platforms", CS, ':root[data-traffic-lights] .rail-toggle {', '.rail-toggle {'],
  ["C6 folded top area on all platforms", CS, ':root[data-traffic-lights] .rail-strip .rail-top {', '.rail-strip .rail-top {'],
  ["C7 folded top area short", CS, 'height: calc(var(--rail-toggle-below) + 30px);', 'height: calc(var(--rail-toggle-below) + 20px);'],
  ["C8 folded top area tall", CS, 'height: calc(var(--rail-toggle-below) + 30px);', 'height: calc(var(--rail-toggle-below) + 50px);'],
  ["C9 search under the toggle", CS, 'left: calc(var(--rail-toggle-left) + 34px);', 'left: calc(var(--rail-toggle-left) + 28px);'],
  ["C10 lights end 78", CS, '--traffic-end: 72px;', '--traffic-end: 78px;'],
  ["C11 numbers shell-wide", CS, ':root[data-traffic-lights] {', ':root {'],
  ["C12 lights bottom 20", CS, '--traffic-bottom: 26px;', '--traffic-bottom: 20px;'],
  ["C13 folded rule less specific", CS, ':root[data-traffic-lights] .rail-strip .rail-toggle {', '.rail-strip .rail-toggle {'],
  ["C14 search rule on all platforms", CS, ':root[data-traffic-lights] .rail-top .rail-search:focus-within, :root[data-traffic-lights] .rail-top .rail-search.has-query {', '.rail-top .rail-search:focus-within, .rail-top .rail-search.has-query {'],
  ["M1 main.tsx without ui-zoom", MT, 'import "./ui-zoom";\n', ''],
];

const summary = (text: string) => text.split("\n").filter((line) => /FAIL|✗|×|Tests |Test Files|AssertionError|Error:/.test(line)).slice(0, 12).join("\n");
const run = (files: string[], bail = true, cwd = ".") => {
  const out = spawnSync("npx", ["vitest", "run", ...files, ...(bail ? ["--bail", "1"] : []), "--reporter=dot"], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: out.status ?? 1, tail: summary(`${out.stdout}\n${out.stderr}`) };
};
const build = () => execFileSync("npm", ["run", "build"], { encoding: "utf8", stdio: "pipe" });
const judge = () => {
  const first = run(FIRST);
  if (first.code !== 0) return { killed: true, by: `first: ${first.tail.split("\n").find((line) => /FAIL|×/.test(line)) ?? first.tail.split("\n")[0]}` };
  const rest = run(RELATED.filter((file) => !FIRST.includes(file)));
  if (rest.code !== 0) return { killed: true, by: `related: ${rest.tail.split("\n").find((line) => /FAIL|×/.test(line)) ?? rest.tail.split("\n")[0]}` };
  const web = run(WEB, true, "../Web");
  if (web.code !== 0) return { killed: true, by: `web: ${web.tail.split("\n").find((line) => /FAIL|×/.test(line)) ?? web.tail.split("\n")[0]}` };
  return { killed: false, by: "" };
};
const count = (text: string, part: string) => text.split(part).length - 1;

describe("mutation batch", () => {
  it("baseline, Web tests, then each mutant", () => {
    if (!existsSync("../Web/node_modules")) symlinkSync("../desktop/node_modules", "../Web/node_modules");
    build();
    const base = run(RELATED, false);
    console.log(`MUTATION baseline: ${base.code === 0 ? "PASS" : "FAIL"}\n${base.tail}`);
    expect(base.code, "baseline fails: the batch is void").toBe(0);
    const web = spawnSync("npx", ["vitest", "run", ...WEB, "--reporter=verbose"], { cwd: "../Web", encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const webFailed = `${web.stdout}`.split("\n").filter((line) => /^\s*(×|✗)|FAIL/.test(line)).map((line) => line.trim()).slice(0, 30).join("\n");
    console.log(`MUTATION web baseline (Web config): ${web.status === 0 ? "PASS" : "FAIL"}\n${summary(`${web.stdout}\n${web.stderr}`)}\n${webFailed}`);
    expect(web.status, "Web baseline fails: the batch is void").toBe(0);

    const survived: string[] = [];
    const notApplied: string[] = [];
    for (const [name, file, from, to] of MUTANTS) {
      const original = readFileSync(file, "utf8");
      if (count(original, from) !== 1) { notApplied.push(name); console.log(`MUTATION ${name}: NOT APPLIED (${count(original, from)} matches)`); continue; }
      try {
        writeFileSync(file, original.replace(from, to));
        build();
        const verdict = judge();
        console.log(`MUTATION ${name}: ${verdict.killed ? "killed" : "SURVIVED"}${verdict.killed ? ` | ${verdict.by}` : ""}`);
        if (!verdict.killed) survived.push(name);
      } finally {
        writeFileSync(file, original);
      }
    }
    build();
    const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no", "--", "Web", "desktop/src"], { cwd: "..", encoding: "utf8" }).trim();
    console.log(`MUTATION tree after the batch: ${dirty ? `DIRTY\n${dirty}` : "clean"}`);
    console.log(`MUTATION summary: ${MUTANTS.length} mutants, ${survived.length} survived ${JSON.stringify(survived)}, ${notApplied.length} not applied ${JSON.stringify(notApplied)}`);
    expect(notApplied).toEqual([]);
    expect(dirty).toBe("");
  }, 7_000_000);
});
