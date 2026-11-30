"""Rank category values using a shared zero baseline."""
import matplotlib.pyplot as plt

try:
    from . import _style
except ImportError:  # imported as a top-level module
    import _style


def plot(rows, *, xlabel, title=None, subtitle=None, fmt="{:g}"):
    """Draw (label, value) rows from largest to smallest. Return the figure. fmt formats the value labels."""
    rows = sorted(rows, key=lambda row: row[1], reverse=True)
    if not rows:
        raise ValueError("Provide at least one category")
    labels, values = zip(*rows)
    y = range(len(rows))
    fig, ax = plt.subplots(figsize=(7.2, max(2.6, 0.46 * len(rows) + 1.0)), layout="constrained")
    _style.quiet_axes(ax, grid="x")
    ax.hlines(y, 0, values, color=_style.soft("C0"), linewidth=2.4, capstyle="butt", zorder=2)
    ax.scatter(values, y, s=90, color=_style.color("C0"), edgecolors=_style.ink("surface"),
               linewidths=2, zorder=3)
    for row, value in zip(y, values):
        sign = 1 if value >= 0 else -1
        ax.annotate(_style.num(value, fmt), (value, row), xytext=(10 * sign, 0), textcoords="offset points",
                    ha="left" if sign > 0 else "right", va="center", color=_style.ink("text"),
                    fontsize=11.5, path_effects=_style.halo())
    ax.set_yticks(y, labels)
    ax.tick_params(axis="y", labelcolor=_style.ink("text"), labelsize=12)
    ax.set(xlabel=xlabel, ylim=(len(rows) - 0.45, -0.55))
    ax.axvline(0, color=_style.ink("line"), linewidth=1.1, zorder=1.5)
    ax.margins(x=0.12)
    return _style.finish(fig, title=title, subtitle=subtitle)
