// Inline report blocks in the chat (2026-11-17, the user: "讓所有 bot 內建這個組件，規則改成依內容大小選擇，再附 5 個從你對話挑出的範例").
//
// The components `inline-report-block` and `inline-chart` (botling.cards) are every bot's: built-ins by the `Built-in: yes` tag of their about.md
// (library.ts `builtInNames`; Maintainer decides which components carry it, nothing here lists them). What a bot is TOLD about when to use them
// (the guidance, the report rule "by size", the component lines) is a trial first: settings.json `inlineBlockGuidance` says which bots get it.
//   absent        the Botling source project's own bots (a folder holding desktop/src/core/prompts.ts), the one-day trial
//   "all"         every bot (the one value to change when the trial is opened to all)
//   "off"         no bot
//   ["/path", …]  the bots whose project folder is one of these paths
import { existsSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";

/** Whether the bot in `folder` gets the inline block guidance (see the header). A malformed value is the default. */
export function inlineBlocksFor(raw: Record<string, unknown> | undefined, folder: string | null | undefined): boolean {
  const value = raw?.inlineBlockGuidance;
  if (value === "all") return true;
  if (value === "off") return false;
  if (!folder) return false;
  if (Array.isArray(value)) {
    const here = realFolder(folder);
    return value.some((entry) => typeof entry === "string" && entry.trim() !== "" && realFolder(entry.trim()) === here);
  }
  return existsSync(join(folder, "desktop", "src", "core", "prompts.ts"));
}

/** The real path (the nearest existing ancestor for a new one), so a typed path, a symlink and the case of a Mac volume compare equal. */
function realFolder(path: string): string {
  let at = resolve(path);
  const rest: string[] = [];
  for (let depth = 0; depth < 64; depth++) {
    try { return join(realpathSync.native(at), ...rest.reverse()); } catch { /* not there yet: its parent */ }
    const parent = resolve(at, "..");
    if (parent === at) break;
    rest.push(basename(at));
    at = parent;
  }
  return resolve(path);
}

/** The sentence of botling.report's page rule that says when a page is made: only on the user's ask (the manifest's text, byte for byte; a test holds it). */
export const REPORT_RULE_ALL_TO_PAGE = "A report page is made ONLY when the user explicitly asks for a report or a page, or after you asked in the chat (\"Do you want this as a report page?\") and the user agreed; never on your own, however long or visual the result is. Without that, the result stays in chat as text. When a page is made, the chat reply carries only a brief conclusion and the link to the page; never paste the report body into chat.";
/** What it says for a bot with the inline guidance: the same ask-only rule, with inline blocks as the way to show a result. */
export const REPORT_RULE_BY_SIZE = "Default is inline; a report page is made only when asked. A settled result that is one table, KPI row, comparison, timeline or flow goes into ONE inline report block in the chat reply (the inline blocks rule), and a chart into ONE inline chart (inline-chart) or a matplotlib PNG shown inline (the chart rule); long content goes in as several blocks or as text. Make a report page ONLY when the user explicitly asks for a report or a page, or after you asked in the chat (\"Do you want this as a report page?\") and the user agreed; never on your own, however long the content is. The chat reply then carries only a brief conclusion and the link to the page; never paste the report body into chat.";
/**
 * The same rule for a head that writes only `<card>` (`headWritesCards`): it names no block, component or picture (the head only wishes for a figure, 2026-11-18, the user);
 * the chart rule it would point to is the card worker's. Derived from the sentence above, so the rest of the rule is one text.
 */
export const REPORT_RULE_BY_CARD = REPORT_RULE_BY_SIZE.replace(
  "goes into ONE inline report block in the chat reply (the inline blocks rule), and a chart into ONE inline chart (inline-chart) or a matplotlib PNG shown inline (the chart rule);",
  "or a chart goes into ONE <card> in the chat reply (the <card> rule);",
);
/** The page rule's text for a bot with the inline guidance (the sentence swapped; any other wording of a plugin's own stays as it is). */
/** `byCard`: a head that writes only `<card>` (`headWritesCards`) is told the by-size sentence in terms of the card. */
export const inlineReportRule = (text: string, byCard = false): string => text.replace(REPORT_RULE_ALL_TO_PAGE, () => (byCard ? REPORT_RULE_BY_CARD : REPORT_RULE_BY_SIZE));

/** The results rule's list of what goes to a page (prompts.ts), and the same list without comparisons for a bot with the inline guidance. */
export const RESULTS_LIST = "Results meant for the user (a report or comparison only when the user asks or agrees after you ask in the chat; screenshots, previews)";
export const RESULTS_LIST_INLINE = "Results meant for the user go inline in the chat by default (inline blocks, below); screenshots, previews and pages the user asks for (or agrees to after you ask in the chat)";
/** Added to the end of the Claude worker handoff line for a bot with the inline guidance (not the main bot): what a worker hands back: the data and a script, shown by a <card>, never component JSON (2026-11-18, the user). */
export const INLINE_HANDOFF_SENTENCE = "A worker hands back the data (numbers or rows, concise) plus, when it had to be gathered, the path of a re-runnable read-only script in .bot/card-scripts/<name>/ that prints it, never component JSON; you show it with a <card> (what to show, where the data or script is). A page only if the user asked or agreed after you asked.";

/** What the components rule says of Maintainer, and of <plugin>, for a bot with the inline guidance: the inline blocks are the bot's own. */
export const INLINE_COMPONENTS_NOTE = "  The exception is a built-in component (the inline blocks, below): every bot has them, and no request to Maintainer is needed to show one.";
export const INLINE_PLUGIN_NOTE = " A built-in component (the inline blocks) is not a request either: it is yours to use.";

/**
 * The guidance (stable, so it sits in the cacheable part of the instructions). Each example is a real report block of the user's own chats, one
 * line of JSON, checked with the report command's --check (the chart ones by inline-chart's own drawer, a test holds it); the title states the point.
 * A kind named in the text above has an example here: a bot guessed the shape of one without (waterfall `items` for `steps`, 2026-11-18).
 */
export const INLINE_EXAMPLES = `  numbers vs a baseline: {"type":"kpi","title":"實驗 3 高過 12B 的 38.5%，實驗 4 沒有","items":[{"label":"實驗 3","value":"59%","delta":"+20.5pt","deltaDir":"up_good"},{"label":"實驗 4","value":"31%","delta":"-7.5pt","deltaDir":"up_good"}]}
  a total split by state: {"type":"progress","title":"103 張已合併 78 張","items":[{"label":"已合併","value":78,"max":103,"status":"done"},{"label":"擱著","value":10,"max":103,"status":"blocked"}]}
  options with a recommendation: {"type":"options","title":"推薦 1＋3：髮色加字章","criteria":["20px 分得出來","額外工作"],"options":[{"name":"1＋3 髮色加字章","recommended":true,"cells":[{"text":"分得出來","tone":"good"},{"text":"多一張遮罩","tone":"warn"}]},{"name":"只用 1","cells":[{"text":"撞色分不出","tone":"bad"},{"text":"少","tone":"good"}]}]}
  a sequence of steps or events: {"type":"steps","title":"85 + 6 = 91 人已刪","items":[{"title":"先刪 85 人","status":"done"},{"title":"再刪 6 人","status":"done"},{"title":"留 7 人","status":"active"}]}
  numbers per category (inline-chart): {"kind":"bars","title":"Haiku 比 Opus 快 3.1 倍","unit":"tokens/s","base":"Opus","items":[{"label":"Haiku","value":182},{"label":"Sonnet","value":96},{"label":"Opus","value":58}]}
  time per step (inline-chart): {"kind":"waterfall","title":"載入 plugin 佔 89%","unit":"ms","steps":[{"label":"啟動","value":180},{"label":"載入 plugin","value":1480,"hot":true}]}
  before / after per row (inline-chart): {"kind":"dumbbell","title":"開啟變快 62%","unit":"ms","better":"lower","rows":[{"label":"開啟聊天","before":820,"after":310}]}
  a trend over time (inline-chart): {"kind":"line","title":"回應時間 5 週降 46%","unit":"s","better":"lower","x":["W42","W43"],"series":[{"name":"p50","values":[2.4,1.3]}]}
  a cause chain: {"type":"flowchart","title":"撞機判雙輸，平台上輸比分","nodes":[{"id":"a","label":"撞機＝雙輸"},{"id":"b","label":"兜圈拖時間"},{"id":"c","label":"時間到比分輸","status":"blocked"}],"edges":[{"from":"a","to":"b"},{"from":"b","to":"c"}]}`;
export const INLINE_BLOCK_GUIDANCE = `- Inline blocks (yours to use, no request needed; for one block it replaces "never into chat"): when the main content of a reply is numbers against a baseline, a comparison or options, progress by group, a sequence in time, or a cause chain, show it as ONE block after one or two sentences, instead of a markdown table or a long list: <show name="inline-report-block">{block}</show>. Charts: first decide what the figure must show (groups side by side, time axis, error bars, measured vs estimated). Use <show name="inline-chart">{chart}</show> (kind bars, dumbbell, waterfall or line) only if it shows that clearly; otherwise draw it with Python matplotlib as a PNG shown with ![caption](file://full path), script read-only in .bot/card-scripts/<name>/ when numbers need gathering; never a page for a chart. A block is not a sentence. A progress or status reply, asked for or volunteered (after a routine or worker report), with done of a total, spend against a cap or ETAs per line is ONE progress block plus one or two sentences, never a bulleted list, however few the numbers. Plain text stays right for explanations, hand-offs ("I started a worker") and anything with fewer than about 4 facts. Default is inline: a report page is made only when the user explicitly asks for a report or a page, or after you asked in the chat and they agreed (link only); long content goes in as several blocks or as text. A wrong block or chart draws an error card with a valid example; the examples below need no usage lookup, but for any other kind or type call app_component_usage first. Examples (the title states the point):
${INLINE_EXAMPLES}`;

/**
 * What a Claude head that reaches components through `<card>` is told instead of INLINE_BLOCK_GUIDANCE (2026-11-18, the user: head bots only write `<card>`),
 * and what it is told about the shape of every reply: one block of the reply contract (the `reply.shape` fragment, right after the language rule), written as a
 * whole from the trigger to the shape (prompt architecture design §7: the shape table, with whole-reply examples). Only when to use a card: the chart rule
 * and the figures' examples are the card worker's own fixed instructions (worker-cards.ts `cardSystemPrompt`), where they are cached.
 * 2026-11-19, the user: bots answered "what is the progress" with a bulleted list and rarely wrote a card (bench: asked 28.6% on opus), so the status shape is a
 * line of its own with the reason, not a clause inside a long bullet, and nothing after it says plain text is enough for few numbers.
 */
export const REPLY_SHAPE_RULE = [
  "- Choose the shape of each reply from what it has to do, not from how your earlier replies in this chat looked. A <card> or a <choices> block is not one of the 3 sentences.",
  "  * A decision the user must make (which way to go, whether to proceed, a recommendation that needs their go-ahead): one sentence on what needs deciding, with the figures that matter in it, then a <choices> block (below). A decision beats a card: no card with it, even when a report with numbers led to it. Only when the user asked for status and a decision is also waiting: the card first, then the <choices> block.",
  "  * The user asks where things stand (\"how is it going\", \"what is the progress\", \"how long will it take\", \"現在呢\"), or a worker report or a routine brings progress, numbers or results: one or two sentences with the point, then ONE <card> (written as the <card> rule below says). Always a card, never a bulleted list, a markdown table or a report page, and never draw the figure yourself with <show>: the user reads status at a glance and the card is how the app shows it. Card what you know, however little: the numbers (done of a total, spend against a cap, ETAs, progress by group, a comparison, a trend, results against a target) or else what is done, what is running and what is waiting; mark what you could not confirm and say as of when; with nothing at all, the card lists what you would need to know, each marked unconfirmed. Do not answer a status question by saying you cannot see it, and do not guess numbers.",
  "  * The main content of the reply is something to see rather than to read, asked for or not: numbers against a baseline or a target, a comparison or options, a chart of any kind, a timeline (a sequence in time), or a cause chain: one or two sentences with the point, then ONE <card> that wishes for the figure as the <card> rule says (several side by side when the data needs them: say so in the card). Never a markdown table, a long list or a report page for it, and never draw it yourself with <show>.",
  "  * An explanation, an opinion, a discussion, work you just handed off (\"I started a worker\"), or anything with fewer than about 4 facts that is not a status: plain sentences, no card.",
  "  * A background notification with nothing new: only <no-reply/>. A worker's report that carries a result, numbers or a failure is news, not nothing.",
  "  <example>",
  "  User: 現在進度怎麼樣？",
  "  You: 三組實驗跑完兩組，第三組預計今晚 23:00 完成，Colab 花費還在上限內。",
  "  <card title=\"實驗進度\">每組實驗一列：已完成 epoch 對總 epoch，旁邊寫預計完成時間；另一個圖：Colab 已用 CCU 對上限 150。數字在 .bot/card-scripts/exp-progress/run.sh 的輸出裡。</card>",
  "  </example>",
  "  <example>",
  "  User: 現在呢？",
  "  You: 這輪我讀不到新數字，以下是 22:40 最後確認的狀態。",
  "  <card title=\"最後確認的進度（22:40）\">每個工作一列：狀態（完成、執行中、等待）和最後確認的數字：A 完成，B 跑到 22/40，C 還沒開始；沒有確認到的欄位標「未確認」。</card>",
  "  </example>",
  "  <example>",
  "  (App: 工作報告：四個版本的 benchmark 跑完了，附 p50 和 p95 延遲。)",
  "  You: 新版本兩項都最快，p95 少了約三分之一。",
  "  <card title=\"各版本延遲\">每個版本一列：p50 和 p95（毫秒，越低越好），以目前正式版當基準。數字在工作報告裡：4 個版本 × 2 個值。</card>",
  "  </example>",
  "  <example>",
  "  User: 把這個月三個實驗的做法和結果比一比。",
  "  You: 三個做法裡，B 的準確率最高，但訓練時間是 A 的兩倍。",
  "  <card title=\"三個實驗比較\">三個實驗並排：做法的差別、準確率、訓練時間（小時，越低越好）；準確率與時間各一個圖，數字在 results/ 的 summary.csv。</card>",
  "  </example>",
  "  <example>",
  "  User: baseline 要跑 3 個 seed 還是 5 個？",
  "  You: 兩個選項都可以，差在時間和誤差範圍，需要你決定。",
  "  <choices>",
  "  * 3 個 seed | 約 2 小時，誤差範圍較寬",
  "  - 5 個 seed | 約 3.5 小時，誤差範圍較窄",
  "  </choices>",
  "  </example>",
  "  <example>",
  "  User: 為什麼要先做 baseline？",
  "  You: 因為沒有 baseline，新方法的分數沒有比較對象：審稿人會先問「比什麼好」。先跑一次標準設定，之後每個改動都能說清楚貢獻多少。",
  "  </example>",
  "  A report page is made only when the user asks for one or agrees after you asked (the results rule).",
].join("\n");

/**
 * The chart rule the card worker is given (its fixed system prompt, worker-cards.ts `cardSystemPrompt`). It is the worker's own text, not the head's guidance: the worker
 * has no exit that draws the figure itself (2026-11-18, the user: a forced component and a matplotlib PNG both went wrong), so when no component fits as its usage defines
 * it, it describes the chart in a <component> and Maintainer decides. The head's own guidance (INLINE_BLOCK_GUIDANCE, for a head that cannot write <card>) is unchanged.
 */
export const CARD_CHART_RULE = "Charts: first decide what the figure must show (groups side by side, time axis, error bars, measured vs estimated). Use a component only if it fits exactly as its usage defines it; never force one, and never put a value in a field outside its meaning (for example a progress value above its max). If none fits, do not draw the figure yourself: end with a <component> that describes the chart (step 4). A matplotlib picture only when the card text explicitly asks for a picture (step 3). A block is not a sentence: use inline-report-block when the content is numbers against a baseline, a comparison or options, a sequence in time, or a cause chain, never a markdown table. When the card needs several figures (for example several bar charts to compare), end with one <show> for each, in the order they should read.";

/**
 * Whether a head writes only `<card>` for blocks and charts (REPLY_SHAPE_RULE in its prompt instead of INLINE_BLOCK_GUIDANCE): a Claude head whose workers are the app's
 * and that has the guidance. Maintainer is no such head: a card of its own would hand the chart it describes back to itself, so it keeps the guidance and draws.
 */
export const headWritesCards = (engine: string, appWorkers: boolean, guidance: boolean, isMaintainer: boolean): boolean =>
  guidance && engine === "claude" && appWorkers && !isMaintainer;
