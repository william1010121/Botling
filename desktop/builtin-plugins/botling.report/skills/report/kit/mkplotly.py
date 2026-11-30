#!/usr/bin/env python3
"""Draw one Plotly script as a theme-following inline SVG (plus light/dark PNGs) for a Botling report.

Usage: python3 mkplotly.py OUT_BASENAME script.py [script args...] [--svg-pair]
  -> OUT_BASENAME.svg          one SVG whose colours are the report shell's CSS variables
                               (it follows light/dark by itself; embed it with data-chart)
     OUT_BASENAME-light.png    PNG copies (2x) for use outside a report
     OUT_BASENAME-dark.png
     OUT_BASENAME-light.svg    with --svg-pair: standalone SVGs with fixed colours
     OUT_BASENAME-dark.svg

The script builds a plotly figure and leaves it in a variable named `fig` (no fig.show()). It takes its
colours from this module: `from mkplotly import C, INK, tint, ynote`. C[0]..C[5] are blue, orange, green,
purple, red and grey; INK has "text", "muted", "faint", "grid" and "surface"; tint(C[0], 0.3) is a
translucent fill. Use only these: they are swapped for the shell's CSS variables, so the SVG switches
theme with the page. The Botling template (page font stack, soft grid, no ticks, y labels inside the
plot by default, centred outside labels for horizontal category charts, left title + subtitle,
no legend; label lines directly) is the default. Set the header with
fig.update_layout(title=dict(text=..., subtitle=dict(text=...))) and the y title with ynote(fig, "件").
Width 640 px renders the 13-14 px text at about page size; see plotly-examples/ for six charts.

Needs `plotly` (>= 6) and `kaleido` (>= 1) in this python3 (`python3 -m pip install --user plotly kaleido`)
and a Chrome-family browser: Google Chrome, Chromium, Edge or Brave, or BROWSER_PATH, or the Chrome
for Testing that `plotly_get_chrome` downloads. Nothing is fetched from the network while drawing.
"""
import os
import re
import runpy
import site
import sys

DEFAULT_W, DEFAULT_H = 640, 400
FONT = '-apple-system, BlinkMacSystemFont, "PingFang TC", "Noto Sans TC", "Segoe UI", sans-serif'

# Same values as mkfig.PAL and shell.html; the right column is what the inline SVG uses instead.
TOKENS = [
    # name,      light,     dark,      CSS in the report
    ("C0",       "#2F6FE0", "#4C8DFF", "var(--blue)"),
    ("C1",       "#B26A00", "#C97A1E", "var(--orange)"),
    ("C2",       "#1E8A55", "#4CC38A", "var(--green)"),
    ("C3",       "#7A4FD6", "#B18CFF", "var(--purple)"),
    ("C4",       "#D0342C", "#FF8A80", "var(--error)"),
    ("C5",       "#8A8A93", "#6C6C75", "var(--unv)"),
    ("text",     "#1C1C1F", "#EDEDF0", "var(--text)"),
    ("muted",    "#5F5F68", "#A0A0A8", "var(--muted)"),
    ("faint",    "#7A7A83", "#8E8E96", "var(--faint)"),
    ("grid",     "#E3E3E8", "#2E2E35", "color-mix(in srgb,var(--border) 72%,transparent)"),
    ("surface",  "#FFFFFF", "#1B1B1F", "var(--bubble)"),
]

C = [t[1] for t in TOKENS[:6]]
INK = {t[0]: t[1] for t in TOKENS[6:]}


def tint(color, alpha):
    """A palette colour with transparency, e.g. tint(C[0], 0.25) (kept theme-mapped in the SVG)."""
    h = color.lstrip("#")
    return f"rgba({int(h[0:2], 16)},{int(h[2:4], 16)},{int(h[4:6], 16)},{alpha})"


def ynote(fig, text, row=None, col=None):
    """Write the y-axis title horizontally above the axis (reads better than rotated CJK)."""
    fig.update_yaxes(title=None, row=row, col=col)
    fig.add_annotation(xref="paper", yref="paper", x=0, y=1, xanchor="left", yanchor="bottom",
                       yshift=10, text=text, font=dict(size=13, color=INK["muted"]))


def _set_theme(mode):
    col = 1 if mode == "light" else 2
    global C, INK
    C = [t[col] for t in TOKENS[:6]]
    INK = {t[0]: t[col] for t in TOKENS[6:]}


