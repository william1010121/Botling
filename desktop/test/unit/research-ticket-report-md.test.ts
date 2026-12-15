// @vitest-environment jsdom
// The Markdown report (report.md with card files) in the ticket tab: drawn by the chat's Markdown into the same scriptless
// frame as report.html, each card a declarative shadow root cleaned by the frame's rules.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { beforeAll, expect, it, vi } from "vitest";
import { desktop, tempDir } from "../helpers";
import { cssBlocks, frameTokens, pickRules, scopeCardCss } from "../../builtin-plugins/botling.tickets/src/report-css";
import { sectionTitles } from "../../builtin-plugins/botling.tickets/src/qa";
import { CSP, FIT_SCRIPT, FIT_SCRIPT_HASH, reportFrame } from "../../builtin-plugins/botling.tickets/src/report-frame";

type Frame = typeof import("../../builtin-plugins/botling.tickets/src/report-md-frame");
let frame: Frame;

// The module imports the chat's CSS as text and the app's tokens by the plugin's alias (build.json): bundled as the plugin is,
// by esbuild in a child node process (esbuild refuses to load under jsdom).
beforeAll(async () => {
  const outfile = join(tempDir("report-md-frame"), "frame.mjs");
  const options = {
    entryPoints: [join(desktop, "builtin-plugins/botling.tickets/src/report-md-frame.ts")], bundle: true, format: "esm",
    platform: "browser", outfile, nodePaths: [join(desktop, "node_modules")], loader: { ".css": "text", ".woff2": "base64" },
    alias: { "tickets-theme": resolve(desktop, "../Web/src/tokens.css") }, logLevel: "error",
  };
  execFileSync(process.execPath, ["-e", `require("esbuild").buildSync(${JSON.stringify(options)})`], { cwd: desktop, stdio: "pipe" });
  frame = await import(/* @vite-ignore */ pathToFileURL(outfile).href);
}, 60_000);

