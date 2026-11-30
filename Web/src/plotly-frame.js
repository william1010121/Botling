// Loaded only in the opaque-origin, CSP-locked Plotly frame. The transferred port
// belongs to one render and carries both its input and its result.
let busy = false;
window.addEventListener("message", async (event) => {
  const port = event.ports[0];
  if (event.source !== window.parent || !port || busy || typeof event.data !== "string") return;
  busy = true;
  const chart = document.getElementById("chart");
  try {
    const { data, layout } = JSON.parse(event.data);
    await Plotly.newPlot(chart, data, layout, { staticPlot: true, displayModeBar: false });
    const svg = await Plotly.toImage(chart, { format: "svg", width: layout.width, height: layout.height });
    port.postMessage(svg);
  } catch {
    port.postMessage(null);
  } finally {
    Plotly.purge(chart);
    chart.replaceChildren();
    port.close();
    busy = false;
  }
});
