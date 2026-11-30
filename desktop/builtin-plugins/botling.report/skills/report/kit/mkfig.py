#!/usr/bin/env python3
"""Draw one matplotlib script twice (light and dark theme) and save two quantized transparent PNGs.

Usage: python3 mkfig.py OUT_BASENAME script.py [script args...]
  -> OUT_BASENAME-light.png and OUT_BASENAME-dark.png (144 dpi, quantized 8-bit RGBA, transparent background)

Run with plain `python3` (do NOT pass `-I`, which hides user site-packages). If invoked under `-I`
anyway, this helper adds the user site-packages directory automatically before importing matplotlib.

The script is an ordinary matplotlib script (no plt.show()). It uses "C0".."C5" as colours
(blue, orange, teal-green, purple, red, grey); each theme has its own validated steps of the same hues,
set on the report card surface (shell.html --bubble). The theme is quiet on purpose: no tick marks, hairline
gridlines on the value axis only, left-aligned semibold titles, muted axis text. `recipes/_style.py` has the
shared helpers (tints, rounded bars, text halos, title/subtitle header, unit note) for scripts that want them.
Keep figsize width <= 9 inches and font sizes >= 11.5-12 pt so text renders >= 12 px on the page.
"""
import os
import runpy
import site
import sys

DEFAULT_DPI = 144
MAX_RECOMMENDED_WIDTH_IN = 9.2

# Card surface each figure sits on (shell.html --bubble); tints and text halos are mixed toward it.
# Categorical steps validated with the dataviz palette checker against that surface (adjacent pairs:
# CVD >= 9.7 light / 9.8 dark, normal vision >= 20). C5 is the neutral for totals and context marks.
PAL = {
    "light": {
        "surface": "#FFFFFF",
        "text": "#1C1C1F",
        "muted": "#5F5F68",
        "faint": "#8A8A93",
        "line": "#D4D4DA",
        "grid": "#ECECF0",
        "c": ["#3B6FD6", "#DD8435", "#13957E", "#7D5DD6", "#D2504C", "#9C9CA6"],
    },
    "dark": {
        "surface": "#1B1B1F",
        "text": "#EDEDF0",
        "muted": "#A0A0A8",
        "faint": "#7C7C85",
        "line": "#3A3A42",
        "grid": "#29292F",
        "c": ["#4A84EC", "#C97C30", "#169F80", "#8F74E2", "#DE5F58", "#6E6E78"],
    },
}

# Latin from the system UI face (as shell.html's -apple-system), CJK from PingFang through matplotlib's
# per-glyph font fallback; the rest cover other machines (Linux: Noto Sans CJK TC, then DejaVu Sans).
FONTS = [
    "System Font", "Helvetica Neue", "PingFang TC", "PingFang HK", "Hiragino Sans CNS", "Heiti TC",
    "Noto Sans CJK TC", "Noto Sans TC", "Microsoft JhengHei", "Arial Unicode MS", "DejaVu Sans",
]


def ensure_matplotlib():
    """Import matplotlib, recovering user site-packages if Python was launched with -I/-s."""
    try:
        import matplotlib  # noqa: F401
        return
    except ModuleNotFoundError:
        candidates = []
        try:
            user_site = site.getusersitepackages()
            if user_site:
                candidates.append(user_site)
        except Exception:
            pass
        home = os.path.expanduser("~")
        ver = f"{sys.version_info.major}.{sys.version_info.minor}"
        for fallback in (
            os.path.join(home, "Library", "Python", ver, "lib", "python", "site-packages"),
            os.path.join(home, ".local", "lib", f"python{ver}", "site-packages"),
        ):
            if os.path.isdir(fallback) and fallback not in candidates:
                candidates.append(fallback)
        for path in candidates:
            if os.path.isdir(path) and path not in sys.path:
                site.addsitedir(path)
        try:
            import matplotlib  # noqa: F401
        except ModuleNotFoundError:
            sys.stderr.write(
                "mkfig.py: matplotlib is not installed in this Python environment.\n"
                "Run with a python3 that has matplotlib installed (avoid `python3 -I`).\n"
            )
            sys.exit(2)


def quantize_png(path, dpi):
    """Quantize RGBA PNG to 256-colour palette (preserving transparency and pHYs DPI) for ~60-70% smaller HTML."""
    try:
        from PIL import Image
    except ModuleNotFoundError:
        return
    with Image.open(path) as im:
        dpi_info = im.info.get("dpi", (dpi, dpi))
        rgba = im.convert("RGBA")
        quantized = rgba.quantize(
            colors=256,
            method=Image.Quantize.FASTOCTREE,
            dither=Image.Dither.NONE,
        )
        quantized.save(path, format="PNG", optimize=True, dpi=dpi_info)


