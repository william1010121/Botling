// A review page for the inline cards: the real card modules (inline-card.ts, workflow-card.ts, question-group.ts) drawn with the chat
// page's own chat.css, in chat rows like the app's. Not shipped; `node Web/preview/build.mjs <outdir>` builds it.
import type { WorkflowPlanView, WorkflowReviewStep, WorkflowRunView } from "../../desktop/src/contract/workflow";
import { setLanguage } from "../src/i18n";
import { cardButton, cardChip, cardRow, cardRows, el, icon, iconButton, inlineCard } from "../src/inline-card";
import { questionGroupElement } from "../src/question-group";
import { workflowCard, type WorkflowCardView } from "../src/workflow-card";

setLanguage("zh-Hant");
const params = new URLSearchParams(location.search);
if (params.get("theme") === "light") document.documentElement.dataset.theme = "light";
const page = params.get("page") ?? "chat";
const avatar = params.get("avatar") ?? "";
const root = document.getElementById("messages")!;

const markdown = (html: string) => { const box = el("div", "markdown"); box.innerHTML = html; return box; };
function botRow(text: string, ...parts: Node[]): HTMLElement {
  const row = el("div", "row bot wide");
  const img = el("img", "avatar"); img.src = avatar; img.alt = "";
  const column = el("div", "bot-column wide");
  const bubble = el("div", "bubble bot-bubble wide");
  bubble.append(markdown(text ? `<p>${text}</p>` : ""), ...parts);
  column.append(bubble);
  row.append(img, column);
  return row;
}
function userRow(text: string): HTMLElement {
  const row = el("div", "row user");
  const body = el("div", "user-body");
  body.append(el("div", "bubble user-bubble", text));
  row.append(body);
  return row;
}
/** A message with only a card, no avatar column: how a card sits in a narrow Board tile or a phone. */
function slot(width: number, ...parts: Node[]): HTMLElement {
  const bubble = el("div", "bubble bot-bubble wide");
  bubble.style.width = `${width}px`;
  bubble.append(...parts);
  return bubble;
}

// ---- the plan a PipelineRunner preflight would return ----
const step = (id: string, engine: WorkflowReviewStep["engine"], model: string, effort: string | null, task: string, needs: string[] = [], extra: Partial<WorkflowReviewStep> = {}): WorkflowReviewStep =>
  ({ id, engine, model, effort, task, needs, access: "read", ...extra });
const plan: WorkflowPlanView = {
  id: "pl_81c4", goal: "修正登入逾時被登出的問題並補上測試", workspace: "~/work/shop-web",
  steps: [
    step("find-cause", "claude", "Sonnet 5.5", "high", "讀登入與 session 相關程式，找出逾時被登出的原因，附上檔案與行號。"),
    step("inspect-session", "codex", "GPT 6.2 Sol", "medium", "檢查現有 session 設定、cookie 有效期與既有測試，列出可修改的位置。"),
    step("plan-fix", "claude", "Sonnet 5.5", "high", "合併前兩步的發現，寫出具體的修改方案與測試清單。", ["find-cause", "inspect-session"]),
    step("update-session", "claude", "Sonnet 5.5", null, "依方案修改 src/auth/session.ts，延長並更新逾時判斷，跑型別檢查。", ["plan-fix"], { access: "write", workspaceWrite: "unsandboxed", monitor: { maxMinutes: 30, stopOn: "task-terminal" } }),
    step("add-tests", "codex", "GPT 6.2 Sol", "medium", "為逾時與續期補上單元測試，並執行相關測試檔。", ["plan-fix"], { access: "write", workspaceWrite: "sandboxed", monitor: { maxMinutes: 20, stopOn: "task-terminal" } }),
    step("report", "agy", "Neon", null, "彙整修改內容與測試結果，寫成給你的報告。", ["update-session", "add-tests"]),
  ],
};
type S = WorkflowRunView["steps"][number];
const run = (state: WorkflowRunView["state"], steps: S[], report: string | null = null): WorkflowRunView => ({ plan, state, steps, report });
const st = (id: string, state: S["state"], result: string | null = null): S => ({ id, state, result });
const early = [st("find-cause", "done"), st("inspect-session", "done"), st("plan-fix", "done")];
const REPORT = "已修正逾時判斷";
const times = { "find-cause": "1:12", "inspect-session": "0:48", "plan-fix": "0:35", "update-session": "1:04", "add-tests": "0:52", report: "0:41" };
const noop = () => {};
const handlers = { approve: noop, decline: noop, revise: noop, stop: noop, retry: noop, rerun: noop, openReport: noop };
const card = (view: WorkflowCardView) => workflowCard(view, handlers);

