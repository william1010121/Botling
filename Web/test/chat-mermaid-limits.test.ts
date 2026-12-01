import { afterEach, expect, it, vi } from "vitest";
import * as mermaid from "../../desktop/src/renderer/chat-frame/mermaid-flowchart";
import { enhanceMarkdownCards } from "../src/markdown-cards";
import { renderMarkdown } from "../src/markdown";

const header = "flowchart TD\n";
const lines = (count: number, line: (index: number) => string) => Array.from({ length: count }, (_, index) => line(index)).join("\n");

const boundaries: { name: string; limit: number; body: (size: number) => string; drawn: string }[] = [
  { name: "source length", limit: 16_384,
    body: size => "A --> B\n%%" + "圖".repeat(size - header.length - "A --> B\n%%".length),
    drawn: '[data-mermaid-edge="A B"]' },
  { name: "node count", limit: 64, body: size => lines(size, i => `N${i}`), drawn: '[data-mermaid-node="N63"]' },
  { name: "edge count", limit: 128, body: size => lines(size, () => "A --> B"),
    drawn: '[data-mermaid-edge="A B"]:last-child' },
  { name: "subgraph count", limit: 8,
    body: size => lines(size, i => `subgraph G${i}["Group ${i}"]\nN${i}\nend`), drawn: '[data-mermaid-group="G7"]' },
  { name: "node label length", limit: 320, body: size => `A["${"圖".repeat(size)}"]`, drawn: '[data-mermaid-node="A"] text' },
  { name: "subgraph label length", limit: 120, body: size => `subgraph G["${"圖".repeat(size)}"]\nA\nend`,
    drawn: '[data-mermaid-group="G"] text' },
  { name: "node label line count", limit: 10, body: size => `A["${Array.from({ length: size }, () => "圖").join("<br/>")}"]`,
    drawn: '[data-mermaid-node="A"] tspan:nth-child(10)' },
];

afterEach(() => vi.restoreAllMocks());

it.each(boundaries)("renders at the $name limit and keeps the original fence one over it", async ({ limit, body, drawn }) => {
  const render = vi.spyOn(mermaid, "renderMermaidFlowchart");
  const settledCard = async (size: number) => {
    const source = header + body(size);
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown("```mermaid\n" + source + "\n```");
    enhanceMarkdownCards(root);
    expect(render).toHaveBeenLastCalledWith(source, expect.any(HTMLElement));
    await render.mock.results.at(-1)!.value;
    return { card: root.querySelector<HTMLElement>(".md-mermaid-card")!, source };
  };

  const accepted = await settledCard(limit);
  expect(accepted.card.dataset.mermaidState).toBe("rendered");
  expect(accepted.card.querySelector(".md-mermaid-preview:not([hidden]) svg " + drawn)).not.toBeNull();
  expect(accepted.card.querySelector("pre[hidden]")?.textContent).toBe(accepted.source);

  const refused = await settledCard(limit + 1);
  expect(refused.card.dataset.mermaidState).toBe("source");
  expect(refused.card.querySelector(".md-mermaid-source:not([hidden])")?.textContent).toBe(refused.source);
  expect(refused.card.querySelector(".md-mermaid-preview svg")).toBeNull();
});