def polish_titles(fig, color):
    """Give axes titles and the suptitle a semibold look (the CJK system faces ship one weight here)."""
    from matplotlib import patheffects

    titles = [getattr(ax, name) for ax in fig.axes for name in ("title", "_left_title", "_right_title")]
    if fig._suptitle is not None:
        titles.append(fig._suptitle)
    for text in titles:
        if text.get_text() and not text.get_path_effects():
            text.set_path_effects([patheffects.withStroke(linewidth=0.55, foreground=color)])


def draw(mode, base, script, args, dpi=DEFAULT_DPI):
    ensure_matplotlib()
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from cycler import cycler

    from matplotlib import font_manager

    pal = PAL[mode]
    installed = {entry.name for entry in font_manager.fontManager.ttflist}
    fonts = [name for name in FONTS if name in installed] or ["DejaVu Sans"]
    plt.close("all")
    plt.rcParams.update({
        "font.family": fonts,  # a list (not "sans-serif") turns on per-glyph fallback
        "font.sans-serif": fonts,
        "axes.unicode_minus": True,
        "figure.facecolor": "none",
        "axes.facecolor": "none",
        "savefig.facecolor": "none",
        "savefig.transparent": True,
        "savefig.pad_inches": 0.16,
        "figure.constrained_layout.h_pad": 0.08,
        "figure.constrained_layout.w_pad": 0.08,
        "text.color": pal["text"],
        "axes.labelcolor": pal["muted"],
        "axes.titlecolor": pal["text"],
        "xtick.color": pal["line"],
        "ytick.color": pal["line"],
        "xtick.labelcolor": pal["muted"],
        "ytick.labelcolor": pal["muted"],
        "xtick.major.size": 0,
        "ytick.major.size": 0,
        "xtick.minor.size": 0,
        "ytick.minor.size": 0,
        "xtick.major.pad": 7,
        "ytick.major.pad": 7,
        "axes.edgecolor": pal["line"],
        "axes.linewidth": 0.9,
        "axes.spines.top": False,
        "axes.spines.right": False,
        "axes.spines.left": False,
        "axes.grid": True,
        "axes.grid.axis": "y",
        "axes.axisbelow": True,
        "grid.color": pal["grid"],
        "grid.linewidth": 0.9,
        "axes.prop_cycle": cycler(color=pal["c"]),
        "axes.labelpad": 8,
        "axes.titlepad": 12,
        "axes.titlelocation": "left",
        "axes.titlesize": 13.5,
        "axes.titleweight": "normal",
        "axes.xmargin": 0.03,
        "legend.labelcolor": pal["text"],
        "legend.frameon": False,
        "legend.handlelength": 1.0,
        "legend.handleheight": 0.8,
        "legend.handletextpad": 0.5,
        "legend.columnspacing": 1.6,
        "legend.borderaxespad": 0.2,
        "patch.edgecolor": "none",
        "patch.linewidth": 0,
        "lines.linewidth": 2.0,
        "lines.solid_capstyle": "round",
        "lines.solid_joinstyle": "round",
        "lines.markersize": 7,
        "lines.markeredgewidth": 1.6,
        "scatter.edgecolors": "face",
        "image.cmap": "Blues",
        "font.size": 12,
        "axes.labelsize": 12,
        "xtick.labelsize": 11.5,
        "ytick.labelsize": 11.5,
        "legend.fontsize": 11.5,
        "figure.titlesize": 14,
    })

    sys.argv = [script] + args
    try:
        runpy.run_path(script, run_name="__main__")
    except SystemExit as exc:
        if exc.code not in (None, 0):
            raise

    fig = plt.gcf()
    if not fig.axes:
        sys.exit("mkfig.py: the script drew no figure")
    polish_titles(fig, pal["text"])

    width_in = fig.get_figwidth()
    if mode == "light" and width_in > MAX_RECOMMENDED_WIDTH_IN:
        sys.stderr.write(
            f"mkfig.py warning: figsize width is {width_in:.1f} in (> 9 in); "
            "narrow the figure so in-figure text stays >= 12 px on the page.\n"
        )

    out = f"{base}-{mode}.png"
    fig.savefig(out, format="png", bbox_inches="tight", dpi=dpi)
    quantize_png(out, dpi)
    size_kb = os.path.getsize(out) / 1024.0
    print(f"wrote {out} ({size_kb:.1f} KB, {dpi} dpi)")


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    print("mkfig.py: unmaintained; use mkplotly.py; removed in the next version", file=sys.stderr)
    base_out, script_path, rest = sys.argv[1], sys.argv[2], sys.argv[3:]
    os.makedirs(os.path.dirname(os.path.abspath(base_out)), exist_ok=True)
    for theme in ("light", "dark"):
        draw(theme, base_out, script_path, rest)