const views: Record<string, WorkflowCardView> = {
  proposed: { kind: "proposed", plan },
  starting: { kind: "proposed", plan, starting: true },
  running: { kind: "run", elapsed: "3:46", times, run: run("running", [...early, st("update-session", "running", "正在編輯 src/auth/session.ts · 已完成 4 個工具"), st("add-tests", "running", "正在寫 session.test.ts · 3 個案例已通過"), st("report", "waiting")]) },
  done: { kind: "run", elapsed: "4:27", times, run: run("done", [...early, st("update-session", "done"), st("add-tests", "done"), st("report", "done")], REPORT) },
  failed: { kind: "run", elapsed: "2:51", times: { ...times, "update-session": "1:36" }, run: run("failed", [...early, st("update-session", "failed", "型別檢查失敗：session.ts(42,7) 的 expiresAt 型別不符"), st("add-tests", "done"), st("report", "skipped")], REPORT) },
  cancelled: { kind: "run", elapsed: "2:05", times, run: run("cancelled", [...early, st("update-session", "cancelled"), st("add-tests", "cancelled"), st("report", "cancelled")]) },
  restoredDone: { kind: "run", elapsed: "4:27", times, restoredAt: "昨天 14:08", collapsed: true, run: run("done", [...early, st("update-session", "done"), st("add-tests", "done"), st("report", "done")], REPORT) },
  restoredCut: { kind: "run", elapsed: "3:12", times, restoredAt: "14:08", interrupted: ["update-session", "add-tests"], run: run("failed", [...early, st("update-session", "failed"), st("add-tests", "failed"), st("report", "skipped")]) },
};

// ---- other cards ----
function chart(): HTMLElement {
  const W = 560, H = 230, L = 40, R = 96, T = 12, B = 30;
  const weeks = [1, 2, 3, 4, 5, 6, 7, 8];
  const series = [
    { name: "方案 A", color: "var(--blue)", v: [58, 63, 67, 71, 74, 78, 81, 84] },
    { name: "方案 B", color: "var(--orange)", v: [55, 58, 62, 64, 68, 70, 73, 76] },
    { name: "基準", color: "var(--faint)", v: [52, 53, 55, 55, 57, 58, 59, 60] },
  ];
  const x = (i: number) => L + (i * (W - L - R)) / (weeks.length - 1);
  const y = (v: number) => T + ((90 - v) * (H - T - B)) / 40;
  let svg = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="三個方案的準確率隨週數上升" font-size="11" style="display:block">`;
  for (const g of [50, 60, 70, 80, 90]) svg += `<line x1="${L}" x2="${W - R}" y1="${y(g)}" y2="${y(g)}" stroke="var(--line)"/><text x="${L - 8}" y="${y(g) + 4}" text-anchor="end" fill="var(--faint)">${g}</text>`;
  weeks.forEach((wk, i) => { svg += `<text x="${x(i)}" y="${H - 10}" text-anchor="middle" fill="var(--faint)">${wk}</text>`; });
  for (const s of series) {
    svg += `<polyline fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${s.v.map((v, i) => `${x(i)},${y(v)}`).join(" ")}"/>`;
    const last = s.v.length - 1;
    svg += `<circle cx="${x(last)}" cy="${y(s.v[last]!)}" r="3.5" fill="${s.color}"/><text x="${x(last) + 9}" y="${y(s.v[last]!) + 4}" fill="${s.color}" font-weight="600">${s.name} ${s.v[last]}%</text>`;
  }
  return Object.assign(el("div", ""), { innerHTML: svg + "</svg>" }).firstElementChild as HTMLElement;
}
const chartActions = () => [iconButton("copy", "複製圖片"), iconButton("download", "存成圖片"), iconButton("expand", "放大")];
const chartHead = { kind: "chart", icon: "chart", title: "方案 A 的準確率隨訓練週數增加", sub: "每週一次評測 · 單位 %" } as const;
function chartCard(): HTMLElement {
  const body = el("div", ""); body.style.padding = "12px 12px 8px"; body.append(chart());
  return inlineCard({ ...chartHead, actions: chartActions(), body: [body], flush: true, note: "Plotly · inline SVG" });
}
const chartLoading = () => inlineCard({ ...chartHead, state: "running", statusText: "繪製中", loading: { text: "正在繪製圖表…", plot: true } });
const chartError = () => inlineCard({ ...chartHead, state: "failed", statusText: "失敗", loading: undefined, body: [Object.assign(el("div", "ic-skel ic-skel-plot"), { style: "opacity:.35;animation:none" })], error: { text: "圖表資料格式不正確，沒辦法畫出來。", retry: noop } });

