// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { renderChatDiagram, renderChatDiagramRequest } from "../../builtin-plugins/botling.report/src/chat-diagram";
import { renderDiagram } from "../../builtin-plugins/botling.report/src/diagram";
import { MAX_DIAGRAM_BYTES, MAX_DIAGRAM_SVG_BYTES } from "../../src/contract/chat-diagram";

const { handwriting } = vi.hoisted(() => ({ handwriting: vi.fn<(svg: string) => string>(() => "") }));
vi.mock("../../builtin-plugins/botling.report/src/lib/handwriting", () => ({ handwritingCss: handwriting }));
afterEach(() => { handwriting.mockReset().mockReturnValue(""); });

const nodes = [{ id: "a", label: "A", at: [0, 0] }, { id: "b", label: "B", at: [1, 0] }];
const small = { type: "flowchart", layout: "grid", nodes };
const source = JSON.stringify(small);

it("refuses an oversized source even when its diagram is valid", () => {
  expect(() => renderChatDiagram(source.padEnd(MAX_DIAGRAM_BYTES))).not.toThrow();
  expect(() => renderChatDiagram(source.padEnd(MAX_DIAGRAM_BYTES + 1))).toThrow("input exceeds");
});

it("refuses a schema-valid grid whose SVG drawing area exceeds the pixel cap", () => {
  const large = { ...small, gridGap: [140, 140], nodes: [nodes[0], { ...nodes[1], at: [24, 24] }] };
  const report = renderDiagram(large);
  const dimensions = /viewBox="0 0 (\d+) (\d+)"/.exec(report.svg);
  expect(Number(dimensions?.[1]) * Number(dimensions?.[2])).toBeGreaterThan(16_000_000);
  expect(() => renderChatDiagram(JSON.stringify(large))).toThrow("dimensions exceed");
});

it("preserves generated CSS containing a CDATA terminator as valid SVG", () => {
  const css = "/* Fixture with a CDATA end ]]> and XML metacharacters & < > */";
  handwriting.mockReturnValue(css);
  const { svg } = renderChatDiagram(source);
  const image = new DOMParser().parseFromString(svg, "image/svg+xml");
  expect(image.querySelector("parsererror")).toBeNull();
  expect(image.querySelector("style")?.textContent).toContain(css);
});

it("refuses an oversized SVG after attaching generated styles", () => {
  handwriting.mockReturnValue("/*" + "界".repeat(Math.ceil(MAX_DIAGRAM_SVG_BYTES / 3)) + "*/");
  expect(() => renderChatDiagram(source)).toThrow("output exceeds");
});

it("renders the stored Mermaid fence through the report worker with embedded offline lettering", async () => {
  const fixture = readFileSync(join(__dirname, "../../../Web/test/fixtures/eeg-flowchart.md"), "utf8");
  const source = fixture.trimEnd().split("\n").slice(1, -1).join("\n");
  const { handwritingCss } = await vi.importActual<typeof import("../../builtin-plugins/botling.report/src/lib/handwriting")>(
    "../../builtin-plugins/botling.report/src/lib/handwriting",
  );
  handwriting.mockImplementationOnce(handwritingCss);
  const { svg } = await renderChatDiagramRequest(source);
  const image = new DOMParser().parseFromString(svg, "image/svg+xml");
  expect(image.querySelector("parsererror")).toBeNull();
  expect(image.querySelectorAll(".sk-region-lane")).toHaveLength(4);
  expect(image.querySelectorAll(".sk-second")).toHaveLength(16);
  expect(Array.from(image.querySelectorAll(".sk-stage"), label => label.textContent).sort()).toEqual([..."①②③④⑤⑥"]);
  expect(image.documentElement.textContent).toContain("submission_r7_retrain_t4.csv");
  const css = image.querySelector("style")?.textContent ?? "";
  expect(css).toContain('font-family:"Report Kalam"');
  expect(css).toContain('font-family:"Report WenKai"');
  expect(css.match(/data:font\/ttf;base64,/g)).toHaveLength(2);
  await expect(renderChatDiagramRequest(source + '\nclick A "https://example.invalid"')).rejects.toThrow("Unsupported Mermaid");
});

it("keeps a hostile Mermaid lane heading literal in the worker's SVG", async () => {
  const title = "<img src=x onerror=alert(1)>&amp;]]>";
  const { svg } = await renderChatDiagramRequest(`flowchart TD\nsubgraph G["${title}"]\nA\nend`);
  const image = new DOMParser().parseFromString(svg, "image/svg+xml");
  expect(image.querySelector("parsererror, img, script")).toBeNull();
  const heading = image.querySelector(".sk-region-label");
  expect(heading?.textContent).toBe(title);
  expect(heading?.getAttribute("data-sk-label")).toBe(title);
});

it("reroutes only implicit chat grid paths and keeps explicit geometry errors", () => {
  const grid = { layout: "grid", nodes: [
    { id: "a", label: "A", at: [0, 1] }, { id: "b", label: "B", at: [2, 0] },
    { id: "obstacle", label: "C", at: [1, 0] },
  ] };
  const draw = (geometry: object) => renderChatDiagram(JSON.stringify({ ...grid, edges: [{ from: "a", to: "b", ...geometry }] }));
  expect(() => draw({})).not.toThrow();
  expect(() => draw({ route: "hvh" })).toThrow("crosses a node");
  expect(() => draw({ via: [[1, 0]] })).toThrow("needs orthogonal waypoints");
  expect(() => draw({ label: "label", labelAt: [1, 0] })).toThrow("label overlaps a node");
  expect(() => draw({ to: "missing" })).toThrow("unknown node id");
});

it("renders all nodes and connections in the archived ESS-Net block", async () => {
  const fence = readFileSync(join(__dirname, "../../../Web/test/fixtures/eeg-essnet-block.md"), "utf8");
  const source = fence.trimEnd().split("\n").slice(1, -1).join("\n");
  const { svg } = await renderChatDiagramRequest(source);
  const image = new DOMParser().parseFromString(svg, "image/svg+xml");
  expect(image.querySelectorAll("g.nd")).toHaveLength(17);
  expect(image.querySelectorAll("path.edge[marker-end]")).toHaveLength(21);
});

it("clamps grid spacing independently and preserves interior values", () => {
  const grid = { ...small, nodes: [nodes[0], { ...nodes[1], at: [1, 1] }] };
  const draw = (gridGap: number[]) => renderDiagram({ ...grid, gridGap }).svg;
  expect(draw([-1, 141])).toBe(draw([44, 140]));
  expect(draw([141, -1])).toBe(draw([140, 44]));
  expect(draw([65, 70])).not.toBe(draw([66, 70]));
  expect(draw([65, 70])).not.toBe(draw([65, 71]));
});

it("requires a pair of finite integers for grid spacing", () => {
  for (const gridGap of [[44], [44, 45, 46], ["40", 45], [44, 40.5], [Infinity, 45], [44, NaN]]) {
    expect(() => renderDiagram({ ...small, gridGap })).toThrow("gridGap");
  }
});
