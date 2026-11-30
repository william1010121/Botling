"""Compare the same line chart across groups on shared axes."""
from math import ceil

import matplotlib.pyplot as plt


def plot(panels, *, xlabel, ylabel):
    """Draw (panel label, x values, y values) rows. Return the figure."""
    panels = list(panels)
    if not panels:
        raise ValueError("Provide at least one panel")
    cols = min(2, len(panels))
    rows = ceil(len(panels) / cols)
    fig, axes = plt.subplots(rows, cols, sharex=True, sharey=True, squeeze=False,
                             figsize=(3.7 * cols, 2.25 * rows + 0.5), layout="constrained")
    for index, ax in enumerate(axes.flat):
        if index >= len(panels):
            ax.set_visible(False)
            continue
        name, x, y = panels[index]
        ax.plot(x, y, color="C0", marker="o", markersize=4)
        ax.set_title(name, loc="left")
        ax.tick_params(labelbottom=True)
    fig.supxlabel(xlabel)
    fig.supylabel(ylabel)
    return fig