const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");
/** Each card's shadow content (DOMParser keeps a declarative shadow root as its <template>). */
const shadows = (doc: Document) => [...doc.querySelectorAll<HTMLTemplateElement>(".report-card > .report-card-root > template")].map(template => {
  expect(template.getAttribute("shadowrootmode")).toBe("open");
  return template.content;
});
const card = (body: string, head = "") => `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;

it("cleans every card as the report frame cleans report.html and keeps the frame scriptless", () => {
  const hostile = card(`<script>parent.postMessage("leak","*")</script>
    <img id="remote" src="https://example.invalid/a.png" onerror="run()" srcset="https://example.invalid/b.png">
    <img id="inline" src="data:image/png;base64,AA==">
    <a id="out" href="https://example.invalid/" target="_top" ping="https://example.invalid/p">out</a><a id="here" href="#s1">here</a>
    <iframe src="https://example.invalid/"></iframe><object data="x"></object><embed src="x"><form action="https://example.invalid/"><input autofocus></form>
    <svg><image id="svgimg" href="https://example.invalid/i.png"/><a id="svgout" xlink:href="https://example.invalid/"><text>t</text></a>
    <animate attributeName="href" to="javascript:alert(1)"/></svg>
    <template shadowrootmode="open"><script>alert(1)</script></template><noscript><p>n</p></noscript>
    <div id="kept" style="color:red" onclick="run()">kept</div>`,
  `<base href="https://example.invalid/"><meta http-equiv="refresh" content="0; https://example.invalid/">
    <link rel="stylesheet" href="https://example.invalid/s.css"><style>body{color:red}</style>`);
  const text = "## 結果 {#s1}\n\n<render file=\"cards/bad.html\"/>\n\n<script>alert(1)</script> <img src=x onerror=alert(1)>\n";
  const html = frame.reportMdDocument(text, new Map([["bad", hostile]]));
  const node = reportFrame("", [], html);
  // Scripts only (an opaque origin, never same origin); the policy runs the frame's measurer and nothing of the report's.
  expect(node.getAttribute("sandbox")).toBe("allow-scripts");
  expect(node.srcdoc).toBe(html);
  const doc = parse(html);
  const csp = doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content")?.split("; ");
  expect(csp).toEqual(expect.arrayContaining(["default-src 'none'", "frame-src 'none'", "form-action 'none'", "img-src data:"]));
  expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content")).toBe(CSP);
  expect([...doc.querySelectorAll("script")].map(script => script.textContent)).toEqual([FIT_SCRIPT]);
  expect(html).not.toContain("leak");
  // The report's own Markdown shows raw HTML as text.
  expect(doc.querySelector("main script, main img")).toBeNull();
  expect(doc.querySelector("main")?.textContent).toContain("<script>alert(1)</script>");
  const [content] = shadows(doc);
  expect(content).toBeDefined();
  expect(content!.querySelector("script, base, meta, link, iframe, object, embed, form, input, template, noscript, animate")).toBeNull();
  expect(content!.querySelector("[onerror], [onclick], [srcset], [target], [ping], [autofocus]")).toBeNull();
  expect(content!.querySelector("#remote")?.hasAttribute("src")).toBe(false);
  expect(content!.querySelector("#svgimg")?.hasAttribute("href")).toBe(false);
  expect(content!.querySelector("#svgout")?.hasAttribute("xlink:href")).toBe(false);
  expect(content!.querySelector("#out")?.hasAttribute("href")).toBe(false);
  expect(content!.querySelector("#here")?.getAttribute("href")).toBe("#s1");
  expect(content!.querySelector("#inline")?.getAttribute("src")).toBe("data:image/png;base64,AA==");
  expect(content!.querySelector("#kept")?.getAttribute("style")).toBe("color:red");
  // The card's own style moved into its shadow root, scoped to its box.
  expect(content!.querySelector("style")?.textContent).toContain(".card-body{color:red}");
  expect(content!.querySelector(".card-html > .card-body > #kept")).not.toBeNull();
});

it("keeps a card's CSS inside its <style> element", () => {
  const html = frame.reportMdDocument("<render file=\"cards/a.html\"/>\n",
    new Map([["a", card("<p>x</p>", "<style>p{color:red}</style><style>/*</style><script>parent.x=1</script>*/</style>")]]));
  expect(html).not.toMatch(/<\/style><script/i);
  const [content] = shadows(parse(html));
  expect(content!.querySelectorAll("style")).toHaveLength(1);
  expect(content!.querySelector("script")).toBeNull();
});

it("keeps a card's style and markup inside its shadow root when its text would end them", () => {
  // An SVG style reads `&lt;` as `<`: written back as it is, `</style></template></div>` would close the card early.
  const breakout = card(`<svg><style>&lt;/style&gt;&lt;/template&gt;&lt;/div&gt;&lt;/div&gt;&lt;style&gt;h2::after{content:none!important}&lt;/style&gt;`
    + `&lt;a id=evil href="https://example.invalid/"&gt;click&lt;/a&gt;{}</style></svg><p>card</p>`);
  // A plaintext element's text runs to the end of whatever document it is written into.
  const plain = card("<p>前</p><plaintext></template></div></div><style>h2{display:none}</style>");
  const text = "## 一 {#s1}\n\n<render file=\"cards/x.html\"/>\n\n<render file=\"cards/y.html\"/>\n\n## 二 {#s2}\n\n之後\n";
  const doc = parse(frame.reportMdDocument(text, new Map([["x", breakout], ["y", plain]]), [{ id: "s1", text: "Q1 新增", latest: true }]));
  const main = doc.querySelector("main")!;
  expect(main.querySelectorAll("style, a, plaintext")).toHaveLength(0);
  expect(doc.querySelectorAll("#evil")).toHaveLength(0);
  expect(doc.getElementById("s2")?.textContent).toContain("之後");
  const [first, second] = shadows(doc);
  expect(first!.querySelectorAll("style")).toHaveLength(1);
  expect(first!.querySelector("style")!.textContent).toContain("\\3c /style>");
  expect(first!.querySelector("style")!.textContent).not.toContain("<");
  expect(first!.querySelector(".card-body p")?.textContent).toBe("card");
  expect(second!.querySelector(".card-body p")?.textContent).toBe("前");
  expect(second!.querySelector("plaintext")).toBeNull();
});

it("keeps a card's :host rules off the report: its host sits in a box that holds it", () => {
  const html = frame.reportMdDocument("<render file=\"cards/a.html\"/>\n",
    new Map([["a", card("<p>x</p>", "<style>:host{position:fixed;inset:0} :host(.x) p{c:1} :host-context(body) p{c:2}</style>")]]));
  const doc = parse(html);
  const style = shadows(doc)[0]!.querySelector("style")!.textContent!;
  expect(style).not.toContain(":host");
  expect(style).toContain(".card-html{position:fixed;inset:0}");
  expect(style).toContain(".card-html(.x) p{c:1}");
  expect(style).toContain(".card-html(.card-body) p{c:2}");
  const root = doc.querySelector(".report-card-root")!;
  expect(root.parentElement?.className).toBe("report-card");
  expect(root.children).toHaveLength(1);
  expect(root.firstElementChild?.localName).toBe("template");
  expect(frame.reportMdCss()).toContain(".report-card{display:block;margin:10px 0 14px;min-width:0;contain:paint}");
});

it("draws the chat's Markdown with sections, cards where their lines are, and notes for cards it cannot show", () => {
  const text = [
    "前言 **說明：**可以空著", "", "## 先講答案 {#s1}", "", "第一段。", "", "<render file=\"cards/s1-a.html\"/>", "",
    "### 細看 {#s1a}", "", "內層。", "", "## 沒有 id 的標題", "", "之後。", "",
    "```", "## 程式碼 {#code}", "<render file=\"cards/s1-a.html\"/>", "```", "",
    "- ## 清單裡 {#list}", "", "<render file=\"../escape.html\"/>", "", "<render file=\"cards/gone.html\"/>", "",
    "[外部](https://example.invalid/)", "", "![圖](https://example.invalid/i.png)", "",
  ].join("\n");
  const doc = parse(frame.reportMdDocument(text, new Map([["s1-a", card("<p class='inside'>卡片</p>")]])));
  const main = doc.querySelector("main.markdown")!;
  // The chat's CJK bold rule.
  expect(main.querySelector("p strong")?.textContent).toBe("說明：");
  const s1 = doc.getElementById("s1")!;
  expect(s1.localName).toBe("section");
  expect(s1.firstElementChild?.outerHTML).toBe("<h2>先講答案</h2>");
  expect(doc.getElementById("s1a")?.parentElement).toBe(s1);
  expect(s1.querySelector(":scope > .report-card > .report-card-root > template")).not.toBeNull();
  expect(shadows(doc)[0]!.querySelector(".inside")?.textContent).toBe("卡片");
  // A heading of the same level without an id ends the section.
  expect(s1.textContent).not.toContain("之後");
  expect(doc.getElementById("code")).toBeNull();
  expect(doc.getElementById("list")).toBeNull();
  expect(doc.querySelectorAll(".report-card")).toHaveLength(1);
  expect([...doc.querySelectorAll(".report-card-missing")].map(note => note.textContent)).toEqual([
    "../escape.html：無法載入這個視覺內容", "cards/gone.html：無法載入這個視覺內容",
  ]);
  expect(doc.querySelector("a.chip")?.hasAttribute("href")).toBe(false);
  // The page itself is cleaned as a card is: a Markdown image loads nothing from outside.
  expect(main.querySelector("img.media")?.getAttribute("alt")).toBe("圖");
  expect(main.querySelector('[src*="example.invalid"], [href*="example.invalid"]')).toBeNull();
  expect(sectionTitles(frame.renderReportMd(text))).toEqual(new Map([["s1", "先講答案"], ["s1a", "細看"]]));
});

