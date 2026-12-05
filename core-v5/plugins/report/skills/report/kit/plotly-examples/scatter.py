"""Scatter with a least-squares line and one highlighted, labelled point."""
import json
import sys

import plotly.graph_objects as go
from mkplotly import C, INK, tint, ynote

d = json.load(open(sys.argv[1], encoding="utf-8"))["scatter"]
xs = [p[0] for p in d["points"]]
ys = [p[1] for p in d["points"]]
n = len(xs)
mx, my = sum(xs) / n, sum(ys) / n
slope = sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / sum((x - mx) ** 2 for x in xs)
icept = my - slope * mx
ss_res = sum((y - (icept + slope * x)) ** 2 for x, y in zip(xs, ys))
ss_tot = sum((y - my) ** 2 for y in ys)
r2 = 1 - ss_res / ss_tot
hi = d["highlight_index"]

fig = go.Figure()
fig.add_scatter(x=[10, 74], y=[icept + slope * 10, icept + slope * 74], mode="lines",
                line=dict(color=INK["faint"], width=1.8, dash="dash"))
fig.add_scatter(x=xs, y=ys, mode="markers",
                marker=dict(size=10, color=tint(C[0], 0.62), line=dict(width=1.2, color=C[0])))
fig.add_scatter(x=[xs[hi]], y=[ys[hi]], mode="markers",
                marker=dict(size=13, color=C[1], line=dict(width=2.5, color=INK["surface"])))
fig.add_annotation(x=xs[hi], y=ys[hi], text=d["highlight_label"], xanchor="right", yanchor="bottom",
                   xshift=-8, yshift=6, font=dict(color=C[1]))
fig.add_annotation(x=74, y=icept + slope * 74, text=f"每多 10 小時<br>約多 {slope * 10:.1f} 批<br>R² {r2:.2f}",
                   xanchor="left", xshift=6, align="left", font=dict(color=INK["muted"], size=12.5))
fig.update_layout(
    width=640, height=390, margin=dict(r=128),
    title=dict(text=d["title"], subtitle=dict(text=d["subtitle"])),
    xaxis=dict(title=d["x_label"], range=[4, 75], showgrid=True, dtick=10),
    yaxis=dict(range=[12, 99], dtick=15),
)
ynote(fig, d["y_label"])
