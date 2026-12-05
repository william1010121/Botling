"""Headless smoke and geometry checks. Run: python3 smoke.py OUTPUT_DIRECTORY."""
import subprocess
import sys
from pathlib import Path

NAMES = ("sankey", "treemap", "gantt", "dumbbell", "small_multiples", "waterfall", "lollipop")


def render(name):
    # The mkfig runner puts kit/ on sys.path and selects the theme before calling this file.
    import math

    import matplotlib.pyplot as plt

    from recipes import _style, dumbbell, gantt, lollipop, sankey, small_multiples, treemap, waterfall

    if name == "sankey":
        flows = [("Intake A", "Reuse", 40), ("Intake A", "Review", 20),
                 ("Intake B", "Reuse", 10), ("Intake B", "Discard", 30)]
        fig = sankey.plot(flows, unit="kg", title="Where the intake went",
                          subtitle="Material by source and outcome, kg")
        ax = fig.axes[0]
        assert [text.get_text() for text in fig.texts] == ["Material by source and outcome, kg",
                                                           "Where the intake went"]
        for patch, (_, _, amount) in zip(ax.patches[-4:], reversed(flows)):
            points = patch.get_path().vertices
            assert math.isclose(points[7][1] - points[0][1], amount)
            assert math.isclose(points[4][1] - points[3][1], amount)
    elif name == "treemap":
        groups = {"Research": [("Compute", 22), ("Data", 8)],
                  "Product": [("Build", 25), ("QA", 13), ("Design", 12)],
                  "Operations": [("Hosting", 15), ("Support", 5)]}
        import numpy as np

        totals = [(name, sum(value for _, value in items)) for name, items in groups.items()]
        areas = [
            width * height
            for name, _, parent in treemap._squarify(totals, 0, 0, 2, 1)
            for _, _, (_, _, width, height) in treemap._squarify(groups[name], *parent)
        ]
        assert len(areas) == 7
        assert math.isclose(sum(areas), 2)
        assert sorted(round(area, 6) for area in areas) == [v / 50 for v in [5, 8, 12, 13, 15, 22, 25]]

        fig = treemap.plot(groups, title="Budget by team", subtitle="Share of spend, k$")
        ax = fig.axes[0]
        fig.canvas.draw()
        pixels = np.asarray(fig.canvas.buffer_rgba())

        def alpha_at(x, y):
            col, row_from_bottom = ax.transData.transform((x, y))
            return pixels[pixels.shape[0] - 1 - int(row_from_bottom), int(col), 3]

        assert alpha_at(0.50, 0.15) == 0  # Build / QA
        assert alpha_at(0.75, 0.52) == 0  # QA / Design
        assert alpha_at(0.25, 0.15) > 0  # Build fill
        assert {"Build", "QA", "Design"} <= {text.get_text().splitlines()[0] for text in ax.texts}
    elif name == "gantt":
        tasks = [("Extract", 0, 3), ("Validate", 3, 5), ("Compare", 5, 9)]
        ax = gantt.plot(tasks, xlabel="Elapsed days", dependencies=[("Extract", "Validate"),
                        ("Validate", "Compare")], milestones=[("Review", 9)], duration_label="{:g} d",
                        title="Pipeline schedule", subtitle="Planned days per step").axes[0]
        bars = [patch for patch in ax.patches if isinstance(patch, _style.RoundedBar)]
        assert [(bar.get_x(), bar.get_width()) for bar in bars] == [(0, 3), (3, 2), (5, 4)]
        assert len(ax.collections) == 1  # the milestone diamonds
        arrows = [text for text in ax.texts if text.arrow_patch is not None]
        assert len(arrows) == 2 and sorted(text.get_text() for text in ax.texts if not text.arrow_patch) == [
            "2 d", "3 d", "4 d"]
    elif name == "dumbbell":
        ax = dumbbell.plot([("North", 31, 45), ("West", 47, 41), ("South", 25, 25)],
                           xlabel="Devices inspected per hour", title="Inspection rate by site",
                           subtitle="Before and after the new scanner").axes[0]
        assert len(ax.collections[0].get_segments()) == 3
    elif name == "small_multiples":
        x = [1, 2, 3, 4]
        axes = small_multiples.plot([("North", x, [4, 3, 5, 4]),
                                     ("West", x, [2, 5, 4, 5]),
                                     ("South", x, [3, 3, 2, 3])],
                                    xlabel="Week", ylabel="Incidents per week",
                                    title="Incidents by region", subtitle="Four weeks").axes
        assert len(axes) == 3 and all(ax.get_visible() for ax in axes)  # three panels, one row
        assert axes[0].get_shared_y_axes().joined(axes[0], axes[1])
        assert axes[0].get_shared_x_axes().joined(axes[0], axes[2])
        assert "Incidents per week" in [text.get_text() for text in plt.gcf().texts]
        four = small_multiples.plot([(name, x, [1, 2, 3, 4]) for name in "ABCD"], xlabel="", ylabel="")
        assert [ax.get_visible() for ax in four.axes] == [True] * 4  # 2 x 2, no empty panel
        plt.close(four)
    elif name == "waterfall":
        ax = waterfall.plot(12, [("Orders", 16), ("Returns", -32), ("Credits", 2)],
                            ylabel="Balance (units)", title="Where the balance went",
                            subtitle="Opening balance to closing total").axes[0]
        assert ax.patches[-1].get_height() == -2
        assert ax.patches[-1].get_y() == 0
    elif name == "lollipop":
        ax = lollipop.plot([("East", 26), ("North", 19), ("West", -9), ("South", 41)],
                           xlabel="Net change (units)", title="Net change by region",
                           subtitle="Units, this quarter").axes[0]
        assert [label.get_text() for label in ax.get_yticklabels()] == [
            "South", "East", "North", "West"
        ]
        assert all(segment[0, 0] == 0 for segment in ax.collections[0].get_segments())

    assert plt.get_backend().lower() == "agg"
    assert len(plt.get_fignums()) == 1


def main(output):
    kit = Path(__file__).resolve().parents[1]
    output.mkdir(parents=True, exist_ok=True)
    for name in NAMES:
        base = output / name
        subprocess.run([sys.executable, str(kit / "mkfig.py"), str(base),
                        str(Path(__file__).resolve()), "--render", name], check=True)
        light = base.with_name(f"{name}-light.png").read_bytes()
        dark = base.with_name(f"{name}-dark.png").read_bytes()
        assert light.startswith(b"\x89PNG\r\n\x1a\n") and dark.startswith(b"\x89PNG\r\n\x1a\n")
        assert light != dark


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--render":
        render(sys.argv[2])
    elif len(sys.argv) == 2:
        main(Path(sys.argv[1]))
    else:
        sys.exit(__doc__)
