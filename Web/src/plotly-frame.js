// Loaded only in the opaque-origin, CSP-locked Plotly frame. The transferred port
// belongs to one render and carries both its input and its result.
let busy = false;
window.addEventListener("message", async (event) => {
  const port = event.ports[0];
  if (event.source !== window.parent || !port || busy || typeof event.data !== "string") return;
  busy = true;
  try {
    port.postMessage(await renderPlotlySvg(event.data));
  } catch {
    port.postMessage(null);
  } finally {
    port.close();
    busy = false;
  }
});
