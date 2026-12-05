"""Facet a single chart with shared x and y scales."""
import altair as alt

series = {
    "北區": [48, 58, 57, 71, 83, 84],
    "中區": [52, 49, 59, 79, 91, 103],
    "南區": [65, 66, 70, 73, 71, 76],
    "東區": [48, 47, 49, 48, 47, 50],
}
data = alt.InlineData(values=[
    {"region": region, "month": month, "orders": orders}
    for region, values in series.items()
    for month, orders in enumerate(values, start=1)
])
base = alt.Chart().encode(
    x=alt.X("month:Q", title=None, scale=alt.Scale(domain=[1, 6]),
            axis=alt.Axis(values=[1, 3, 6], labelExpr="datum.label + ' 月'")),
    y=alt.Y("orders:Q", title=None, scale=alt.Scale(domain=[0, 120]),
            axis=alt.Axis(values=[0, 40, 80, 120])),
)
line = base.mark_line(strokeWidth=2.4, point=alt.OverlayMarkDef(size=31, filled=True))
chart = line.properties(width=239, height=116).facet(
    alt.Facet("region:N", title=None, sort=list(series), header=alt.Header(labelAnchor="start")),
    data=data,
    columns=2,
    spacing=26,
    title=alt.Title("中區訂單成長最快", subtitle="各區每月訂單數，共用同一縱軸尺度（示意）"),
)