const questions = [
  { question: "要用哪個資料庫？", multiple: false, options: [{ label: "PostgreSQL", detail: "已在用", recommended: true }, { label: "SQLite", detail: "最輕量" }, { label: "MySQL", detail: "" }] },
  { question: "要一起處理哪些功能？", multiple: true, options: [{ label: "登入逾時", detail: "" }, { label: "匯出報表", detail: "" }, { label: "單元測試", detail: "建議", recommended: true }] },
] as never;
const oneQuestion = [questions[0]] as never;

function arenaCard(): HTMLElement {
  return inlineCard({
    kind: "arena", icon: "arena", title: "設計競技場", sub: "和設計師一對一，邊聊邊改", state: "pending", statusText: "待進入", optionalSub: true,
    body: [el("p", "ic-quote", "設計對話裡的行內 Workflow 卡，和圖表卡用同一套樣式。"), Object.assign(el("div", "ic-chips"), {}) as HTMLElement],
    buttons: [cardButton({ kind: "ghost", icon: "close", label: "不用了" }), cardButton({ kind: "primary", icon: "arrowRight", text: "進入競技場" })],
  });
}
function withChips(card: HTMLElement, chips: HTMLElement[]): HTMLElement {
  card.querySelector(".ic-chips")?.append(...chips);
  return card;
}
function scheduleCard(): HTMLElement {
  return inlineCard({
    kind: "schedule", icon: "clock", title: "新增排程", sub: "每個工作日 09:00", state: "pending", optionalSub: true,
    body: [cardRows(
      cardRow("message", "彙整昨天失敗的 CI，整理成三行摘要回報", { label: "內容" }),
      cardRow("repeat", "週一到週五 09:00", { label: "頻率", detail: "下次：明天 09:00" }),
      cardRow("bot", "Claude · Sonnet 5.5", { label: "引擎" }),
    )],
    buttons: [cardButton({ kind: "ghost", icon: "close", label: "取消" }), cardButton({ kind: "primary", icon: "check", text: "確認排程" })],
  });
}
function installCard(): HTMLElement {
  return inlineCard({
    kind: "install", icon: "puzzle", title: "安裝外掛 git-graph", sub: "v0.4.2 · 來自外掛庫", state: "pending", optionalSub: true,
    body: [cardRows(
      cardRow("folder", "讀取專案資料夾", { tag: "" }),
      cardRow("terminal", "執行 git 指令", { warn: true, tag: "需留意" }),
      cardRow("globe", "連到 api.github.com", { warn: true, tag: "需留意" }),
    )],
    buttons: [cardButton({ kind: "ghost", icon: "close", label: "取消" }), cardButton({ kind: "primary", icon: "download", text: "安裝" })],
  });
}

const rows: Node[] = [];
if (page === "chat") {
  rows.push(userRow("登入頁面常常逾時被登出，幫我查原因、修好，還要補上測試。"),
    botRow("這件事可以拆成「查原因 → 定方案 → 改程式＋補測試 → 彙整」，其中兩段能同時做。我排好了一個 workflow，內容都在下面；你確認後按「核准並執行」才會開始。", card(views.proposed!)));
  root.style.maxWidth = "700px";
} else if (page === "states") {
  const grid = el("div", ""); grid.style.cssText = "display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;align-items:start";
  for (const key of ["running", "done", "failed", "cancelled", "restoredCut", "restoredDone"]) grid.append(slot(560, card(views[key]!)));
  root.style.maxWidth = "1240px";
  rows.push(grid);
} else {
  const grid = el("div", ""); grid.style.cssText = "display:grid;grid-template-columns:560px 560px 360px;gap:14px;align-items:start";
  const col = (...nodes: Node[]) => { const c = el("div", ""); c.style.cssText = "display:flex;flex-direction:column;gap:14px;min-width:0"; for (const n of nodes) c.append(slot(560, n)); return c; };
  const narrow = el("div", ""); narrow.style.cssText = "display:flex;flex-direction:column;gap:14px;min-width:0";
  const seeds = [chartCard(), card(views.proposed!), questionGroupElement(oneQuestion, null, noop), installCard()];
  for (const n of seeds) narrow.append(slot(360, n));
  grid.append(
    col(chartCard(), chartLoading(), chartError(), questionGroupElement(questions, null, noop)),
    col(withChips(arenaCard(), [cardChip("folder", "shop-web"), cardChip("branch", "從 main 開 worktree"), cardChip("sparkle", "淺色與深色都出")]), scheduleCard(), installCard(), questionGroupElement(oneQuestion, [{ options: [0], other: null, skipped: false }], null)),
    narrow,
  );
  root.style.maxWidth = "1540px";
  rows.push(grid);
}
root.append(...rows);
void icon;
document.body.dataset.h = String(document.documentElement.scrollHeight);
