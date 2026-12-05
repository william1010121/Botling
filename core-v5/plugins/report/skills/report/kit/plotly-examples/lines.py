"""Multi-series line with direct end labels (no legend)."""
import json
import sys

import plotly.graph_objects as go
from mkplotly import C, INK, ynote

d = json.load(open(sys.argv[1], encoding="utf-8"))["lines"]
colour = {"C0": C[0], "C1": C[1], "C5": C[5]}
fig = go.Figure()
for name, ys in d["series"].items():
    c = colour[d["colors"][name]]
    lead = name == "方案 A"
    fig.add_scatter(x=d["x"], y=ys, mode="lines+markers", line=dict(color=c, width=3 if lead else 2.2),
                    marker=dict(size=7 if lead else 6, color=c))
    fig.add_annotation(x=d["x"][-1], y=ys[-1], text=f"<b>{name}</b>  {ys[-1]}%" if lead else f"{name}  {ys[-1]}%",
                       xanchor="left", xshift=10, font=dict(color=c if lead else INK["muted"]))
fig.update_layout(
    width=640, height=370, margin=dict(r=110),
    title=dict(text=d["title"], subtitle=dict(text=d["subtitle"])),
    xaxis=dict(title=d["x_label"], tickvals=d["x"], range=[0.45, 8.3]),
    yaxis=dict(range=[60, 82], dtick=5),
)
ynote(fig, d["y_label"])
