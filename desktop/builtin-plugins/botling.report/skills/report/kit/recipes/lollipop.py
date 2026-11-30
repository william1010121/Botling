"""Rank category values using a shared zero baseline."""
import matplotlib.pyplot as plt


def plot(rows, *, xlabel):
    """Draw (label, value) rows from largest to smallest. Return the figure."""
    rows = sorted(rows, key=lambda row: row[1], reverse=True)
    if not rows:
        raise ValueError("Provide at least one category")
    labels, values = zip(*rows)
    y = range(len(rows))
    fig, ax = plt.subplots(figsize=(7.2, max(2.6, 0.42 * len(rows) + 0.9)),
                           layout="constrained")
    ax.hlines(y, 0, values, color="C5")
    ax.scatter(values, y, color="C0", zorder=3)
    for row, value in zip(y, values):
        sign = 1 if value >= 0 else -1
        ax.annotate(f"{value:g}", (value, row), xytext=(7 * sign, 0),
                    textcoords="offset points", ha="left" if sign > 0 else "right", va="center")
    ax.set_yticks(y, labels)
    ax.set(xlabel=xlabel, ylim=(len(rows) - 0.5, -0.5))
    ax.axvline(0, color=plt.rcParams["ytick.color"], linewidth=0.8)
    ax.margins(x=0.17)
    ax.grid(False, axis="y")
    return fig
