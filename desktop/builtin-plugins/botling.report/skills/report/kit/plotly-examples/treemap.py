"""Treemap: one tinted colour per group, labels and values inside the tiles."""
import json
import sys

import plotly.graph_objects as go
from mkplotly import C, INK, tint

d = json.load(open(sys.argv[1], encoding="utf-8"))["treemap"]
hue = dict(zip(d["groups"], [C[0], C[1], C[2], C[5]]))
total = sum(v for items in d["groups"].values() for _, v in items)
ids, labels, parents, values, colors, texts = [], [], [], [], [], []
for g, items in d["groups"].items():
    gsum = sum(v for _, v in items)
    ids.append(g); labels.append(g); parents.append(""); values.append(gsum)
    colors.append("rgba(0,0,0,0)")
    texts.append(f"<b>{g}</b>  {gsum / total:.0%}")
    for name, v in items:
        ids.append(f"{g}/{name}"); labels.append(name); parents.append(g); values.append(v)
        colors.append(tint(hue[g], 0.30 if v / total > 0.1 else 0.18))
        texts.append(f"<b>{name}</b><br>{v}")
fig = go.Figure(go.Treemap(
    ids=ids, labels=labels, parents=parents, values=values, branchvalues="total",
    text=texts, texttemplate="%{text}", textposition="top left", insidetextfont=dict(size=13.5),
    marker=dict(colors=colors, line=dict(width=2, color=INK["surface"]), pad=dict(t=26, l=0, r=0, b=0),
                cornerradius=5),
    tiling=dict(pad=3), maxdepth=2, sort=True,
    textfont=dict(size=13.5, color=INK["text"]),
))
fig.update_layout(width=640, height=410, margin=dict(l=2, r=2, t=74, b=2),
                  title=dict(text=d["title"], subtitle=dict(text=d["subtitle"])))
