// @vitest-environment jsdom
// A streaming reply is drawn again for every new word: a finished mermaid fence keeps its picture.
import { expect, it } from "vitest";
import { keepFrames } from "../../../Web/src/component-frames";
import { renderMarkdown } from "../../../Web/src/markdown";
import { enhanceMarkdownCards, setMermaidRenderer } from "../../../Web/src/markdown-cards";

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

function row(text: string): HTMLElement {
  const element = document.createElement("div");
  element.innerHTML = renderMarkdown(text);
  enhanceMarkdownCards(element, true);
  return element;
}

it("keeps the drawn diagram, the same element, when the reply grows", async () => {
  let drawn = 0;
  setMermaidRenderer(async (_source, preview) => { drawn += 1; preview.append(document.createElement("img")); });
  const fence = "```mermaid\nflowchart LR\n  A --> B\n```\n";
  const old = row(`${fence}\nfirst`);
  document.body.append(old);
  await Promise.resolve();
  const card = old.querySelector<HTMLElement>(".md-mermaid-card")!;
  expect(card.dataset.mermaidState).toBe("rendered");
  const kept = keepFrames(old, row(`${fence}\nfirst and more`));
  expect(kept).toBe(old);
  expect(old.querySelector(".md-mermaid-card")).toBe(card);
  expect(card.dataset.mermaidState).toBe("rendered");
  expect(old.textContent).toContain("first and more");
});

it("tries a diagram that failed again the next time the row is drawn", async () => {
  let tries = 0;
  setMermaidRenderer(async (_source, preview) => {
    if (++tries === 1) throw new Error("not ready");
    preview.append(document.createElement("img"));
  });
  const fence = "```mermaid\nflowchart LR\n  C --> D\n```\n";
  const old = row(`${fence}\nfirst`);
  document.body.append(old);
  await new Promise((done) => setTimeout(done));
  expect(old.querySelector<HTMLElement>(".md-mermaid-card")!.dataset.mermaidState).toBe("source");
  const kept = keepFrames(old, row(`${fence}\nfirst and more`));
  old.replaceWith(kept);
  await new Promise((done) => setTimeout(done));
  expect(tries).toBe(2);
  expect(kept.querySelector<HTMLElement>(".md-mermaid-card")!.dataset.mermaidState).toBe("rendered");
});

it("tries a diagram that always fails only once more, however often the reply is drawn", async () => {
  let tries = 0;
  setMermaidRenderer(async () => { tries += 1; throw new Error("cannot draw"); });
  const fence = "```mermaid\nflowchart LR\n  E --> F\n```\n";
  let shown = row(`${fence}\n0`);
  document.body.append(shown);
  await new Promise((done) => setTimeout(done));
  for (let i = 1; i <= 6; i++) {
    const kept = keepFrames(shown, row(`${fence}\n${i}`));
    if (kept !== shown) shown.replaceWith(kept);
    shown = kept;
    await new Promise((done) => setTimeout(done));
  }
  expect(tries).toBe(2);
  expect(shown.textContent).toContain("E --> F");
  expect(shown.textContent).toContain("6");
});
