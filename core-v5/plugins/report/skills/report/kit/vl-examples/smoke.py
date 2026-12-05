"""Render and check example pairs. Run: python3 smoke.py OUTPUT_DIRECTORY."""
from pathlib import Path
import struct
import subprocess
import sys
from xml.etree import ElementTree

EXAMPLES = ("lines", "bars", "scatter", "facets")
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
SVG_NS = "{http://www.w3.org/2000/svg}"


def png_info(data):
    assert data.startswith(PNG_SIGNATURE)
    width, height = struct.unpack_from(">II", data, 16)
    assert width > 0 and height > 0
    offset = 8
    while offset + 12 <= len(data):
        length, kind = struct.unpack_from(">I4s", data, offset)
        if kind == b"pHYs":
            x, y, units = struct.unpack_from(">IIB", data, offset + 8)
            assert units == 1 and round(x * 0.0254) == round(y * 0.0254) == 144
            return width, height
        offset += length + 12
    raise AssertionError("PNG is missing pHYs resolution metadata")


def check_svg(path):
    root = ElementTree.parse(path).getroot()
    assert root.tag == f"{SVG_NS}svg" and "viewBox" in root.attrib
    assert root.attrib.get("data-botling-chart") == "vega"
    assert any(element.text for element in root.iter(f"{SVG_NS}text"))
    for tag in ("script", "style", "font", "font-face"):
        assert next(root.iter(f"{SVG_NS}{tag}"), None) is None
    return root.attrib["viewBox"]


def main(output):
    examples = Path(__file__).resolve().parent
    runner = examples.parent / "mkvl.py"
    for name in EXAMPLES:
        result = subprocess.run(
            [sys.executable, "-B", str(runner), "--svg", str(output / name), str(examples / f"{name}.py")],
            capture_output=True, text=True,
        )
        if result.returncode == 2 and result.stderr.startswith("mkvl.py: Altair and vl-convert are required."):
            print("SKIP: " + result.stderr.strip())
            return 0
        sys.stdout.write(result.stdout)
        sys.stderr.write(result.stderr)
        result.check_returncode()

        light, dark = ((output / f"{name}-{mode}.png").read_bytes() for mode in ("light", "dark"))
        assert png_info(light) == png_info(dark) and light != dark
        assert check_svg(output / f"{name}-light.svg") == check_svg(output / f"{name}-dark.svg")
    print(f"PASS: {len(EXAMPLES)} light/dark PNG and SVG pairs")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    sys.exit(main(Path(sys.argv[1])))
