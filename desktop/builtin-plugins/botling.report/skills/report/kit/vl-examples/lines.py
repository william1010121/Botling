"""Layer lines, observations, and labels using inline records."""
import altair as alt

series = {
    "方案 A": [65, 67, 67, 71, 74, 73, 77, 80],
    "方案 B": [64, 65, 67, 68, 69, 72, 71, 74],
    "基準": [62, 64, 63, 64, 66, 65, 67, 68],
}
data = alt.InlineData(values=[
    {"week": week, "score": score, "series": name}
    for name, scores in series.items()
    for week, score in enumerate(scores, start=1)
])
base = alt.Chart(data).encode(
    x=alt.X("week:Q", title="週次", scale=alt.Scale(domain=[1, 8]),
            axis=alt.Axis(values=list(range(1, 9)), labelFlush=False)),
    y=alt.Y("score:Q", title="驗證準確率（%）", scale=alt.Scale(domain=[60, 82]),
            axis=alt.Axis(values=[60, 65, 70, 75, 80])),
    color=alt.Color("series:N", sort=list(series), legend=None),
)
lines = base.mark_line(strokeWidth=2.6)
points = base.mark_circle(size=38, opacity=1)
ends = base.transform_filter(alt.datum.week == 8).transform_calculate(
    label="datum.series + '  ' + datum.score + '%'"
).mark_text(align="left", dx=10).encode(text="label:N")
chart = (lines + points + ends).properties(
    width=466,
    height=215,
    title=alt.Title("方案 A 的準確率領先幅度擴大", subtitle="三組模型每週在同一驗證集上的結果（示意）"),
)
