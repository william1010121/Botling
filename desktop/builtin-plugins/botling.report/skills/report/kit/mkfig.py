#!/usr/bin/env python3
"""Draw one matplotlib script twice (light and dark theme) and save two quantized transparent PNGs.

Usage: python3 mkfig.py OUT_BASENAME script.py [script args...]
  -> OUT_BASENAME-light.png and OUT_BASENAME-dark.png (144 dpi, quantized 8-bit RGBA, transparent background)

Run with plain `python3` (do NOT pass `-I`, which hides user site-packages). If invoked under `-I`
anyway, this helper adds the user site-packages directory automatically before importing matplotlib.

The script is an ordinary matplotlib script (no plt.show()). It uses "C0".."C5" as colours
(blue, orange, green, purple, red, grey); they switch with the theme, matching shell.html.
Keep figsize width <= 9 inches and font sizes >= 11.5-12 pt so text renders >= 12 px on the page.
"""
import os
import runpy
import site
import sys

DEFAULT_DPI = 144
MAX_RECOMMENDED_WIDTH_IN = 9.2

PAL = {
    "light": {
        "text": "#1C1C1F",
        "muted": "#5F5F68",
        "line": "#DADADF",
        "c": ["#2F6FE0", "#B26A00", "#1E8A55", "#7A4FD6", "#D0342C", "#8A8A93"],
    },
    "dark": {
        "text": "#EDEDF0",
        "muted": "#A0A0A8",
        "line": "#2E2E35",
        "c": ["#4C8DFF", "#C97A1E", "#4CC38A", "#B18CFF", "#FF8A80", "#6C6C75"],
    },
}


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


def draw(mode, base, script, args, dpi=DEFAULT_DPI):
    ensure_matplotlib()
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from cycler import cycler

    pal = PAL[mode]
    plt.close("all")
    plt.rcParams.update({
        "font.family": "sans-serif",
        "font.sans-serif": [
            "PingFang TC", "PingFang HK", "Heiti TC", "Hiragino Sans CNS",
            "Noto Sans CJK TC", "Microsoft JhengHei", "Arial Unicode MS", "DejaVu Sans",
        ],
        "axes.unicode_minus": False,
        "figure.facecolor": "none",
        "axes.facecolor": "none",
        "savefig.facecolor": "none",
        "savefig.transparent": True,
        "text.color": pal["text"],
        "axes.labelcolor": pal["text"],
        "axes.titlecolor": pal["text"],
        "xtick.color": pal["muted"],
        "ytick.color": pal["muted"],
        "xtick.labelcolor": pal["text"],
        "ytick.labelcolor": pal["text"],
        "axes.edgecolor": pal["line"],
        "grid.color": pal["line"],
        "legend.labelcolor": pal["text"],
        "legend.frameon": False,
        "axes.axisbelow": True,
        "axes.spines.top": False,
        "axes.spines.right": False,
        "axes.grid": True,
        "grid.linewidth": 0.6,
        "axes.prop_cycle": cycler(color=pal["c"]),
        "patch.edgecolor": "none",
        "lines.linewidth": 1.6,
        "font.size": 12,
        "axes.titlesize": 12.5,
        "axes.titleweight": "bold",
        "axes.labelsize": 12,
        "xtick.labelsize": 11.5,
        "ytick.labelsize": 11.5,
        "legend.fontsize": 11.5,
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
    base_out, script_path, rest = sys.argv[1], sys.argv[2], sys.argv[3:]
    os.makedirs(os.path.dirname(os.path.abspath(base_out)), exist_ok=True)
    for theme in ("light", "dark"):
        draw(theme, base_out, script_path, rest)
