"""Sankey: flows tinted by their source, node totals in the labels."""
import json
import sys

import plotly.graph_objects as go
from mkplotly import C, INK, tint

d = json.load(open(sys.argv[1], encoding="utf-8"))["sankey"]
# Node order decides the order of the bands at each node: list them top to bottom to avoid crossings.
nodes = ["電子郵件", "網頁表單", "電話", "第一線", "技術支援", "當日結案", "隔日結案", "轉研發"]
inflow = {n: sum(v for _, t, v in d["flows"] if t == n) for n in nodes}
outflow = {n: sum(v for s, _, v in d["flows"] if s == n) for n in nodes}
size = {n: max(inflow[n], outflow[n]) for n in nodes}
colour = {"網頁表單": C[5], "電子郵件": C[5], "電話": C[5], "第一線": C[0], "技術支援": C[1],
          "當日結案": C[2], "隔日結案": C[2], "轉研發": C[4]}
x = {"網頁表單": 0.001, "電子郵件": 0.001, "電話": 0.001, "第一線": 0.5, "技術支援": 0.62,
     "當日結案": 0.999, "隔日結案": 0.999, "轉研發": 0.999}
y = {"電子郵件": 0.12, "網頁表單": 0.5, "電話": 0.88, "第一線": 0.36, "技術支援": 0.86,
     "當日結案": 0.25, "隔日結案": 0.68, "轉研發": 0.93}
idx = {n: i for i, n in enumerate(nodes)}
fig = go.Figure(go.Sankey(
    arrangement="fixed",
    node=dict(label=[f"{n}  {size[n]:,}" for n in nodes], color=[colour[n] for n in nodes],
              x=[x[n] for n in nodes], y=[y[n] for n in nodes],
              pad=22, thickness=14, line=dict(width=0)),
    link=dict(source=[idx[s] for s, _, _ in d["flows"]], target=[idx[t] for _, t, _ in d["flows"]],
              value=[v for *_, v in d["flows"]],
              color=[tint(colour[s], 0.30 if colour[s] == C[5] else 0.24) for s, t, _ in d["flows"]]),
))
fig.update_layout(width=640, height=400, margin=dict(l=2, r=2, t=96, b=8),
                  title=dict(text=d["title"], subtitle=dict(text=d["subtitle"])))
