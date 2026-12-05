"""Small multiples on shared axes: the series that matters in colour, its peers as grey context."""
import json
import sys

import plotly.graph_objects as go
from plotly.subplots import make_subplots
from mkplotly import C, INK, tint

d = json.load(open(sys.argv[1], encoding="utf-8"))["facets"]
names = list(d["series"])
fig = make_subplots(rows=2, cols=2, shared_xaxes=True, shared_yaxes=True,
                    horizontal_spacing=0.06, vertical_spacing=0.18)
for i, name in enumerate(names):
    r, c = i // 2 + 1, i % 2 + 1
    for other in names:  # grey context: the other regions in every panel
        if other != name:
            fig.add_scatter(x=d["x"], y=d["series"][other], mode="lines", row=r, col=c,
                            line=dict(color=tint(C[5], 0.38), width=1.2))
    hot = name == d["highlight"]
    col = C[0] if hot else INK["muted"]
    ys = d["series"][name]
    fig.add_scatter(x=d["x"], y=ys, mode="lines", row=r, col=c, fill="tozeroy",
                    fillcolor=tint(C[0], 0.14) if hot else tint(C[5], 0.08),
                    line=dict(color=col, width=2.6))
    fig.add_scatter(x=[d["x"][-1]], y=[ys[-1]], mode="markers+text", row=r, col=c,
                    marker=dict(size=7, color=col), text=[f"{ys[-1]}"], textposition="middle right",
                    textfont=dict(color=col, size=13))
    axis = "" if i == 0 else str(i + 1)
    fig.add_annotation(xref=f"x{axis} domain", yref=f"y{axis} domain", x=0, y=1, yshift=8, xanchor="left",
                       yanchor="bottom", text=f"<b>{name}</b>" if hot else name,
                       font=dict(size=13.5, color=C[0] if hot else INK["text"]))
fig.update_xaxes(tickvals=[1, 3, 6], ticktext=["1 月", "3 月", "6 月"], range=[0.55, 6.7])
fig.update_yaxes(range=d["y_domain"], tickvals=[50, 100], ticklabelposition="outside")
fig.update_layout(width=640, height=420, margin=dict(t=118, r=14),
                  title=dict(text=d["title"], subtitle=dict(text=d["subtitle"])))
