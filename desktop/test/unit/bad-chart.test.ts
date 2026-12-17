// 「這張不好」 on a chat chart (`chat.badChart`, core/server/bad-chart.ts): the chart's bot is asked in its own chat to redraw
// that chart (the user's line, quoting the reply), and a case with the chart's HTML is filed in the developer project's
// chart case library (.bot/artifacts/chart-cases/), which its chat is told about.
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ContractError, type Command, type ResultOf } from "../../src/contract";
import { attachHtmlRender } from "../../src/core/app-tools/html-render";
import { saveProjectRow } from "../../src/core/projects";
import { Core } from "../../src/core/server";
import { Layout } from "../../src/core/store/workspace";
import { COMMAND_SCOPES } from "../../src/protocol";
import { COMMAND_ROUTES } from "../../src/server/intents";
import { tempDir } from "../helpers";

const BOTLING = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";
const SHOP = "6AC64E3A-C7D7-4000-8000-000000000001";
const REPLY = "DD43524E-1FC7-4DD6-9A50-4A129ADD64AA";
const OTHER = "DD43524E-1FC7-4DD6-9A50-4A129ADD64AB";

const cores: Core[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const core of cores.splice(0)) await core.shutdown(); });

/** botling (the developer project) and shop, whose reply drew two charts. */
function fixture({ developer = true, language = "zh-Hant", firstTitle = "Sales by month" }: { developer?: boolean; language?: string; firstTitle?: string } = {}) {
  const dir = tempDir("bad-chart");
  const botlingFolder = tempDir("bad-chart-botling"), shopFolder = tempDir("bad-chart-shop");
  for (const folder of [botlingFolder, shopFolder]) mkdirSync(join(folder, ".bot"), { recursive: true });
  saveProjectRow(dir, { id: BOTLING, name: "botling", folder: botlingFolder, avatar: "triangle" });
  saveProjectRow(dir, { id: SHOP, name: "shop", folder: shopFolder, avatar: "cloud" });
  writeFileSync(Layout.settings(dir), JSON.stringify({ developerMode: developer, developerProjectID: BOTLING, languageChoice: language }));
  const store = join(dir, "projects", SHOP);
  mkdirSync(store, { recursive: true });
  const first = attachHtmlRender(store, REPLY, [], { requestId: "sales", title: firstTitle, html: "<svg viewBox='0 0 10 10'><text>一月</text></svg>" });
  const second = attachHtmlRender(store, REPLY, [first], { requestId: "costs", title: "Costs\nby team", html: "<svg viewBox='0 0 10 10'><text>甲組成本</text></svg>" });
  writeFileSync(join(store, "chat.json"), JSON.stringify([
    { id: "U1", role: "user", text: "畫兩張圖", date: 814897400 },
    { id: REPLY, role: "bot", text: `兩張圖：\n\n<render id="${first.id}"/>\n\n<render id="${second.id}"/>`, date: 814897456, htmlRenders: [first, second] },
    { id: OTHER, role: "bot", text: "No chart here.", date: 814897460 },
  ]));
  const core = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
  cores.push(core);
  core.activated = true;
  const shop = core.bot(SHOP);
  /** Each chat line the app posted, by the chat it went to. */
  const notices: { chat: string; text: string; source?: string }[] = [];
  for (const id of [SHOP, BOTLING]) {
    vi.spyOn(core.bot(id), "appNotice").mockImplementation((text: string, _choices?: unknown, _pick?: unknown, more?: { sourceID?: string }) => {
      notices.push({ chat: id === SHOP ? "shop" : "botling", text, ...(more?.sourceID ? { source: more.sourceID } : {}) });
      return "n";
    });
  }
  const sendWith = vi.spyOn(core, "sendWith").mockResolvedValue({ messageId: "asked", turnId: null });
  const call = <C extends Command>(cmd: C) => core.handle(cmd, new AbortController().signal) as Promise<ResultOf<C["type"]>>;
  const bad = (renderId: string, text = "", messageId = REPLY) => call({ type: "chat.badChart", botId: SHOP, messageId, renderId, text });
  const library = join(botlingFolder, ".bot", "artifacts", "chart-cases");
  /** The case folders filed so far (sorted). */
  const cases = () => (existsSync(library) ? readdirSync(library).sort() : []);
  return { dir, core, shop, first, second, notices, sendWith, call, bad, store, botlingFolder, library, cases };
}

