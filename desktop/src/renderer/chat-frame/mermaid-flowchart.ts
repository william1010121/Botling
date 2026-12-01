import { renderMermaidDiagram } from "../../../builtin-plugins/botling.report/src/lib/mermaid";
import { SKETCH_CSS } from "../../../builtin-plugins/botling.report/src/lib/sketch";

let markerSequence = 0;

/** Offline renderer for chat pages without the native report worker. */
export async function renderMermaidFlowchart(source: string, container: HTMLElement): Promise<void> {
  const diagram = await renderMermaidDiagram(source, `md-flow-arrow-${++markerSequence}`);
  if (!diagram) return;
  const doc = new DOMParser().parseFromString(diagram.svg, "image/svg+xml");
  if (doc.documentElement.localName !== "svg") return;
  const image = document.importNode(doc.documentElement, true);
  const style = document.createElementNS(image.namespaceURI, "style");
  style.textContent = SKETCH_CSS;
  image.prepend(style);
  container.append(image);
}
