"""Two-column Sankey for nonnegative transfers in a common unit."""
from math import isfinite

import matplotlib.pyplot as plt
from matplotlib.patches import PathPatch, Rectangle
from matplotlib.path import Path


def plot(flows, *, unit=""):
    """Draw (source label, destination label, positive amount) rows. Return the figure."""
    flows = list(flows)
    if not flows or any(not isfinite(amount) or amount <= 0 for _, _, amount in flows):
        raise ValueError("Provide at least one finite, positive flow")

    def totals_by_label(index):
        totals = {}
        for flow in flows:
            label = flow[index]
            totals[label] = totals.get(label, 0) + flow[2]
        return totals

    sources = totals_by_label(0)
    destinations = totals_by_label(1)
    total = sum(sources.values())
    gap = 0.04 * total
    height = total + gap * (max(len(sources), len(destinations)) - 1)
    colors = {name: f"C{i % 6}" for i, name in enumerate(sources)}
    fig, ax = plt.subplots(figsize=(7.2, max(3, 0.5 * max(len(sources), len(destinations)))),
                           layout="constrained")
    ax.set(xlim=(0, 1), ylim=(-gap, height + gap))
    ax.set_axis_off()

    def draw_nodes(totals, x, align, node_colors):
        cursor = (height - total - gap * (len(totals) - 1)) / 2
        bottom = {}
        offset = -0.018 if align == "right" else 0.018
        node_width = 0.024
        for name, amount in reversed(list(totals.items())):
            bottom[name] = cursor
            ax.add_patch(Rectangle((x - node_width / 2, cursor), node_width, amount,
                                   color=node_colors.get(name, "C5"), zorder=3))
            suffix = f" {unit}" if unit else ""
            ax.text(x + offset, cursor + amount / 2, f"{name}\n{amount:g}{suffix}",
                    ha=align, va="center")
            cursor += amount + gap
        return bottom

    left_x, right_x = 0.25, 0.75
    left = draw_nodes(sources, left_x, "right", colors)
    right = draw_nodes(destinations, right_x, "left", {})
    for source, destination, amount in reversed(flows):
        y0, y1 = left[source], right[destination]
        points = [(left_x, y0), (0.46, y0), (0.54, y1), (right_x, y1),
                  (right_x, y1 + amount), (0.54, y1 + amount), (0.46, y0 + amount),
                  (left_x, y0 + amount), (left_x, y0)]
        codes = [Path.MOVETO, *([Path.CURVE4] * 3), Path.LINETO,
                 *([Path.CURVE4] * 3), Path.CLOSEPOLY]
        ax.add_patch(PathPatch(Path(points, codes), facecolor=colors[source], alpha=0.42))
        left[source] += amount
        right[destination] += amount
    return fig