describe("「這張不好」 on a chat chart", () => {
  it("asks the chart's bot to redraw that chart in its own chat and files a case with its HTML in the developer project's library", async () => {
    const h = fixture();
    expect(await h.bad(h.second.id, "  顏色太淡\n看不出差異  ")).toEqual({ sent: true, copied: true });
    // ③ The user's line in shop's chat, quoting the reply: which chart (the second of two), the words on one line.
    expect(h.sendWith).toHaveBeenCalledTimes(1);
    const [bot, text, options] = h.sendWith.mock.calls[0]!;
    expect(bot.id).toBe(SHOP);
    expect(options).toEqual({ replyTo: REPLY, files: [] });
    expect(text).toBe("這張圖不好：〈Costs ⏎ by team〉（這則回覆的第 2 張圖）\n哪裡不好：顏色太淡 ⏎ 看不出差異\n請重畫這張圖。");
    // ④ One case folder, named <date>-chart-<id>, with the chart's HTML as it was and case.md in the library's format.
    const [name, ...more] = h.cases();
    expect(more).toEqual([]);
    expect(name).toMatch(new RegExp(`^\\d{4}-\\d{2}-\\d{2}-chart-${h.second.id.slice(0, 12)}$`));
    const folder = join(h.library, name!);
    expect(readdirSync(folder).sort()).toEqual(["case.md", "original.html"]);
    const html = readFileSync(join(folder, "original.html"), "utf8");
    expect(html).toContain("甲組成本");
    expect(html).not.toContain("一月");
    const md = readFileSync(join(folder, "case.md"), "utf8");
    for (const heading of ["## 原圖與來源", "## 使用者原話", "## 問題分類", "## 修好的版本", "## 能否歸納成通用經驗"]) expect(md).toContain(heading);
    expect(md).toContain("[原始 HTML](original.html)");
    expect(md).toContain(`shop，bot ID ${SHOP}。回覆 ${REPLY} 的 html_render ${h.second.id}`);
    expect(md).toContain(join(h.store, `html-render-${h.second.id}.json`));
    expect(md).toContain("> 顏色太淡 ⏎ 看不出差異");
    // The chart's chat says where the case is; the developer project's chat hears of the new case.
    const file = join(folder, "case.md");
    expect(h.notices).toEqual([
      { chat: "shop", text: `已把這張圖存進圖表案例庫：${file}`, source: BOTLING },
      { chat: "botling", text: `〔這張不好〕shop 的對話裡有一張圖被標成不好，已存成新的圖表案例：${file}`, source: SHOP },
    ]);
  });

  it("words the request and the notices in English for an English app; with no words the case says so", async () => {
    const h = fixture({ language: "en" });
    await h.bad(h.first.id);
    expect(h.sendWith.mock.calls[0]![1]).toBe("This chart is not good: \"Sales by month\" (chart 1 of this reply)\nWhat is wrong: (no details given)\nPlease redraw this chart.");
    expect(h.notices.map((notice) => notice.text)[0]).toMatch(/^Filed this chart in the chart case library: .*case\.md$/);
    expect(readFileSync(join(h.library, h.cases()[0]!, "case.md"), "utf8")).toContain("待補（使用者沒有寫說明）");
  });

  it("refuses a chart that is not in that reply, before anything is sent or filed", async () => {
    const h = fixture();
    await expect(h.bad(h.first.id, "", OTHER)).rejects.toMatchObject({ code: "not_found" });
    await expect(h.bad("0".repeat(64))).rejects.toMatchObject({ code: "not_found" });
    await expect(h.bad(h.first.id, "", "U1")).rejects.toBeInstanceOf(ContractError);
    expect(h.sendWith).not.toHaveBeenCalled();
    expect(h.cases()).toEqual([]);
  });

  it("refuses in a chat that cannot be used (read-only)", async () => {
    const h = fixture();
    vi.spyOn(h.shop, "problem", "get").mockReturnValue("Its chat file cannot be read.");
    await expect(h.bad(h.first.id)).rejects.toMatchObject({ code: "conflict" });
    expect(h.sendWith).not.toHaveBeenCalled();
    expect(h.cases()).toEqual([]);
  });

  it("with developer mode off the redraw still goes, with no case and no note (the case library is a developer tool)", async () => {
    const h = fixture({ developer: false });
    expect(await h.bad(h.first.id, "x")).toEqual({ sent: true, copied: false });
    expect(h.sendWith).toHaveBeenCalledTimes(1);
    expect(h.cases()).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it("developer mode turned off during the send: no case and no note (CS-02)", async () => {
    const h = fixture();
    h.sendWith.mockImplementation(async () => {
      writeFileSync(Layout.settings(h.dir), JSON.stringify({ developerMode: false, developerProjectID: BOTLING, languageChoice: "zh-Hant" }));
      return { messageId: "asked", turnId: null };
    });
    expect(await h.bad(h.first.id)).toEqual({ sent: true, copied: false });
    expect(h.cases()).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it("a chart title (the bot wrote it) and the words call no bot in and carry no control characters (L-004)", async () => {
    const h = fixture({ firstTitle: "Sales @Maintainer\u001b[31m\tred" });
    await h.bad(h.first.id, "ask @botling\u0007 too");
    const text = h.sendWith.mock.calls[0]![1];
    expect(text).toBe("這張圖不好：〈Sales ＠Maintainer [31m red〉（這則回覆的第 1 張圖）\n哪裡不好：ask ＠botling  too\n請重畫這張圖。");
    expect(text).not.toContain("@");
    const md = readFileSync(join(h.library, h.cases()[0]!, "case.md"), "utf8");
    expect(md.split("\n")[0]).toMatch(/^# \d{4}-\d{2}-\d{2} Sales ＠Maintainer \[31m red$/);
    expect(md).not.toContain("@");
    expect(md).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
  });

  it("the same chart reported again files a second case beside the first and never writes over it", async () => {
    const h = fixture();
    await h.bad(h.first.id, "太小");
    const [first] = h.cases();
    const before = readFileSync(join(h.library, first!, "case.md"), "utf8");
    await h.bad(h.first.id, "還是太小");
    expect(h.cases()).toEqual([first, `${first}-2`]);
    expect(readFileSync(join(h.library, first!, "case.md"), "utf8")).toBe(before);
    expect(readFileSync(join(h.library, `${first}-2`, "case.md"), "utf8")).toContain("> 還是太小");
  });

  it("a link where the case folder would go is never written through: the next free name is taken", async () => {
    const h = fixture();
    const outside = tempDir("bad-chart-outside");
    mkdirSync(h.library, { recursive: true });
    // The date the case would be filed under (today, local), and the link in its place.
    const now = new Date();
    const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const taken = `${date}-chart-${h.first.id.slice(0, 12)}`;
    symlinkSync(outside, join(h.library, taken));
    expect(await h.bad(h.first.id, "x")).toEqual({ sent: true, copied: true });
    expect(readdirSync(outside)).toEqual([]);
    expect(h.cases()).toEqual([taken, `${taken}-2`]);
  });

  it("a case library folder that is a link elsewhere is refused with a note; nothing is written there", async () => {
    const h = fixture();
    const outside = tempDir("bad-chart-outside");
    mkdirSync(join(h.botlingFolder, ".bot", "artifacts"), { recursive: true });
    symlinkSync(outside, h.library);
    expect(await h.bad(h.first.id, "x")).toEqual({ sent: true, copied: false });
    expect(readdirSync(outside)).toEqual([]);
    expect(h.notices).toEqual([{ chat: "shop", text: "這張圖沒有存進圖表案例庫：its folder (.bot/artifacts/chart-cases) is a link to somewhere else." }]);

    // A link higher up (.bot/artifacts): refused before anything is made in it.
    const g = fixture();
    const elsewhere = tempDir("bad-chart-elsewhere");
    mkdirSync(join(g.botlingFolder, ".bot"), { recursive: true });
    symlinkSync(elsewhere, join(g.botlingFolder, ".bot", "artifacts"));
    expect(await g.bad(g.first.id, "x")).toEqual({ sent: true, copied: false });
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(g.notices).toEqual([{ chat: "shop", text: "這張圖沒有存進圖表案例庫：its folder (.bot/artifacts) is a link to somewhere else." }]);
  });

  it("a chart whose HTML can no longer be read still files a case, which says so", async () => {
    const h = fixture();
    rmSync(join(h.store, `html-render-${h.first.id}.json`));
    expect(await h.bad(h.first.id, "x")).toEqual({ sent: true, copied: true });
    const folder = join(h.library, h.cases()[0]!);
    expect(readdirSync(folder)).toEqual(["case.md"]);
    expect(readFileSync(join(folder, "case.md"), "utf8")).toContain("原始 HTML：讀不到了，待補。");
  });

  it("a message a plugin stopped is reported as not sent; the case is still filed", async () => {
    const h = fixture();
    h.sendWith.mockResolvedValue({ messageId: "stopped", turnId: null, stoppedBy: "some.plugin" });
    expect(await h.bad(h.first.id)).toEqual({ sent: false, copied: true });
  });

  it("is a reply-scope command that is admitted once (a re-send after a crash is not run again)", () => {
    expect(COMMAND_SCOPES["chat.badChart"]).toBe("reply");
    expect(COMMAND_ROUTES["chat.badChart"]).toMatchObject({ kind: "legacy", replay: "reserveSlot" });
  });
});
