"""Gantt chart for numeric dates, elapsed time, or planned training epochs."""
from math import isfinite

import matplotlib.pyplot as plt


def plot(tasks, *, xlabel, dependencies=(), milestones=()):
    """Draw (label, start, end) tasks and (label, time) milestones. Dependencies use task names."""
    tasks, milestones = list(tasks), list(milestones)
    if not tasks or any(not (isfinite(start) and isfinite(end) and end > start)
                        for _, start, end in tasks):
        raise ValueError("Tasks need finite start and end values with end > start")
    rows = [label for label, _, _ in tasks] + [label for label, _ in milestones]
    if len(rows) != len(set(rows)) or any(not isfinite(time) for _, time in milestones):
        raise ValueError("Use unique labels and finite milestone times")

    fig, ax = plt.subplots(figsize=(7.2, max(2.8, 0.46 * len(rows) + 0.85)),
                           layout="constrained")
    positions = {name: i for i, name in enumerate(rows)}
    spans = {name: (start, end) for name, start, end in tasks}
    for label, start, end in tasks:
        ax.broken_barh([(start, end - start)], (positions[label] - 0.18, 0.36),
                       facecolors="C0", alpha=0.8)
    for label, time in milestones:
        ax.scatter(time, positions[label], marker="D", color="C1", zorder=3)
    for predecessor, successor in dependencies:
        end = spans[predecessor][1]
        start = spans[successor][0]
        ax.annotate("", xy=(start, positions[successor] - 0.18),
                    xytext=(end, positions[predecessor] + 0.18),
                    arrowprops={"arrowstyle": "->", "color": plt.rcParams["text.color"],
                                "linewidth": 0.9, "shrinkA": 0, "shrinkB": 0})
    ax.set_yticks(range(len(rows)), rows)
    ax.set(xlabel=xlabel, ylim=(len(rows) - 0.5, -0.5))
    ax.grid(False, axis="y")
    return fig
