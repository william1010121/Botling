"""Squarified treemap with optional parent groups."""
from math import isfinite

import matplotlib.pyplot as plt
from matplotlib.patches import Patch

try:
    from . import _style
except ImportError:  # imported as a top-level module
    import _style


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


def plot(groups, *, title=None, subtitle=None):
    """Draw {group: [(label, positive value), ...]} using rectangular area. Return the figure."""
    groups = {name: list(items) for name, items in groups.items()}
    if not groups or any(not items or any(not isfinite(v) or v <= 0 for _, v in items)
                         for items in groups.values()):
        raise ValueError("Every group needs finite, positive values")

    fig, ax = plt.subplots(figsize=(7.2, 3.9), layout="constrained")
    ax.set(xlim=(0, 2), ylim=(1, 0), aspect="equal")
    ax.set_axis_off()
    totals = [(name, sum(value for _, value in items)) for name, items in groups.items()]
    parent_tiles = list(_squarify(totals, 0, 0, 2, 1))
    labels = []
    # One hue per group; the largest tile is the deepest step, smaller ones lighter tints of it.
    strongest, lightest = (0.74, 0.38) if _style.mode() == "light" else (0.88, 0.7)
    for i, (name, _, bounds) in enumerate(parent_tiles):
        base = _style.color(f"C{i % 5}")
        tiles = list(_squarify(groups[name], *bounds))
        for rank, (label, value, (rx, ry, rw, rh)) in enumerate(tiles):
            step = rank / (len(tiles) - 1) if len(tiles) > 1 else 0
            fill = _style.tint(base, strongest - (strongest - lightest) * step)
            # Leave transparent gutters so the report background separates adjacent tiles.
            inset = min(0.007, rw / 5, rh / 5)
            tile = _style.RoundedBar((rx + inset, ry + inset), rw - 2 * inset, rh - 2 * inset,
                                     radius=3.5, facecolor=fill)
            ax.add_patch(tile)
            ink = _style.on_fill(fill)
            name_text = ax.annotate(label, (rx + inset, ry + inset), xytext=(7, -6),
                                    textcoords="offset points", ha="left", va="top", color=ink,
                                    fontsize=12, path_effects=_style.semibold(ink, width=0.4),
                                    in_layout=False)
            value_text = ax.annotate(_style.num(value), (rx + inset, ry + inset), xytext=(7, -23),
                                     textcoords="offset points", ha="left", va="top", color=ink,
                                     alpha=0.82, fontsize=11.5, in_layout=False)
            labels.append((tile, name_text, value_text))

    if len(groups) > 1:
        handles = [Patch(color=_style.tint(f"C{i % 5}", strongest), label=f"{name}  {_style.num(total)}")
                   for i, (name, total, _) in enumerate(parent_tiles)]
        _style.key(ax, handles, ncol=min(len(handles), 4), handlelength=0.8, handleheight=0.8)
    # If a label cannot fit at full size, leave it for the source table.
    fig.canvas.draw()
    renderer = fig.canvas.get_renderer()
    pad = renderer.points_to_pixels(6)
    for tile, name_text, value_text in labels:
        box = tile.get_window_extent(renderer)
        name_box, value_box = name_text.get_window_extent(renderer), value_text.get_window_extent(renderer)
        if name_box.x1 + pad > box.x1 or value_box.x1 + pad > box.x1 or value_box.y0 - pad < box.y0:
            value_text.remove()
            if name_box.x1 + pad > box.x1 or name_box.y0 - pad < box.y0:
                name_text.remove()
    return _style.finish(fig, title=title, subtitle=subtitle)