def template():
    """The Botling plotly template for the current theme."""
    import plotly.graph_objects as go
    axis = dict(
        showgrid=True, gridcolor=INK["grid"], gridwidth=1, zeroline=False, showline=False,
        ticks="", tickfont=dict(size=13, color=INK["muted"]), automargin=True,
        title=dict(font=dict(size=13, color=INK["muted"]), standoff=10),
        linecolor=INK["faint"], separatethousands=True,
    )
    return go.layout.Template(
        layout=dict(
            font=dict(family=FONT, size=14, color=INK["text"]),
            paper_bgcolor="rgba(0,0,0,0)", plot_bgcolor="rgba(0,0,0,0)",
            colorway=C, showlegend=False, separators=".,",
            title=dict(
                x=0, xref="container", xanchor="left", y=1, yref="container", yanchor="top",
                pad=dict(l=2, t=12), font=dict(size=18, color=INK["text"], weight=650),
                subtitle=dict(font=dict(size=13.5, color=INK["muted"])),
            ),
            margin=dict(l=8, r=24, t=96, b=8, autoexpand=True),
            xaxis=dict(axis, showgrid=False), yaxis=dict(axis, ticklabelposition="inside top", ticklabelstandoff=2),
            bargap=0.34, hovermode=False,
            legend=dict(orientation="h", x=0, xanchor="left", y=1.02, yanchor="bottom",
                        font=dict(size=13, color=INK["muted"]), bgcolor="rgba(0,0,0,0)"),
            annotationdefaults=dict(font=dict(size=13.5, color=INK["text"]), showarrow=False),
        ),
        data=dict(
            scatter=[go.Scatter(line=dict(width=2.4), marker=dict(size=7, line=dict(width=0)), cliponaxis=False)],
            bar=[go.Bar(marker=dict(line=dict(width=0), cornerradius=3), cliponaxis=False,
                        textfont=dict(size=13.5, color=INK["text"]), textposition="outside")],
            sankey=[go.Sankey(textfont=dict(size=13.5, color=INK["text"], shadow="none"))],
            treemap=[go.Treemap(textfont=dict(size=13.5, color=INK["text"]), pathbar=dict(visible=False),
                                root=dict(color="rgba(0,0,0,0)"))],
        ),
    )


def ensure_plotly():
    """Import plotly and kaleido, recovering user site-packages if Python was launched with -I/-s."""
    try:
        import plotly  # noqa: F401
        import kaleido  # noqa: F401
        return
    except ModuleNotFoundError:
        pass
    ver = f"{sys.version_info.major}.{sys.version_info.minor}"
    home = os.path.expanduser("~")
    candidates = [site.getusersitepackages() if hasattr(site, "getusersitepackages") else "",
                  os.path.join(home, "Library", "Python", ver, "lib", "python", "site-packages"),
                  os.path.join(home, ".local", "lib", f"python{ver}", "site-packages")]
    for path in candidates:
        if path and os.path.isdir(path) and path not in sys.path:
            site.addsitedir(path)
    try:
        import plotly  # noqa: F401
        import kaleido  # noqa: F401
    except ModuleNotFoundError:
        sys.stderr.write("mkplotly.py: plotly and kaleido are not installed for this python3.\n"
                         "Install them with: python3 -m pip install --user plotly kaleido\n")
        sys.exit(2)


BROWSERS = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
]


def start_renderer():
    import pathlib
    import kaleido
    import plotly
    if not os.environ.get("BROWSER_PATH"):
        for path in BROWSERS:
            if os.path.isfile(path):
                os.environ["BROWSER_PATH"] = path
                break
    # The plotly.js that ships inside the plotly package; MathJax off, so nothing is fetched.
    plotly_js = pathlib.Path(plotly.__file__).parent / "package_data" / "plotly.min.js"
    try:
        kaleido.start_sync_server(mathjax=False, plotlyjs=str(plotly_js), silence_warnings=True)
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f"mkplotly.py: could not start a headless browser ({exc}).\n"
                         "Install Google Chrome, set BROWSER_PATH, or run `plotly_get_chrome` once.\n")
        sys.exit(2)


