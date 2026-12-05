#!/usr/bin/env python3
"""Full-page headless screenshot of a report page in light and dark mode (no window, no focus).

Usage: python3 shot.py page.html out_basename [width]
  -> out_basename-light.png, out_basename-dark.png

Forces light/dark via <html data-theme="..."> on a temp copy, measures full scrollHeight in headless
Chromium, and captures full-length PNGs without opening any visible window or stealing focus.
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile


def find_chrome():
    env_bin = os.environ.get("CHROME_BIN") or os.environ.get("BOTLING_CHROME")
    if env_bin and os.path.isfile(env_bin):
        return env_bin
    candidates = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ]
    for path in candidates:
        if os.path.isfile(path):
            return path
    for name in ("google-chrome", "chromium", "chromium-browser"):
        found = shutil.which(name)
        if found:
            return found
    sys.stderr.write(
        "shot.py: no Chrome/Chromium binary found (set CHROME_BIN to override).\n"
    )
    sys.exit(2)


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    chrome = find_chrome()
    page, base = os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2])
    width = int(sys.argv[3]) if len(sys.argv) > 3 else 1100
    os.makedirs(os.path.dirname(base), exist_ok=True)
    with open(page, encoding="utf-8") as fh:
        src = fh.read()
    probe = (
        '<script>(function w(){'
        'if(![...document.images].every(i=>i.complete)){return setTimeout(w,100)}'
        'setTimeout(()=>document.documentElement.setAttribute("data-h",document.documentElement.scrollHeight),400)'
        '})()</script>'
    )
    common = [
        chrome,
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--no-first-run",
        "--no-default-browser-check",
        "--virtual-time-budget=6000",
    ]
    with tempfile.TemporaryDirectory() as td:
        for mode in ("light", "dark"):
            html = re.sub(
                r"<html\b([^>]*)>",
                lambda m: f'<html{m.group(1)} data-theme="{mode}">',
                src,
                count=1,
            ) + probe
            tmp_html = os.path.join(td, f"{mode}.html")
            with open(tmp_html, "w", encoding="utf-8") as fh:
                fh.write(html)
            url = "file://" + tmp_html
            dom = subprocess.run(
                common + [f"--window-size={width},900", "--dump-dom", url],
                capture_output=True,
                text=True,
                timeout=120,
            ).stdout
            match = re.search(r'data-h="(\d+)"', dom)
            height = min(int(match.group(1)) if match else 3000, 16000)
            out = f"{base}-{mode}.png"
            res = subprocess.run(
                common + [f"--window-size={width},{height}", f"--screenshot={out}", url],
                capture_output=True,
                text=True,
                timeout=120,
            )
            if res.returncode != 0 or not os.path.isfile(out):
                sys.stderr.write(f"shot.py: failed capturing {mode} screenshot: {res.stderr}\n")
                sys.exit(res.returncode or 1)
            print(f"wrote {out} {width}x{height}")


if __name__ == "__main__":
    main()