it("typesets math as the chat does, and leaves code, prices and an escaped dollar as written", () => {
  const text = [
    "## 結果 {#s1}", "", "能量 $E=mc^2$，又 \\(a+b\\)。", "", "$$\\int_0^1 x\\,dx$$", "", "\\[\\sum_i i\\]", "",
    "`$x$` 與 $5 and $10，還有 \\$3。", "", "```", "$$y$$", "```", "",
  ].join("\n");
  const doc = parse(frame.reportMdDocument(text, new Map()));
  const main = doc.querySelector("main.markdown")!;
  const tex = (box: Element) => box.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
  expect([...main.querySelectorAll(".math-inline")].map(tex)).toEqual(["E=mc^2", "a+b"]);
  expect([...main.querySelectorAll(".math-display")].map(tex)).toEqual(["\\int_0^1 x\\,dx", "\\sum_i i"]);
  for (const box of main.querySelectorAll(".math-display")) expect(box.querySelector(".katex-display > .katex > .katex-html")).not.toBeNull();
  expect(main.querySelector(".math-inline > .katex > .katex-html")).not.toBeNull();
  // Not typeset: code, a price (Pandoc's rule, as the chat) and `\$`.
  expect(main.querySelector("p code")?.textContent).toBe("$x$");
  expect(main.querySelector("pre code")?.textContent).toBe("$$y$$\n");
  expect(main.textContent).toContain("與 $5 and $10，還有 $3。");
  expect(main.textContent).not.toContain("$E=mc^2$");
});

