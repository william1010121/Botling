// TODO: v3 核心退役時一併移除 (remove with the v3 core): the inline ```plotly / ```block renderer and its plotly.html /
// block.html frames. On Core v5 the same visuals arrive as `html_render` cards (desktop/src/main-v3/v5-adapter/html-renders.ts).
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
