#!/usr/bin/env python3
"""Draw a Vega-Lite chart in both report themes.

Usage: python3 mkvl.py [--svg] OUT_BASENAME script.py [script args...]
   or: python3 mkvl.py [--svg] OUT_BASENAME spec.json

The Python script assigns an Altair chart to `chart`. JSON specs use inline data.
Writes OUT_BASENAME-{light,dark}.png at 144 dpi, with matching SVGs if requested.
"""
import json
from pathlib import Path
import re
import runpy
import sys
from tempfile import TemporaryDirectory

from mkfig import DEFAULT_DPI, MAX_RECOMMENDED_WIDTH_IN, PAL, quantize_png

MISSING_DEPENDENCIES = 2
INSTALL_HINT = (
    "mkvl.py: Altair and vl-convert are required. "
    "Run: python3 -m pip install --user altair vl-convert-python"
)
FONT_STACK = "PingFang TC, Noto Sans TC, Noto Sans CJK TC, Heiti TC, sans-serif"


def report_config(palette):
    return {
        "background": None,
        "font": FONT_STACK,
        "padding": 10,
        "range": {"category": palette["c"]},
        "mark": {"color": palette["c"][0]},
        "style": {"reference-bar": {"color": palette["c"][5]}},
        "view": {"stroke": None},
        "axis": {
            "domain": False,
            "ticks": False,
            "gridColor": palette["line"],
            "gridOpacity": 0.8,
            "labelColor": palette["muted"],
            "labelFontSize": 14,
            "labelPadding": 7,
            "titleColor": palette["text"],
            "titleFontSize": 14,
            "titleFontWeight": "normal",
            "titlePadding": 12,
        },
        "axisX": {"grid": False},
        "header": {
            "labelColor": palette["text"],
            "labelFontSize": 15,
            "labelFontWeight": "normal",
            "labelPadding": 8,
        },
        "legend": {
            "labelColor": palette["text"],
            "labelFontSize": 14,
            "titleColor": palette["text"],
            "titleFontSize": 14,
            "titleFontWeight": "normal",
        },
        "title": {
            "anchor": "start",
            "color": palette["text"],
            "fontSize": 20,
            "fontWeight": 600,
            "offset": 18,
            "subtitleColor": palette["muted"],
            "subtitleFontSize": 14,
            "subtitlePadding": 6,
        },
        "text": {"color": palette["text"], "fontSize": 14},
    }


def read_spec(source, args):
    if source.suffix.lower() == ".json":
        if args:
            sys.exit("mkvl.py: script arguments are only supported for Python input.")
        with source.open(encoding="utf-8") as stream:
            return json.load(stream)

    original_argv = sys.argv
    try:
        sys.argv = [str(source), *args]
        chart = runpy.run_path(str(source), run_name="__main__").get("chart")
    finally:
        sys.argv = original_argv
    if chart is None:
        sys.exit("mkvl.py: assign an Altair chart to the script's `chart` variable.")
    return chart.to_dict()


def main(args):
    svg = args[:1] == ["--svg"]
    args = args[1:] if svg else args
    if len(args) < 2:
        sys.exit(__doc__)

    try:
        import altair  # noqa: F401
        import vl_convert
    except (ImportError, OSError):
        print(INSTALL_HINT, file=sys.stderr)
        return MISSING_DEPENDENCIES

    base, source = map(Path, args[:2])
    spec = read_spec(source, args[2:])
    base.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=base.parent) as staging:
        # Stage both themes before publishing either one, then replace each
        # destination in place so an existing symlink is never followed.
        outputs = []
        for mode in ("light", "dark"):
            options = {"config": report_config(PAL[mode]), "allowed_base_urls": []}
            png = vl_convert.vegalite_to_png(spec, ppi=DEFAULT_DPI, **options)
            # PNG IHDR stores image width in pixels as a big-endian integer.
            width_in = int.from_bytes(png[16:20], "big") / DEFAULT_DPI
            if mode == "light" and width_in > MAX_RECOMMENDED_WIDTH_IN:
                print(
                    f"mkvl.py warning: chart is {width_in:.1f} in wide. "
                    "Narrow it so in-figure text stays readable on the page.",
                    file=sys.stderr,
                )
            path = Path(staging) / f"{base.name}-{mode}.png"
            path.write_bytes(png)
            quantize_png(path, DEFAULT_DPI)
            outputs.append(path)
            if svg:
                path = path.with_suffix(".svg")
                svg_text = vl_convert.vegalite_to_svg(spec, **options)
                marked = re.sub(r"<svg\b", '<svg data-botling-chart="vega"', svg_text, count=1)
                path.write_text(marked, encoding="utf-8")
                outputs.append(path)

        for path in outputs:
            output = path.replace(base.parent / path.name)
            label = json.dumps(str(output), ensure_ascii=False)
            resolution = f", {DEFAULT_DPI} dpi" if output.suffix == ".png" else ""
            print(f"wrote {label} ({output.stat().st_size / 1024:.1f} KB{resolution})")
    return 0


if __name__ == "__main__":
    print("mkvl.py: unmaintained; use mkplotly.py; removed in the next version", file=sys.stderr)
    sys.exit(main(sys.argv[1:]))
