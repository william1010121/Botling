// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { renderChatDiagram } from "../../builtin-plugins/botling.report/src/chat-diagram";
import { renderDiagram } from "../../builtin-plugins/botling.report/src/diagram";
import { MAX_DIAGRAM_BYTES, MAX_DIAGRAM_SVG_BYTES } from "../../src/contract/chat-diagram";

const { handwriting } = vi.hoisted(() => ({ handwriting: vi.fn(() => "") }));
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
