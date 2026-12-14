// The chat diagram worker as shipped (build.mjs buildChatVisual → Resources/chat-visual): the bundle, the fonts and HarfBuzz
// subsetter it reads beside itself, the licence notices, and one real render of each diagram form through a worker thread.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { beforeAll, expect, it } from "vitest";
import { isChatDiagram } from "../../src/contract/chat-diagram";
import { desktop, tempDir } from "../helpers";

let out: string;
beforeAll(async () => {
  const { buildChatVisual } = await import(join(desktop, "build.mjs")) as { buildChatVisual(root: string, outdir: string): Promise<void> };
  out = join(tempDir("chat-visual-build"), "chat-visual");
  await buildChatVisual(desktop, out);
}, 120_000);

const render = (source: string) => new Promise<unknown>((resolve, reject) => {
  const worker = new Worker(join(out, "chat-diagram.cjs"), { workerData: source, env: {}, execArgv: [] });
  worker.once("message", (value) => { resolve(value); void worker.terminate(); });
  worker.once("error", reject);
  worker.once("exit", () => resolve(undefined));
});

it("ships the worker with its assets and licence notices, and not the renderer's Plotly bundle", () => {
  for (const file of [
    "chat-diagram.cjs", "NOTICE", "THIRD_PARTY_LICENSES.txt", "assets/hb-subset.wasm", "assets/kalam.ttf.br", "assets/wenkai.ttf.br",
    "assets/Kalam-OFL.txt", "assets/WenKai-OFL.txt", "assets/harfbuzzjs-LICENSE.txt", "assets/HarfBuzz-COPYING.txt", "assets/Plotly-LICENSE.txt",
  ]) expect(existsSync(join(out, file)), file).toBe(true);
  for (const file of ["assets/plotly.min.js.br", "assets/NOTICE"]) expect(existsSync(join(out, file)), file).toBe(false);
  const notices = readFileSync(join(out, "THIRD_PARTY_LICENSES.txt"), "utf8");
  expect(notices).toMatch(/^katex [\d.]+ — MIT$/m);
  expect(notices).toContain("Eclipse Public License - v 2.0");
  expect(readFileSync(join(out, "assets", "Plotly-LICENSE.txt"), "utf8")).toContain("maplibre-gl 6.9.0 (BSD-3-Clause)");
});

it("renders a Mermaid fence and a JSON diagram with the shipped fonts, and posts null for a bad source", async () => {
  const mermaid = await render('flowchart TD\nsubgraph G["標題"]\nA\nend');
  expect(isChatDiagram(mermaid)).toBe(true);
  expect((mermaid as { svg: string }).svg).toContain("@font-face");
  const json = await render(JSON.stringify({ type: "flowchart", layout: "grid", nodes: [{ id: "a", label: "甲 $x^2$", at: [0, 0] }, { id: "b", label: "B", at: [1, 0] }] }));
  expect(isChatDiagram(json)).toBe(true);
  expect((json as { svg: string }).svg).toContain("katex");
  expect(await render("{}")).toBeNull();
}, 60_000);
