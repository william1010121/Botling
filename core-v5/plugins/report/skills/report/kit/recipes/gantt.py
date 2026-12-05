"""Gantt chart for numeric dates, elapsed time, or planned training epochs."""
from math import isfinite

import matplotlib.pyplot as plt

try:
    from . import _style
except ImportError:  # imported as a top-level module
    import _style


def plot(tasks, *, xlabel, dependencies=(), milestones=(), title=None, subtitle=None,
         duration_label=None):
    """Draw (label, start, end) tasks and (label, time) milestones. Dependencies use task names.

    duration_label: optional format such as "{:g} days" to print each task's length on or beside its bar.
    """
    tasks, milestones = list(tasks), list(milestones)
    if not tasks or any(not (isfinite(start) and isfinite(end) and end > start)
                        for _, start, end in tasks):
        raise ValueError("Tasks need finite start and end values with end > start")
    rows = [label for label, _, _ in tasks] + [label for label, _ in milestones]
    if len(rows) != len(set(rows)) or any(not isfinite(time) for _, time in milestones):
        raise ValueError("Use unique labels and finite milestone times")

    fig, ax = plt.subplots(figsize=(7.2, max(2.6, 0.5 * len(rows) + 1.0)), layout="constrained")
    _style.quiet_axes(ax, grid="x")
    positions = {name: i for i, name in enumerate(rows)}
    spans = {name: (start, end) for name, start, end in tasks}
    lo = min([start for _, start, _ in tasks] + [time for _, time in milestones])
    hi = max([end for _, _, end in tasks] + [time for _, time in milestones])
    span = hi - lo or 1
    ax.set(xlim=(lo - 0.02 * span, hi + 0.05 * span), ylim=(len(rows) - 0.4, -0.6))
    half = 0.24
    bar_color = _style.color("C0")
    bars = []
    for label, start, end in tasks:
        bar = _style.RoundedBar((start, positions[label] - half), end - start, 2 * half,
                                radius=4, facecolor=bar_color, zorder=3)
        ax.add_patch(bar)
        bars.append((bar, start, end, positions[label]))
    for label, time in milestones:
        ax.scatter(time, positions[label], marker="D", s=80, color=_style.color("C1"),
                   edgecolors=_style.ink("surface"), linewidths=2, zorder=4)
    muted = _style.ink("muted")
    for predecessor, successor in dependencies:
        p_start, p_end = spans[predecessor]
        start = spans[successor][0]
        # An elbow: drop from just inside the predecessor's end, then run right into the successor.
        drop = p_end - min(0.25 * (p_end - p_start), 0.025 * span)
        ax.annotate("", xy=(start, positions[successor]), xytext=(drop, positions[predecessor] + half),
                    arrowprops={"arrowstyle": "-|>,head_length=0.45,head_width=0.22", "color": muted,
                                "linewidth": 1.1, "shrinkA": 0, "shrinkB": 1.5,
                                "connectionstyle": "angle,angleA=-90,angleB=180,rad=4"},
                    zorder=2)
    if duration_label:
        fig.canvas.draw()
        renderer = fig.canvas.get_renderer()
        for bar, start, end, row in bars:
            text = ax.annotate(duration_label.format(end - start), (start, row), xytext=(8, 0),
                               textcoords="offset points", ha="left", va="center",
                               color=_style.on_fill(bar_color), fontsize=11.5, zorder=5)
            room = bar.get_window_extent(renderer).x1 - renderer.points_to_pixels(6)
            if text.get_window_extent(renderer).x1 > room:
                text.set_position((end, row))
                text.xyann = (6, 0)
                text.set_color(muted)
    ax.set_yticks(range(len(rows)), rows)
    ax.tick_params(axis="y", labelcolor=_style.ink("text"), labelsize=12)
    ax.set_xlabel(xlabel)
    return _style.finish(fig, title=title, subtitle=subtitle)
