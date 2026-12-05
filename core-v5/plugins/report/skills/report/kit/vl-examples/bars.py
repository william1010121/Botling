"""A sorted bar chart with a single accent and direct value labels."""
import altair as alt

rows = [
    {"item": "人工複核", "minutes": 42},
    {"item": "欄位比對", "minutes": 27},
    {"item": "寄送通知", "minutes": 8},
    {"item": "整理附件", "minutes": 19},
    {"item": "確認格式", "minutes": 12},
]
rank = [row["item"] for row in sorted(rows, key=lambda row: row["minutes"], reverse=True)]
base = alt.Chart(alt.InlineData(values=rows)).encode(
    y=alt.Y("item:N", title=None, sort=rank,
            axis=alt.Axis(labelPadding=12),
            scale=alt.Scale(paddingInner=0.36)),
    x=alt.X("minutes:Q", axis=None, scale=alt.Scale(domain=[0, 47])),
)
reference = base.transform_filter(alt.datum.item != "人工複核").mark_bar(
    cornerRadiusEnd=4, style="reference-bar",
)
focus = base.transform_filter(alt.datum.item == "人工複核").mark_bar(cornerRadiusEnd=4)
labels = base.mark_text(align="left", dx=8).encode(text="minutes:Q")
chart = (reference + focus + labels).properties(
    width=483,
    height=192,
    title=alt.Title("人工複核是最耗時的步驟", subtitle="每批平均耗時，單位為分鐘（示意）"),
)
