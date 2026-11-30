/** A bundled same-directory document, rendered under an opaque origin. */
export function inlineVisualFrame(page: "plotly.html" | "block.html"): HTMLIFrameElement {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.src = page;
  return frame;
}
