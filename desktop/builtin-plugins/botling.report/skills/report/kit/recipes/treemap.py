"""Squarified treemap with optional parent groups."""
from math import isfinite

import matplotlib.pyplot as plt
from matplotlib.patches import Patch, Rectangle


def _worst_ratio(row, side):
    area = sum(row)
    return max(side**2 * max(row) / area**2, area**2 / (side**2 * min(row)))


def _squarify(items, x, y, width, height):
    """Yield (label, value, rectangle) with area proportional to value."""
    ordered = sorted(items, key=lambda item: item[1], reverse=True)
    factor = width * height / sum(value for _, value in ordered)
    remaining = [(label, value, value * factor) for label, value in ordered]
    while remaining:
        side = min(width, height)
        count = 1
        areas = [remaining[0][2]]
        for _, _, area in remaining[1:]:
            candidate = [*areas, area]
            if _worst_ratio(candidate, side) > _worst_ratio(areas, side):
                break
            areas = candidate
            count += 1

        strip = sum(areas) / side
        offset = 0
        for label, value, area in remaining[:count]:
            length = area / strip
            if width >= height:
                yield label, value, (x, y + offset, strip, length)
            else:
                yield label, value, (x + offset, y, length, strip)
            offset += length
        if width >= height:
            x += strip
            width -= strip
        else:
            y += strip
            height -= strip
        remaining = remaining[count:]


def plot(groups):
    """Draw {group: [(label, positive value), ...]} using rectangular area. Return the figure."""
    groups = {name: list(items) for name, items in groups.items()}
    if not groups or any(not items or any(not isfinite(v) or v <= 0 for _, v in items)
                         for items in groups.values()):
        raise ValueError("Every group needs finite, positive values")

    fig, ax = plt.subplots(figsize=(7.2, 3.6), layout="constrained")
    ax.set(xlim=(0, 2), ylim=(1, 0), aspect="equal")
    ax.set_axis_off()
    totals = [(name, sum(value for _, value in items)) for name, items in groups.items()]
    parent_tiles = list(_squarify(totals, 0, 0, 2, 1))
    labels = []
    for i, (name, _, bounds) in enumerate(parent_tiles):
        color = f"C{i % 6}"
        x, y, w, h = bounds
        ax.add_patch(Rectangle((x, y), w, h, fill=False, edgecolor=color, linewidth=1.2))
        for label, value, (rx, ry, rw, rh) in _squarify(groups[name], *bounds):
            # Leave transparent gutters so the report background separates adjacent tiles.
            inset = min(0.006, rw / 5, rh / 5)
            tile = Rectangle((rx + inset, ry + inset), rw - 2 * inset, rh - 2 * inset,
                             facecolor=color, alpha=0.16)
            ax.add_patch(tile)
            text = ax.text(rx + rw / 2, ry + rh / 2, f"{label}\n{value:g}",
                           ha="center", va="center", in_layout=False)
            labels.append((tile, text))

    if len(groups) > 1:
        handles = [Patch(color=f"C{i % 6}", alpha=0.5, label=f"{name} {total:g}")
                   for i, (name, total, _) in enumerate(parent_tiles)]
        ax.legend(handles=handles, loc="upper center", bbox_to_anchor=(0.5, -0.02),
                  ncol=min(len(handles), 3))
    # If a label cannot fit at full size, leave it for the source table.
    fig.canvas.draw()
    for tile, text in labels:
        box = tile.get_window_extent()
        label_box = text.get_window_extent()
        if label_box.width + 8 > box.width or label_box.height + 8 > box.height:
            text.remove()
    return fig
