"""Headless smoke and geometry checks. Run: python3 smoke.py OUTPUT_DIRECTORY."""
import subprocess
import sys
from pathlib import Path

NAMES = ("sankey", "treemap", "gantt", "dumbbell", "small_multiples", "waterfall", "lollipop")


def render(name):
    # The mkfig runner puts kit/ on sys.path and selects the theme before calling this file.
    import math

    import matplotlib.pyplot as plt

    from recipes import dumbbell, gantt, lollipop, sankey, small_multiples, treemap, waterfall

    if name == "sankey":
        flows = [("Intake A", "Reuse", 40), ("Intake A", "Review", 20),
                 ("Intake B", "Reuse", 10), ("Intake B", "Discard", 30)]
        ax = sankey.plot(flows, unit="kg").axes[0]
        for patch, (_, _, amount) in zip(ax.patches[-4:], reversed(flows)):
            points = patch.get_path().vertices
            assert math.isclose(points[7][1] - points[0][1], amount)
            assert math.isclose(points[4][1] - points[3][1], amount)
    elif name == "treemap":
        groups = {"Research": [("Compute", 22), ("Data", 8)],
                  "Product": [("Build", 25), ("QA", 13), ("Design", 12)],
                  "Operations": [("Hosting", 15), ("Support", 5)]}
        ax = treemap.plot(groups).axes[0]
        filled = [patch for patch in ax.patches if patch.get_alpha() == 0.16]
        assert len(filled) == 7
        assert math.isclose(sum(p.get_width() * p.get_height() for p in filled), 2)
        assert sorted(round(p.get_width() * p.get_height(), 6) for p in filled) == [
            v / 50 for v in [5, 8, 12, 13, 15, 22, 25]
        ]
    elif name == "gantt":
        tasks = [("Extract", 0, 3), ("Validate", 3, 5), ("Compare", 5, 9)]
        ax = gantt.plot(tasks, xlabel="Elapsed days", dependencies=[("Extract", "Validate"),
                        ("Validate", "Compare")], milestones=[("Review", 9)]).axes[0]
        assert len(ax.collections) == 4 and len(ax.texts) == 2
    elif name == "dumbbell":
        ax = dumbbell.plot([("North", 31, 45), ("West", 47, 41), ("South", 25, 25)],
                           xlabel="Devices inspected per hour").axes[0]
        assert len(ax.collections[0].get_segments()) == 3
    elif name == "small_multiples":
        x = [1, 2, 3, 4]
        axes = small_multiples.plot([("North", x, [4, 3, 5, 4]),
                                     ("West", x, [2, 5, 4, 5]),
                                     ("South", x, [3, 3, 2, 3])],
                                    xlabel="Week", ylabel="Incidents").axes
        assert axes[0].get_shared_y_axes().joined(axes[0], axes[1])
        assert axes[0].get_shared_x_axes().joined(axes[0], axes[2])
        assert not axes[-1].get_visible()
    elif name == "waterfall":
        ax = waterfall.plot(12, [("Orders", 16), ("Returns", -32), ("Credits", 2)],
                            ylabel="Balance (units)").axes[0]
        assert ax.patches[-1].get_height() == -2
        assert ax.patches[-1].get_y() == 0
    elif name == "lollipop":
        ax = lollipop.plot([("East", 26), ("North", 19), ("West", -9), ("South", 41)],
                           xlabel="Net change (units)").axes[0]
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