it("styles math only in a report that has some: KaTeX's rules and fonts inline, the policy and the one script unchanged", () => {
  const plain = frame.reportMdDocument("## 結果 {#s1}\n\n沒有公式，$5 而已。\n", new Map());
  expect(parse(plain).querySelector("style[data-report-math]")).toBeNull();
  expect(plain).not.toContain("@font-face");
  const html = frame.reportMdDocument("## 結果 {#s1}\n\n$\\mathbb{R}$ 與 $$\\int_0^1 x\\,dx$$\n", new Map());
  const doc = parse(html);
  const style = doc.querySelectorAll("style[data-report-math]");
  expect(style).toHaveLength(1);
  const css = style[0]!.textContent!;
  expect(css).toContain(".katex{");
  // Every font the formulas use is in the document (the frame loads nothing from outside), and only those.
  const faces = [...css.matchAll(/@font-face\{[^}]*font-family:(\w+)[^}]*src:url\((data:font\/woff2;base64,[A-Za-z0-9+/=]{100,})\)/g)].map(m => m[1]);
  expect(faces).toEqual(expect.arrayContaining(["KaTeX_Main", "KaTeX_Math", "KaTeX_AMS", "KaTeX_Size2"]));
  expect(faces).not.toContain("KaTeX_Fraktur");
  expect(css).not.toMatch(/url\((?!data:font\/woff2;base64,)/);
  // The frame's own policy allows those fonts (font-src data:) and still no script but the measurer.
  const policy = doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content");
  expect(policy).toBe(CSP);
  expect(policy?.split("; ")).toEqual(expect.arrayContaining(["default-src 'none'", `script-src '${FIT_SCRIPT_HASH}'`, "font-src data:"]));
  expect([...doc.querySelectorAll("script")].map(script => script.textContent)).toEqual([FIT_SCRIPT]);
  // The chat's own math rules come with the Markdown ones.
  expect(frame.reportMdCss()).toContain(".math-display{");
  expect(frame.reportMdCss()).toContain(".katex-error{");
});

