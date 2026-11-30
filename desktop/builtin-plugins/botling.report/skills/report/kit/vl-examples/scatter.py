"""Fit a linear trend to paired observations with a Vega-Lite transform."""
import altair as alt

pairs = [
    (12, 21), (16, 34), (18, 26), (21, 35), (23, 42), (25, 31),
    (28, 45), (30, 37), (32, 49), (35, 43), (37, 54), (40, 45),
    (42, 57), (45, 59), (48, 49), (51, 65), (54, 53), (56, 66),
    (59, 62), (61, 73), (63, 66), (66, 74), (69, 68), (71, 83),
]
data = alt.InlineData(values=[{"hours": x, "runs": y} for x, y in pairs])
base = alt.Chart(data).encode(
    x=alt.X("hours:Q", title="每週運轉時數", scale=alt.Scale(domain=[10, 75]),
            axis=alt.Axis(values=[10, 20, 30, 40, 50, 60, 70])),
    y=alt.Y("runs:Q", title="每週完成批次", scale=alt.Scale(domain=[15, 90]),
            axis=alt.Axis(values=[20, 35, 50, 65, 80])),
)
points = base.mark_circle(size=62, opacity=1)
fit = base.transform_regression("hours", "runs").mark_line(strokeWidth=2.2, strokeDash=[6, 4])
chart = (fit + points).properties(
    width=525,
    height=236,
    title=alt.Title("運轉時數較長的站點通常完成更多批次",
                    subtitle="每點為一個站點，虛線為線性迴歸（示意）"),
)
