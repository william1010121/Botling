"""Decompose a total into signed changes and a cumulative endpoint."""
import matplotlib.pyplot as plt

try:
    from . import _style
except ImportError:  # imported as a top-level module
    import _style


def plot(start, changes, *, ylabel, start_label="Start", end_label="Total", title=None, subtitle=None):
    """Draw a starting value and (label, signed change) rows. Return the figure."""
    changes = list(changes)
    fig, ax = plt.subplots(figsize=(7.2, 3.7), layout="constrained")
    _style.quiet_axes(ax, grid="y")
    width = 0.44
    running = start
    levels = [0, start]
    surface_text = _style.ink("text")
    connector = _style.ink("faint")

    def draw_bar(x, bottom, value, color, label, anchored):
        ax.add_patch(_style.RoundedBar((x - width / 2, bottom), width, value, radius=3.5,
                                       ends="y" if anchored else "all", facecolor=color, zorder=3))
        up = value >= 0
        ax.annotate(label, (x, bottom + value), xytext=(0, 6 if up else -6), textcoords="offset points",
                    ha="center", va="bottom" if up else "top", color=surface_text, fontsize=11.5,
                    path_effects=_style.halo(), zorder=5)

    total_color = _style.neutral()
    draw_bar(0, 0, start, total_color, _style.num(start), True)
    for i, (label, delta) in enumerate(changes, start=1):
        ax.hlines(running, i - 1 + width / 2, i - width / 2, color=connector, linewidth=1, zorder=2)
        draw_bar(i, running, delta, _style.color("C0" if delta >= 0 else "C1"),
                 _style.num(delta, "{:+g}"), False)
        running += delta
        levels.append(running)
    last = len(changes) + 1
    ax.hlines(running, last - 1 + width / 2, last - width / 2, color=connector, linewidth=1, zorder=2)
    draw_bar(last, 0, running, total_color, _style.num(running), True)
    ax.set_xticks(range(last + 1), [start_label, *(name for name, _ in changes), end_label])
    ax.tick_params(axis="x", labelcolor=surface_text, labelsize=12)
    low, high = min(levels), max(levels)
    padding = 0.16 * (high - low or 1)
    ax.set(xlim=(-0.6, last + 0.6), ylim=(min(0, low) - padding, max(0, high) + padding))
    ax.axhline(0, color=_style.ink("line"), linewidth=1.1, zorder=2.5)
    _style.unit_note(ax, ylabel)
    return _style.finish(fig, title=title, subtitle=subtitle)
