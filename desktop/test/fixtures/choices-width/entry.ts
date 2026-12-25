// The chat page as the app draws it (Web/src/main.ts, fed by window.ccb.setState), with replies that carry the
// cards whose width chat-choices-width.test.ts measures. `?style=board|bubble`, `?only=<case id>,…`,
// `?library=choices`: the user's library has a `choices` component, which is then drawn instead of the built-in card.
import "../../../../Web/src/main";
import { setHtmlRenderCard } from "../../../../Web/src/html-render-card";
import { inlineCard } from "../../../../Web/src/inline-card";
import type { ChatState, MessageView } from "../../../../Web/src/types";
import { HTML_RENDER_COMPONENT, HTML_RENDER_INFO } from "../../../src/contract/html-render";

const page = `<!doctype html><meta charset="utf-8"><style>:root{color-scheme:dark}body{margin:0;background:#1c1c20;font:13px sans-serif;color:#e6e6ea}
.two{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px}
.two div{border:1px solid #888;border-radius:10px;padding:12px;min-height:110px}</style>
<div class="two"><div><b>目前</b><p>回覆被壓成一欄窄窄的，右半邊空白。</p></div><div><b>修正後</b><p>卡片用滿整個版面，兩欄並排。</p></div></div>`;
const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(page)));
setHtmlRenderCard(HTML_RENDER_COMPONENT, { ...HTML_RENDER_INFO, sizes: ["4x2"], working: false, hasPrevious: false }, async () => encoded);

const message = (id: string, extra: Partial<MessageView>): MessageView => ({
  id, role: "bot", text: "好。", stamp: null, avatar: null, choices: null, chosen: null, answer: null, open: false, display: null,
  attachments: null, replyTo: null, replyPreview: null, openable: false, sourceEngine: "claude", sourceAuthor: "Garden", ...extra,
});
const render = { htmlRenders: [{ id: "a".repeat(64), title: "兩欄比較", height: 160 }] };
const asked = { choices: [{ label: "合併", detail: "進主線", recommended: false }, { label: "先不要", detail: "", recommended: false }] };
const open = { ...asked, open: true };
const answered = { ...asked, chosen: 0 };
const column = { speaker: "Garden" };
const notice = (choices: string[], text: string) => ({ role: "notice" as const, text, open: true, choices: choices.map(label => ({ label, detail: "", recommended: false })) });

const cases: MessageView[] = [];
for (const [holder, extra] of [["column", column], ["plain", {}]] as const)
  for (const [body, parts] of [["render", render], ["text", {}]] as const)
    for (const [state, choices] of [["open", open], ["answered", answered]] as const)
      cases.push(message(`${holder}-${body}-${state}`, { ...extra, ...parts, ...choices }));
cases.push(
  message("group-render", { ...column, ...render, open: true, choices: asked.choices,
    questions: [{ question: "要怎麼做？", multiple: false, options: asked.choices }] }),
  // What goes under a reply: a task chip and a reaction (each gives or keeps a column), the Ignore line, an answer opened again.
  message("reaction-render", { ...render, ...open, reactions: [{ emoji: "👍", actors: ["you"], own: true }] }),
  message("ignore-render", { ...column, ...render, ...open, canIgnoreQuestion: true }),
  message("unfolded-render", { ...column, ...render, ...answered }),
  message("unfolded-text", { ...column, ...answered }),
  message("install", notice(["Install", "Don't install"], "安裝 ripgrep？")),
  message("restart", notice(["Restart now", "Send on current settings"], "等工作做完就重新啟動。")),
);

const only = new URLSearchParams(location.search).get("only")?.split(",");
const library: ChatState["components"] = new URLSearchParams(location.search).get("library") !== "choices" ? {} : {
  choices: { template: "<div data-ccb-questions>Pick one</div>", version: 1, updated: false, sizes: ["4x2"], icon: null, title: "choices", working: false, hasPrevious: false },
};
const style = new URLSearchParams(location.search).get("style") === "board" ? "board" : "bubble";
const state: ChatState = {
  botID: "bot", botName: "Garden", working: false, avatar: "", placeholder: "", replyingTo: null, pendingFiles: [], components: library, chatStyle: style,
  // A line of yours before each reply: each is its own turn, so a board never scrolls inside.
  messages: cases.filter(item => !only || only.includes(item.id)).flatMap(item => [message(`u-${item.id}`, { role: "user", text: item.id, sourceEngine: undefined }), item]),
};
window.ccb.setState(state);
for (const folded of document.querySelectorAll<HTMLElement>('[data-id^="unfolded"] .folded-choice')) folded.click();

// No drawing code of this repository makes an approval card; the frame and its data-card are what the CSS matches.
if (!only || only.includes("approval")) {
  const row = document.createElement("div"), bubble = document.createElement("div"), box = document.createElement("div"), line = document.createElement("div");
  row.className = "row notice"; row.dataset.id = "approval"; box.className = "bot-column"; bubble.className = "bubble notice-bubble";
  line.className = "speaker"; line.textContent = "Garden";
  bubble.append(inlineCard({ kind: "approval", icon: "clock", title: "要執行指令嗎？", state: "pending" }));
  box.append(line, bubble); row.append(box);
  document.getElementById("messages")!.append(row);
}
