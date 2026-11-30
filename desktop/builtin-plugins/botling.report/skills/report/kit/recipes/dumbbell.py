"""Compare two paired observations measured on the same scale."""
import matplotlib.pyplot as plt


def plot(rows, *, xlabel, series=("Before", "After")):
    """Draw (label, first value, second value) rows. Return the figure."""
    rows = list(rows)
    if not rows:
        raise ValueError("Provide at least one paired observation")
    labels, first, second = zip(*rows)
    y = range(len(rows))
    fig, ax = plt.subplots(figsize=(7.2, max(2.6, 0.43 * len(rows) + 1.4)),
                           layout="constrained")
    ax.hlines(y, first, second, color="C5", linewidth=2)
    ax.scatter(first, y, facecolors="none", edgecolors="C0", marker="o", s=96,
               linewidths=1.5, label=series[0], zorder=3)
    ax.scatter(second, y, color="C1", marker="D", s=32, label=series[1], zorder=4)
    ax.set_yticks(y, labels)
    ax.set(xlabel=xlabel, ylim=(len(rows) - 0.5, -0.5))
    ax.grid(False, axis="y")
    ax.legend(loc="lower left", bbox_to_anchor=(0, 1), ncol=2, borderaxespad=0)
    return fig
