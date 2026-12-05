"""Two-column Sankey for nonnegative transfers in a common unit."""
from math import isfinite

import matplotlib.pyplot as plt
from matplotlib.patches import PathPatch
from matplotlib.path import Path

try:
    from . import _style
except ImportError:  # imported as a top-level module
    import _style


def plot(flows, *, unit="", title=None, subtitle=None):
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
    if sources.keys() & destinations.keys():
        raise ValueError("The mkfig Sankey draws two stages only. Use Plotly for intermediate nodes.")
    total = sum(sources.values())
    rows = max(len(sources), len(destinations))
    gap = 0.06 * total
    height = total + gap * (rows - 1)
    colors = {name: _style.color(f"C{i % 5}") for i, name in enumerate(sources)}
    fig, ax = plt.subplots(figsize=(7.2, max(3.2, 0.62 * rows + 1.4)), layout="constrained")
    ax.set(xlim=(0, 1), ylim=(-gap * 0.4, height + gap * 0.4))
    ax.set_axis_off()

    node_width = 0.014
    left_x, right_x = 0.22, 0.78
    suffix = f" {unit}" if unit else ""
    surface = _style.ink("surface")
    labels = []

    def draw_nodes(totals, x, side, node_colors):
        cursor = (height - total - gap * (len(totals) - 1)) / 2
        bottom = {}
        bar_x = x - node_width if side == "left" else x
        text_x = bar_x - 0.012 if side == "left" else bar_x + node_width + 0.012
        align = "right" if side == "left" else "left"
        for name, amount in reversed(list(totals.items())):
            bottom[name] = cursor
            ax.add_patch(_style.RoundedBar((bar_x, cursor), node_width, amount, radius=2.2,
                                           facecolor=node_colors.get(name, _style.ink("faint")),
                                           zorder=3))
            middle = cursor + amount / 2
            name_text = ax.annotate(name, (text_x, middle), xytext=(0, 1.5), textcoords="offset points",
                                    ha=align, va="bottom", color=_style.ink("text"), fontsize=12.5,
                                    path_effects=_style.semibold(width=0.45))
            value_text = ax.annotate(_style.num(amount) + suffix, (text_x, middle), xytext=(0, -1.5),
                                     textcoords="offset points", ha=align, va="top",
                                     color=_style.ink("muted"), fontsize=11.5)
            labels.append((name_text, value_text, amount, align))
            cursor += amount + gap
        return bottom

    left = draw_nodes(sources, left_x, "left", colors)
    right = draw_nodes(destinations, right_x, "right", {})
    middle_x = (left_x + right_x) / 2
    flow_tint = 0.34 if _style.mode() == "light" else 0.5
    for source, destination, amount in reversed(flows):
        y0, y1 = left[source], right[destination]
        points = [(left_x, y0), (middle_x, y0), (middle_x, y1), (right_x, y1),
                  (right_x, y1 + amount), (middle_x, y1 + amount), (middle_x, y0 + amount),
                  (left_x, y0 + amount), (left_x, y0)]
        codes = [Path.MOVETO, *([Path.CURVE4] * 3), Path.LINETO,
                 *([Path.CURVE4] * 3), Path.CLOSEPOLY]
        # Solid tints with a hairline surface edge: crossings stay crisp instead of mixing into mud.
        ax.add_patch(PathPatch(Path(points, codes), facecolor=_style.tint(colors[source], flow_tint),
                               edgecolor=surface, linewidth=0.9, zorder=2))
        left[source] += amount
        right[destination] += amount

    # A node too short for two lines gets one: "Name  12 kg".
    fig.canvas.draw()
    renderer = fig.canvas.get_renderer()
    per_unit = ax.transData.transform((0, 1))[1] - ax.transData.transform((0, 0))[1]
    for name_text, value_text, amount, align in labels:
        need = name_text.get_window_extent(renderer).height + value_text.get_window_extent(renderer).height
        if amount * per_unit < need * 0.9:
            name_text.set_va("center")
            value_text.set_va("center")
            name_text.set_position((0, 0))
            width = name_text.get_window_extent(renderer).width / renderer.points_to_pixels(1) + 6
            if align == "left":
                value_text.set_position((width, 0))
            else:  # right-aligned: the value sits outermost-right, the name moves left of it
                value_text.set_position((0, 0))
                name_text.set_position((-(value_text.get_window_extent(renderer).width
                                           / renderer.points_to_pixels(1) + 6), 0))
    return _style.finish(fig, title=title, subtitle=subtitle)