it("lets no formula add a link, an id, a class, a style or a picture to the report", () => {
  const text = "## 結果 {#s1}\n\n$\\href{#s1}{a}$ $\\url{#s1}$ $\\htmlId{s2}{b}$ $\\htmlClass{report-card}{c}$ "
    + "$\\htmlStyle{position:fixed;inset:0}{d}$ $\\htmlData{ticket-hit=1}{e}$ $\\includegraphics{data:image/png;base64,AA==}$\n";
  const doc = parse(frame.reportMdDocument(text, new Map()));
  const main = doc.querySelector("main.markdown")!;
  expect(main.querySelectorAll(".math-inline")).toHaveLength(7);
  expect(main.querySelector("a, img, [data-ticket-hit], .katex .report-card")).toBeNull();
  expect(doc.getElementById("s2")).toBeNull();
  expect(main.querySelector('[style*="fixed"]')).toBeNull();
});

it("shows a formula KaTeX cannot typeset as its source, and draws the rest of the report", () => {
  const text = "## 結果 {#s1}\n\n前 $\\nosuch{x}$ 與 $\\bad\"><img src=x>$ 後\n\n$$\\left( x$$\n\n## 下一節 {#s2}\n\n仍在。\n";
  const doc = parse(frame.reportMdDocument(text, new Map()));
  const main = doc.querySelector("main.markdown")!;
  expect([...main.querySelectorAll(".katex-error")].map(error => error.textContent)).toEqual(["\\nosuch{x}", "\\bad\"><img src=x>", "\\left( x"]);
  // KaTeX's reason is the title; neither it nor the source can end its attribute or add an element.
  expect([...main.querySelectorAll(".katex-error")].map(error => error.getAttribute("title")!.split(" at ")[0])).toEqual([
    "Undefined control sequence: \\nosuch", "Undefined control sequence: \\bad", "Expected '\\right', got 'EOF'",
  ]);
  // Only the attributes written: a quote in KaTeX's reason (which quotes the source) cannot end the title and add more.
  for (const error of main.querySelectorAll(".katex-error")) expect(error.getAttributeNames()).toEqual(["class", "title"]);
  expect(main.querySelectorAll(".katex-error")[1]!.getAttribute("title")).toContain("\"><img src=x>");
  expect(main.querySelector("img")).toBeNull();
  expect(doc.getElementById("s2")?.textContent).toContain("仍在。");
});

it("titles a section whose heading has a formula by the formula's TeX", () => {
  const text = "## 界 $f(x)$ 的上限 {#s3}\n\n文字\n";
  expect(sectionTitles(frame.renderReportMd(text))).toEqual(new Map([["s3", "界 f(x) 的上限"]]));
});

it("folds a details block, and one with an id is a section titled by its summary", () => {
  const text = "## 結果 {#s1}\n\n文字\n\n<details id=\"more\">\n<summary>更多</summary>\n\n### 內層 {#deep}\n\n內容\n</details>\n\n<details>\n\n不是段落\n</details>\n";
  const marks = [{ id: "more", text: "Q2 更新", latest: true }];
  const html = frame.reportMdDocument(text, new Map(), marks);
  const doc = parse(html);
  const more = doc.getElementById("more")!;
  expect(more.localName).toBe("details");
  expect(more.parentElement?.id).toBe("s1");
  expect(more.firstElementChild?.outerHTML).toBe("<summary>更多</summary>");
  expect(doc.getElementById("deep")?.parentElement).toBe(more);
  expect(doc.querySelectorAll("details")).toHaveLength(2);
  expect(sectionTitles(frame.renderReportMd(text)).get("more")).toBe("更多");
  expect(doc.querySelector("style[data-ticket-marks]")?.textContent).toContain('[id="more"]');
});

