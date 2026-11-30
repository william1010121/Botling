/** A bundled same-directory document, rendered under an opaque origin. */
export function inlineVisualFrame(page: "plotly.html" | "block.html"): HTMLIFrameElement {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.src = page;
  return frame;
}

// Only closed fences have identities. Equal source at the same position can keep
// its DOM and in-flight work when a streaming message is drawn again.
export const inlineVisualKeys = new WeakMap<Element, string>();