def render(fig, fmt, scale=1):
    import kaleido
    w = fig.layout.width or DEFAULT_W
    h = fig.layout.height or DEFAULT_H
    return kaleido.calc_fig_sync(fig, opts=dict(format=fmt, width=w, height=h, scale=scale))


def align_category_labels(fig):
    """Keep horizontal category ticks centred, matching the inline Plotly template."""
    horizontal_types = {"bar", "box", "violin", "histogram", "funnel", "waterfall"}
    layout = fig.layout.to_plotly_json()
    for trace in fig.data:
        if trace.type not in horizontal_types:
            continue
        if (trace.orientation or ("h" if trace.type == "funnel" else "v")) != "h":
            continue
        key = "yaxis" + (trace.yaxis or "y")[1:]
        if layout.get(key, {}).get("ticklabelposition") is None:
            fig.update_layout({key: dict(ticklabelposition="outside")})


def run_script(mode, script, args):
    import plotly.io as pio
    import mkplotly as api  # the copy the script imports
    api._set_theme(mode)
    pio.templates["botling"] = api.template()
    pio.templates.default = "botling"
    sys.argv = [script] + args
    try:
        scope = runpy.run_path(script, run_name="__main__")
    except SystemExit as exc:
        if exc.code not in (None, 0):
            raise
        scope = {}
    fig = scope.get("fig")
    if fig is None:
        sys.exit("mkplotly.py: the script left no `fig` variable")
    align_category_labels(fig)
    return fig


_RGB = re.compile(r"rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*[\d.]+)?\s*\)|#([0-9a-fA-F]{6})\b")


def theme_svg(svg, mode):
    """Swap the palette colours for CSS variables; returns (svg, unmapped colours)."""
    col = 1 if mode == "light" else 2
    table = {t[col].lower(): t[3] for t in TOKENS}
    unmapped = set()

    def swap(m):
        if m.group(4):
            key = "#" + m.group(4).lower()
        else:
            key = "#%02x%02x%02x" % (int(m.group(1)), int(m.group(2)), int(m.group(3)))
        if key in table:
            return table[key]
        if key not in ("#000000", "#444444", "#ffffff"):
            unmapped.add(key)
        return m.group(0)

    out = _RGB.sub(swap, svg)
    return out, unmapped


def stamp(svg, extra=""):
    """Mark the root <svg> as kit output so --build-report inlines it without the hand-written warning."""
    return re.sub(r"<svg\b", f'<svg data-botling-chart="plotly"{extra}', svg, count=1)


def main():
    argv = sys.argv[1:]
    pair = "--svg-pair" in argv
    argv = [a for a in argv if a != "--svg-pair"]
    if len(argv) < 2:
        sys.exit(__doc__)
    base, script, rest = argv[0], argv[1], argv[2:]
    os.makedirs(os.path.dirname(os.path.abspath(base)), exist_ok=True)
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    ensure_plotly()
    start_renderer()
    import kaleido
    try:
        for mode in ("light", "dark"):
            fig = run_script(mode, script, rest)
            if mode == "light" and (fig.layout.width or DEFAULT_W) > 820:
                sys.stderr.write("mkplotly.py warning: width above 820 px is scaled down on the page; "
                                 "keep it near 640 so the 13 px text stays readable.\n")
            svg = render(fig, "svg").decode("utf-8")
            if mode == "light":
                themed, unmapped = theme_svg(svg, mode)
                with open(f"{base}.svg", "w", encoding="utf-8") as fh:
                    fh.write(stamp(themed))
                print(f"wrote {base}.svg ({len(themed.encode()) / 1024:.1f} KB, follows the page theme)")
                if unmapped:
                    sys.stderr.write("mkplotly.py warning: colours outside C/INK stay fixed in both themes: "
                                     + ", ".join(sorted(unmapped)) + "\n")
            if pair:
                with open(f"{base}-{mode}.svg", "w", encoding="utf-8") as fh:
                    fh.write(stamp(svg))
                print(f"wrote {base}-{mode}.svg")
            png = render(fig, "png", scale=2)
            with open(f"{base}-{mode}.png", "wb") as fh:
                fh.write(png)
            print(f"wrote {base}-{mode}.png ({len(png) / 1024:.1f} KB)")
    finally:
        kaleido.stop_sync_server(silence_warnings=True)


if __name__ == "__main__":
    main()
