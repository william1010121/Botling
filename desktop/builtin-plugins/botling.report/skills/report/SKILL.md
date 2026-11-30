---
name: report
description: "Write a standalone Botling report page as free-form HTML inside Botling's fixed shell, with matplotlib figures, native flowcharts/sequence diagrams, offline math, and light/dark self-check."
---

# Report pages (free-form HTML in Botling's fixed shell)

A report page is made ONLY when the user explicitly asks for a report or a page, or after you asked in the chat ("Do you want this as a report page?") and they said yes — never on your own, however long or visual the result is. Without that, keep it in chat as text; text still being discussed or explained stays short in chat.

Open with what the reader needs to understand or decide, then choose a structure for the topic using the guide.

Every report page is written as free-form HTML (`body.html`) inside Botling's fixed shell (`shell.html`, which handles light/dark theme, typography, collapsed details, click-to-zoom, and offline KaTeX math) and assembled with the app's report build command (`--build-report`). Do NOT write custom CSS or `<script>`, and do NOT hand-write SVG charts: chart SVGs come from the kit and are embedded with `data-chart`.

## Steps

1. **Read `guide.md` in this folder** (the exact path is given in your instructions; `<skill-dir>` is its parent folder). If this is an ML or benchmark experiment report, also read `ml-experiments.md` in this folder.
   - Read `charts.md` only when the **選哪種圖** chooser is insufficient or you need a recipe’s input format.
2. **Generate visuals before writing `body.html`:**
   - **Data charts (matplotlib PNG):** write a small `.py` script that reads data from files, then run `python3 '<skill-dir>/kit/mkfig.py' figs/<name> script.py [args...]` (plain `python3`, NOT `python3 -I`) to get `<name>-light.png` and `<name>-dark.png` (144 dpi, quantized).
   - **Data charts (Plotly inline SVG, optional):** when `python3 -c 'import plotly, kaleido'` works and a Chrome-family browser is installed, run `python3 '<skill-dir>/kit/mkplotly.py' figs/<name> script.py [args...]` (the script leaves a plotly `fig`; colours from `from mkplotly import C, INK, tint`). Embed the theme-following `figs/<name>.svg` with `<div class="fg" data-chart="figs/<name>.svg" aria-label="…"></div>`; a fixed-colour kit SVG pair is embedded as `data-chart="figs/<name>-light.svg"` (its `-dark.svg` twin comes along).
   - **Flowcharts & sequence diagrams (native inline SVG):** write a small declarative JSON (`nodes`/`edges` or `actors`/`messages`), then reference it in `body.html` with `<div class="fl-wrap" data-diagram="figs/flow.json"></div>` or render it directly with `<report command> --diagram figs/flow.json figs/flow.svg`. Never hand-compute coordinates or hand-write SVG.
3. **Write `body.html`** (`<main class="rp">…</main>`) using the writing and layout guidance in `guide.md`.
4. **Assemble and check:** Run the report command your instructions name, exactly as quoted (`env -u ELECTRON_RUN_AS_NODE … --build-report`), passing `body.html` and the output path inside your artifacts folder:
   ```sh
   <report command> body.html /abs/path/artifacts/<english-name>.html
   ```
   Useful flags: `--check body.html` (check without writing), `--strict` (exit 1 on any warning), `--json` (machine-readable output), `--diagram diagram.json [out.svg]`.
   Fix any errors and warnings and re-run (at most twice).
5. **Visual self-check (light + dark):** Run headless screenshots before delivery:
   ```sh
   python3 '<skill-dir>/kit/shot.py' /abs/path/artifacts/<english-name>.html /tmp/report-check
   ```
   Inspect both `/tmp/report-check-light.png` and `/tmp/report-check-dark.png` to confirm zero text overlap, readable labels (≥ 12 px), clean diagrams, and no blank/broken images.
6. **Deliver:** Deliver the page the command wrote as the results rule says. The chat reply carries only a brief conclusion and the link; never paste the report body into chat.
