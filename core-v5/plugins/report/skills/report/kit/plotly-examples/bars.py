"""Sorted horizontal bars: one accent, the rest grey, values written at the bar ends."""
import json
import sys

import plotly.graph_objects as go
from mkplotly import C, INK, tint

d = json.load(open(sys.argv[1], encoding="utf-8"))["bars"]
rows = sorted(d["rows"], key=lambda r: r[1])
fig = go.Figure(go.Bar(
    orientation="h", y=[r[0] for r in rows], x=[r[1] for r in rows],
    marker=dict(color=[C[0] if r[0] == d["highlight"] else tint(C[5], 0.72) for r in rows]),
    text=[f"<b>{r[1]}</b> 分" if r[0] == d["highlight"] else f"{r[1]} 分" for r in rows],
    textfont=dict(color=[INK["text"] if r[0] == d["highlight"] else INK["muted"] for r in rows]),
))
fig.update_layout(
    width=640, height=280, bargap=0.38, margin=dict(r=40),
    title=dict(text=d["title"], subtitle=dict(text=d["subtitle"])),
    xaxis=dict(visible=False, range=[0, 47]),
    yaxis=dict(showgrid=False, ticklabelposition="outside", tickfont=dict(size=13.5, color=INK["text"]), ticksuffix="  "),
)
