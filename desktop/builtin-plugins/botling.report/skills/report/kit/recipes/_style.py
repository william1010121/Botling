"""Shared look for the recipes (and any mkfig script): theme colours, tints, rounded bars, text halos,
a title/subtitle header and a horizontal unit note. Depends only on matplotlib."""
from matplotlib import patheffects, rcParams
from matplotlib.colors import to_hex, to_rgb
from matplotlib.patches import PathPatch, Rectangle
from matplotlib.path import Path
from matplotlib.transforms import IdentityTransform

# Mirrors mkfig.PAL; used when a recipe runs outside mkfig (mkfig's values win when it is importable).
_FALLBACK = {
    "light": {"surface": "#FFFFFF", "text": "#1C1C1F", "muted": "#5F5F68", "faint": "#8A8A93",
              "line": "#D4D4DA", "grid": "#ECECF0"},
    "dark": {"surface": "#1B1B1F", "text": "#EDEDF0", "muted": "#A0A0A8", "faint": "#7C7C85",
             "line": "#3A3A42", "grid": "#29292F"},
}


def mode():
    """'dark' when the current text colour is light, else 'light' (mkfig sets the text colour per theme)."""
    r, g, b = to_rgb(rcParams["text.color"])
    return "dark" if 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.5 else "light"


def ink(role="text"):
    """Theme colour for a non-data role: surface, text, muted, faint, line or grid."""
    try:
        from mkfig import PAL
        return PAL[mode()][role]
    except (ImportError, KeyError):
        return _FALLBACK[mode()][role]


def color(name):
    """Resolve 'C0'..'C5' (or any colour) to hex in the current theme."""
    if isinstance(name, str) and len(name) == 2 and name[0] == "C" and name[1].isdigit():
        cycle = rcParams["axes.prop_cycle"].by_key()["color"]
        return to_hex(cycle[int(name[1]) % len(cycle)])
    return to_hex(name)


def tint(name, amount):
    """Mix a colour toward the card surface: amount 1 keeps the colour, 0 is the surface."""
    c, s = to_rgb(color(name)), to_rgb(ink("surface"))
    return to_hex(tuple(amount * a + (1 - amount) * b for a, b in zip(c, s)))


def soft(name):
    """The secondary-mark tint of a colour (context lines, stems, the 'before' end), set per theme."""
    return tint(name, 0.42 if mode() == "light" else 0.55)


def neutral():
    """Strong neutral for totals and anchors: the text colour stepped toward the surface."""
    return tint(ink("text"), 0.6)


def num(value, fmt="{:g}"):
    """Format a number with a true minus sign (U+2212), as typeset tables do."""
    return fmt.format(value).replace("-", "\u2212")


def on_fill(fill):
    """White or near-black text, whichever reads better on the fill."""
    def channel(v):
        return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4
    r, g, b = (channel(v) for v in to_rgb(fill))
    lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
    on_white, on_dark = 1.05 / (lum + 0.05), (lum + 0.05) / 0.0621
    return "#FFFFFF" if on_white >= 0.6 * on_dark else "#1C1C1F"


def halo(width=3.2):
    """Path effect that rings text in the surface colour so it stays clean where it crosses a line."""
    return [patheffects.withStroke(linewidth=width, foreground=ink("surface"))]


def semibold(text_color=None, width=0.5, ring=False):
    """Faux semibold (the system CJK face ships a single weight to matplotlib)."""
    effects = halo()[:1] if ring else []
    effects.append(patheffects.withStroke(linewidth=width, foreground=text_color or ink("text")))
    return effects


def quiet_axes(ax, grid="y"):
    """No ticks, no spines except an optional baseline, hairline grid on the value axis only."""
    for side in ("top", "right", "left", "bottom"):
        ax.spines[side].set_visible(False)
    ax.tick_params(length=0)
    ax.grid(False)
    if grid in ("x", "y", "both"):
        ax.grid(True, axis=grid, color=ink("grid"), linewidth=0.9)
    ax.set_axisbelow(True)


class RoundedBar(Rectangle):
    """A Rectangle (same geometry and API) drawn with rounded corners of `radius` points.

    ends="all" rounds every corner; "y" rounds only the data end of a vertical bar (y + height);
    "x" only the data end of a horizontal bar (x + width). The baseline side stays square.
    """

    def __init__(self, xy, width, height, *, radius=4.0, ends="all", **kwargs):
        super().__init__(xy, width, height, **kwargs)
        self._radius, self._ends = radius, ends

    def draw(self, renderer):
        if not self.get_visible():
            return
        trans = self.get_data_transform()
        x, y, w, h = self.get_x(), self.get_y(), self.get_width(), self.get_height()
        (ax0, ay0), (ax1, ay1) = trans.transform([(x, y), (x + w, y + h)])
        left, right = min(ax0, ax1), max(ax0, ax1)
        bottom, top = min(ay0, ay1), max(ay0, ay1)
        r = min(renderer.points_to_pixels(self._radius), (right - left) / 2, (top - bottom) / 2)
        corners = {"lb": r, "rb": r, "rt": r, "lt": r}
        if self._ends == "y":
            far_top = ay1 >= ay0
            for key in (("lb", "rb") if far_top else ("lt", "rt")):
                corners[key] = 0
        elif self._ends == "x":
            far_right = ax1 >= ax0
            for key in (("lb", "lt") if far_right else ("rb", "rt")):
                corners[key] = 0
        path = _rounded_rect(left, bottom, right, top, corners)
        shape = PathPatch(path, transform=IdentityTransform())
        shape.update_from(self)
        shape.set_transform(IdentityTransform())
        shape.set_clip_box(self.get_clip_box())
        shape.set_clip_path(self.get_clip_path())
        shape.set_figure(self.figure)
        shape.draw(renderer)
        self.stale = False


