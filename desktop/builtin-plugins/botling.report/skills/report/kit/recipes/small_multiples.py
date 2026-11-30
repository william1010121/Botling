"""Compare the same line chart across groups on shared axes."""
from math import ceil

import matplotlib.pyplot as plt
from matplotlib.ticker import MaxNLocator

try:
    from . import _style
except ImportError:  # imported as a top-level module
    import _style


def plot(panels, *, xlabel, ylabel, title=None, subtitle=None):
    """Draw (panel label, x values, y values) rows. Return the figure.

    Each panel highlights its own group and keeps the other groups as faint context lines.
    """
    panels = [(name, list(x), list(y)) for name, x, y in panels]
    if not panels:
        raise ValueError("Provide at least one panel")
    count = len(panels)
    cols = count if count <= 3 else 2 if count == 4 else 3
    rows = ceil(count / cols)
    width = 7.2 if cols > 1 else 5.4
    fig, axes = plt.subplots(rows, cols, sharex=True, sharey=True, squeeze=False,
                             figsize=(width, 2.45 * rows + 0.75), layout="constrained")
    context = _style.tint("C5", 0.38 if _style.mode() == "light" else 0.6)
    main = _style.color("C0")
    surface = _style.ink("surface")
    xs = [v for _, x, _ in panels for v in x]
    ys = [v for _, _, y in panels for v in y]
    integers = all(float(v).is_integer() for v in ys)
    y_min, y_max = min(ys), max(ys)
    y_pad = 0.08 * ((y_max - y_min) or max(abs(y_max), 1))
    axes[0, 0].set_ylim(y_min - y_pad, y_max + y_pad)
    span = (max(xs) - min(xs)) or 1
    for index, ax in enumerate(axes.flat):
        if index >= count:
            ax.set_visible(False)
            continue
        _style.quiet_axes(ax, grid="y")
        name, x, y = panels[index]
        for other, (_, ox, oy) in enumerate(panels):
            if other != index:
                ax.plot(ox, oy, color=context, linewidth=1.3, clip_on=True, zorder=2)
        ax.plot(x, y, color=main, linewidth=2.2, zorder=3)
        ax.scatter(x[-1:], y[-1:], s=46, color=main, edgecolors=surface, linewidths=2, zorder=4)
        ax.annotate(_style.num(y[-1]), (x[-1], y[-1]), xytext=(7, 0), textcoords="offset points",
                    ha="left", va="center", color=_style.ink("text"), fontsize=11.5,
                    path_effects=_style.halo(), zorder=5)
        ax.set_title(name, loc="left", fontsize=12.5, pad=8)
        ax.set_xlim(min(xs) - 0.04 * span, max(xs) + 0.16 * span)
        ax.tick_params(labelbottom=index // cols == rows - 1 or index + cols >= count)
        ax.yaxis.set_major_locator(MaxNLocator(nbins=4, integer=integers))
    fig.supxlabel(xlabel, color=_style.ink("muted"), fontsize=12)
    _style.unit_note(axes.flat[0], ylabel)
    return _style.finish(fig, title=title, subtitle=subtitle)