it("styles the frame with the chat's Markdown rules and the app's tokens in both looks", () => {
  const css = frame.reportMdCss();
  const chat = readFileSync(join(desktop, "../Web/src/chat/01-page-and-messages.css"), "utf8");
  expect(chat).toContain(".markdown p { margin: 0 0 10px; }");
  expect(css).toContain(".markdown p{ margin: 0 0 10px; }");
  expect(css).toContain(".chip{");
  expect(css).not.toContain("#scroller");
  expect(css).toMatch(/@media \(prefers-color-scheme: light\)\{:root\{[^}]*--bubble: #FFFFFF/);
  expect(css).toContain("font:15px/1.65 -apple-system");
});

it("lets the report body use the panel's whole width, its text lined up with the panel head", async () => {
  const { parseCssRules, declarations } = await import("../helpers/css-rules");
  const rules = parseCssRules(frame.reportMdCss());
  // A centred 780px column left wide empty bands beside the report in a wide panel.
  expect(declarations(rules, "main.report-md").has("max-width")).toBe(false);
  const padding = declarations(rules, "body").get("padding")!.split(/\s+/);
  // No inset of its own on the sides: the panel's inset (the 「報告」 head's) is the report's.
  expect(padding[1]).toBe("0");
});

it("scopes a card's document selectors to its box and leaves other rules as written", () => {
  const scoped = scopeCardCss(`@import url("https://example.invalid/a.css");:root{--x:1}html,body>p,.html,#body,[data-k="body"]{c:1}
    @media (prefers-color-scheme: dark){:root{--x:2}body.dark{c:2}}@keyframes body{from{c:0}to{c:1}}:is(html) p{c:3}htmlx{c:4}
    a[title="}"]{c:5}/* body{c:6} */`);
  expect(scoped).not.toContain("@import");
  expect(scoped).toContain(".card-html{--x:1}");
  expect(scoped).toContain(".card-html,.card-body>p,.html,#body,[data-k=\"body\"]{c:1}");
  expect(scoped).toContain("@media (prefers-color-scheme: dark){.card-html{--x:2}\n.card-body.dark{c:2}}");
  expect(scoped).toContain("@keyframes body{from{c:0}to{c:1}}");
  expect(scoped).toContain(":is(.card-html) p{c:3}");
  expect(scoped).toContain("htmlx{c:4}");
  expect(scoped).toContain("a[title=\"}\"]{c:5}");
  expect(scoped).not.toContain("c:6");
  expect(scopeCardCss(":host{a:1}.x :host{b:2}@media (x){:host{c:3}}")).toBe(".card-html{a:1}\n.x .card-html{b:2}\n@media (x){.card-html{c:3}}");
  expect(scopeCardCss("a::after{content:\"</style>\"}@media (x){b::after{content:\"<\"}}"))
    .toBe("a::after{content:\"\\3c /style>\"}\n@media (x){b::after{content:\"\\3c \"}}");
  expect(cssBlocks("a{b:c}x;d{e:f}")).toEqual([{ prelude: "a", body: "b:c" }, { prelude: "x", body: null }, { prelude: "d", body: "e:f" }]);
  expect(pickRules(["body{a:1}.markdown p{b:2}.markdown-x{c:3}@media (x){.chip:hover{d:4}#y{e:5}}.chip, #z{f:6}"], [".markdown", ".chip"]))
    .toBe(".markdown p{b:2}@media (x){.chip:hover{d:4}}");
  expect(frameTokens(":root{--a:1}:root[data-theme=\"light\"]{--a:2}")).toBe(":root{--a:1}@media (prefers-color-scheme: light){:root{--a:2}}");
});

it("reads a Markdown report and asks again only for cards whose hash changed", async () => {
  const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
  let reply: unknown = { format: "md", md: b64("## 一 {#s1}\n\n<render file=\"cards/a.html\"/>\n<render file=\"cards/b.html\"/>\n"),
    cards: [{ name: "a", hash: "1" }, { name: "b", hash: null }] };
  const bodies: Record<string, string> = { a: card("<p>甲</p>") };
  const call = vi.fn(async (method: string, input: object) => method === "report" ? reply : b64(bodies[(input as { name: string }).name]!));
  const cache = new Map();
  const first = await frame.loadReport(call, "T-01", cache);
  expect(call.mock.calls.map(([method, input]) => [method, input])).toEqual([["report", { id: "T-01" }], ["reportCard", { id: "T-01", name: "a" }]]);
  const doc = parse(first!.srcdoc([])!);
  expect(shadows(doc)[0]!.textContent).toContain("甲");
  expect(doc.querySelector(".report-card-missing")?.textContent).toContain("cards/b.html");
  expect(sectionTitles(first!.source).get("s1")).toBe("一");
  call.mockClear();
  const again = await frame.loadReport(call, "T-01", cache);
  expect(call).toHaveBeenCalledTimes(1);
  expect(again!.key).toBe(first!.key);
  bodies.a = card("<p>乙</p>");
  reply = { ...(reply as object), cards: [{ name: "a", hash: "2" }, { name: "b", hash: null }] };
  call.mockClear();
  const changed = await frame.loadReport(call, "T-01", cache);
  expect(call).toHaveBeenCalledTimes(2);
  expect(changed!.key).not.toBe(first!.key);
  expect(shadows(parse(changed!.srcdoc([])!))[0]!.textContent).toContain("乙");
  // report.html is still a string, drawn as before.
  reply = "<h1>舊報告</h1>";
  const old = await frame.loadReport(call, "T-01", cache);
  expect(old).toMatchObject({ source: "<h1>舊報告</h1>" });
  expect(old!.srcdoc([])).toBeUndefined();
  reply = null;
  await expect(frame.loadReport(call, "T-01", cache)).resolves.toBeNull();
});

it("typesets a polled report again only when its text changed, each ticket's on its own", async () => {
  const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
  const texts: Record<string, string> = { "T-01": "## 一 {#s1}\n\n$E=mc^2$\n", "T-02": "## 二 {#s1}\n\n$a^2$\n" };
  const call = async (_method: string, input: object) => ({ format: "md", md: b64(texts[(input as { id: string }).id]!), cards: [] });
  const cache = new Map<string, { hash: string; html: string }>();
  const first = await frame.loadReport(call, "T-01", cache);
  expect(first!.source).toBe(frame.renderReportMd(texts["T-01"]!));
  // What the tab keeps for T-01's text is what the next poll of the same text gives, untouched.
  const kept = [...cache.values()].find(entry => entry.html === first!.source)!;
  kept.html = "<p>kept</p>";
  expect((await frame.loadReport(call, "T-01", cache))!.source).toBe("<p>kept</p>");
  expect((await frame.loadReport(call, "T-02", cache))!.source).toBe(frame.renderReportMd(texts["T-02"]!));
  expect((await frame.loadReport(call, "T-01", cache))!.source).toBe("<p>kept</p>");
  // A changed text is drawn again.
  texts["T-01"] = "## 一 {#s1}\n\n$F=ma$\n";
  const changed = await frame.loadReport(call, "T-01", cache);
  expect(changed!.source).toBe(frame.renderReportMd(texts["T-01"]!));
  expect(changed!.source).toContain("F=ma");
});

it("jumps to a Markdown section as to a report.html one", () => {
  const html = frame.reportMdDocument("## 一 {#s1}\n\n文字\n", new Map());
  const doc = parse(html);
  // The section the measurer looks up by id, the measurer itself, and the outline it sets.
  expect(doc.querySelector("section#s1.report-section")).not.toBeNull();
  expect([...doc.querySelectorAll("script")].map(script => script.textContent)).toEqual([FIT_SCRIPT]);
  expect(FIT_SCRIPT).toContain("getElementById(d.id)");
  expect(doc.querySelector("style[data-ticket-marks]")?.textContent).toContain(":target,[data-ticket-hit]{outline");
});
