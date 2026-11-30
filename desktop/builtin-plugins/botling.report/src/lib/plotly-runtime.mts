// Trusted script shared by the isolated chat frame and the report CLI's offscreen window.
export const PLOTLY_RENDER_SOURCE = `
async function renderPlotlySvg(figureJson) {
  const { data, layout } = JSON.parse(figureJson);
  const chart = document.getElementById("chart");
  try {
    await Plotly.newPlot(chart, data, layout, { staticPlot: true, displayModeBar: false });
    return await Plotly.toImage(chart, { format: "svg", width: layout.width, height: layout.height });
  } catch (error) {
    return { figureError: error instanceof Error ? error.message.slice(0, 1024) : "" };
  } finally {
    Plotly.purge(chart);
    chart.replaceChildren();
  }
}
`;
