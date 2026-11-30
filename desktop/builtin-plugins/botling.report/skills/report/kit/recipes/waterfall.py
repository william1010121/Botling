"""Decompose a total into signed changes and a cumulative endpoint."""
import matplotlib.pyplot as plt


def plot(start, changes, *, ylabel, start_label="Start", end_label="Total"):
    """Draw a starting value and (label, signed change) rows. Return the figure."""
    changes = list(changes)
    fig, ax = plt.subplots(figsize=(7.2, 3.5), layout="constrained")
    width = 0.58
    running = start
    levels = [0, start]

    def draw_bar(x, bottom, value, color, label):
        ax.bar(x, value, bottom=bottom, width=width, color=color, alpha=0.85)
        ax.annotate(label, (x, bottom + value), xytext=(0, 5 if value >= 0 else -5),
                    textcoords="offset points", ha="center", va="bottom" if value >= 0 else "top")

    draw_bar(0, 0, start, "C5", f"{start:g}")
    for i, (label, delta) in enumerate(changes, start=1):
        ax.hlines(running, i - 1 + width / 2, i - width / 2, color="C5", linestyle=":")
        draw_bar(i, running, delta, "C0" if delta >= 0 else "C1", f"{delta:+g}")
        running += delta
        levels.append(running)
    last = len(changes) + 1
    ax.hlines(running, last - 1 + width / 2, last - width / 2, color="C5", linestyle=":")
    draw_bar(last, 0, running, "C5", f"{running:g}")
    ax.set_xticks(range(last + 1), [start_label, *(name for name, _ in changes), end_label])
    low, high = min(levels), max(levels)
    padding = 0.13 * (high - low or 1)
    ax.set(ylabel=ylabel, ylim=(low - padding, high + padding))
    ax.axhline(0, color=plt.rcParams["xtick.color"], linewidth=0.8)
    ax.grid(False, axis="x")
    return fig