def _rounded_rect(left, bottom, right, top, r):
    k = 0.5523
    verts, codes = [(left + r["lb"], bottom)], [Path.MOVETO]

    def corner(corner_xy, start, end, radius):
        if radius <= 0:
            verts.append(corner_xy)
            codes.append(Path.LINETO)
            return
        verts.append(start)
        codes.append(Path.LINETO)
        cx, cy = corner_xy
        c1 = (start[0] + (cx - start[0]) * k, start[1] + (cy - start[1]) * k)
        c2 = (end[0] + (cx - end[0]) * k, end[1] + (cy - end[1]) * k)
        verts.extend([c1, c2, end])
        codes.extend([Path.CURVE4] * 3)

    corner((right, bottom), (right - r["rb"], bottom), (right, bottom + r["rb"]), r["rb"])
    corner((right, top), (right, top - r["rt"]), (right - r["rt"], top), r["rt"])
    corner((left, top), (left + r["lt"], top), (left, top - r["lt"]), r["lt"])
    corner((left, bottom), (left, bottom + r["lb"]), (left + r["lb"], bottom), r["lb"])
    verts.append((0, 0))
    codes.append(Path.CLOSEPOLY)
    return Path(verts, codes)


def key(ax, handles=None, ncol=None, **kwargs):
    """A one-row legend above the plot; finish() lines its left edge up with the title and tick labels."""
    if handles is not None:
        kwargs["handles"] = handles
        ncol = ncol or len(handles)
    legend = ax.legend(loc="lower left", bbox_to_anchor=(0, 1), borderaxespad=0.6, borderpad=0,
                       ncol=ncol or len(ax.get_legend_handles_labels()[0]) or 1, **kwargs)
    legend._header_key = True
    return legend


def _left_edge(fig, renderer):
    """Leftmost x (display pixels) of the plots and their tick labels, ignoring legends and figure texts."""
    lefts = []
    for ax in fig.axes:
        if not ax.get_visible():
            continue
        lefts.append(ax.get_window_extent(renderer).x0)
        if ax.yaxis.get_visible() and ax.axison:
            box = ax.yaxis.get_tightbbox(renderer)
            if box is not None and box.width > 0:
                lefts.append(box.x0)
    return min(lefts)


def unit_note(ax, text):
    """Put the value-axis unit as a short horizontal line above the axis, left-aligned with the tick labels."""
    ax._unit_note = text


def finish(fig, title=None, subtitle=None):
    """Place unit notes and the optional title/subtitle (left-aligned over everything). Return the figure."""
    notes = [ax for ax in fig.axes if getattr(ax, "_unit_note", None) and ax.get_visible()]
    keys = [ax.get_legend() for ax in fig.axes
            if ax.get_legend() is not None and getattr(ax.get_legend(), "_header_key", False)]
    if not (notes or keys or title or subtitle):
        return fig
    fig.canvas.draw()
    renderer = fig.canvas.get_renderer()
    to_fig = fig.transFigure.inverted()
    pt = renderer.points_to_pixels(1)
    left = _left_edge(fig, renderer)
    for legend in keys:
        ax = legend.axes
        offset = legend.get_window_extent(renderer).x0 - ax.get_window_extent(renderer).x0
        anchor = ax.transAxes.inverted().transform((left - offset, 0))[0]
        legend.set_bbox_to_anchor((anchor, 1), transform=ax.transAxes)
    if keys:
        fig.canvas.draw()
    for ax in notes:
        box = ax.get_tightbbox(renderer)
        axes_box = ax.get_window_extent(renderer)
        top = axes_box.y1
        for t in (ax.title, ax._left_title, ax._right_title):
            if t.get_text():
                top = max(top, t.get_window_extent(renderer).y1)
        x, y = to_fig.transform((box.x0, top + 7 * pt))
        fig.text(x, y, ax._unit_note, ha="left", va="bottom", color=ink("muted"),
                 fontsize=rcParams["ytick.labelsize"])
    if title or subtitle:
        fig.canvas.draw()
        box = fig.get_tightbbox(renderer)  # inches
        dpi = fig.dpi
        x0, y1 = to_fig.transform((box.x0 * dpi, box.y1 * dpi))
        y = y1 + 14 * pt / fig.bbox.height
        if subtitle:
            sub = fig.text(x0, y, subtitle, ha="left", va="bottom", color=ink("muted"),
                           fontsize=12, linespacing=1.4)
            fig.canvas.draw()
            y = to_fig.transform((0, sub.get_window_extent(renderer).y1 + 5 * pt))[1]
        if title:
            fig.text(x0, y, title, ha="left", va="bottom", color=ink("text"), fontsize=15,
                     path_effects=semibold(width=0.6))
    return fig
