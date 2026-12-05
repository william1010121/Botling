"""Compare two paired observations measured on the same scale."""
import matplotlib.pyplot as plt

try:
    from . import _style
except ImportError:  # imported as a top-level module
    import _style


def plot(rows, *, xlabel, series=("Before", "After"), title=None, subtitle=None, fmt="{:g}"):
    """Draw (label, first value, second value) rows. Return the figure. fmt formats the end labels."""
    rows = list(rows)
    if not rows:
        raise ValueError("Provide at least one paired observation")
    labels, first, second = zip(*rows)
    y = range(len(rows))
    fig, ax = plt.subplots(figsize=(7.2, max(2.6, 0.5 * len(rows) + 1.3)), layout="constrained")
    _style.quiet_axes(ax, grid="x")
    surface = _style.ink("surface")
    bar = _style.tint("C5", 0.45 if _style.mode() == "light" else 0.7)
    ax.hlines(y, first, second, color=bar, linewidth=5, capstyle="round", zorder=2)
    # The first end is a ring and the second a filled dot: shape tells them apart, not only colour.
    ax.scatter(first, y, s=80, facecolors=surface, edgecolors=_style.color("C0"), linewidths=2,
               label=series[0], zorder=3)
    ax.scatter(second, y, s=110, color=_style.color("C0"), edgecolors=surface, linewidths=2,
               label=series[1], zorder=4)
    muted = _style.ink("muted")
    for row, a, b in zip(y, first, second):
        low, high = min(a, b), max(a, b)
        ax.annotate(_style.num(high, fmt), (high, row), xytext=(10, 0), textcoords="offset points",
                    ha="left", va="center", color=muted, fontsize=11.5, path_effects=_style.halo())
        if low != high:
            ax.annotate(_style.num(low, fmt), (low, row), xytext=(-10, 0), textcoords="offset points",
                        ha="right", va="center", color=muted, fontsize=11.5, path_effects=_style.halo())
    ax.set_yticks(y, labels)
    ax.tick_params(axis="y", labelcolor=_style.ink("text"), labelsize=12)
    ax.set(xlabel=xlabel, ylim=(len(rows) - 0.45, -0.55))
    ax.margins(x=0.09)
    _style.key(ax, handletextpad=0.3, markerscale=0.9)
    return _style.finish(fig, title=title, subtitle=subtitle)
