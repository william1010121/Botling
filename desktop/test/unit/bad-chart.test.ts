// 「這張不好」 on a chat chart (`chat.badChart`, core/server/bad-chart.ts): the chart's bot is asked in its own chat to redraw
// that chart (the user's line, quoting the reply), and a copy with the chart's HTML goes to the Botling project's 「圖表」 sub bot.
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ContractError, type Command, type ResultOf } from "../../src/contract";
import { attachHtmlRender } from "../../src/core/app-tools/html-render";
import { saveProjectRow } from "../../src/core/projects";
import { Core } from "../../src/core/server";
import { CHART_BOT_NAME } from "../../src/core/server/bad-chart";
import { Layout } from "../../src/core/store/workspace";
import { COMMAND_SCOPES } from "../../src/protocol";
import { COMMAND_ROUTES } from "../../src/server/intents";
import { tempDir } from "../helpers";

const BOTLING = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";
const CHARTS = "5BCFDC3A-0ABD-4167-96AE-9923D1EF8293";
const SHOP = "6AC64E3A-C7D7-4000-8000-000000000001";
const REPLY = "DD43524E-1FC7-4DD6-9A50-4A129ADD64AA";
const OTHER = "DD43524E-1FC7-4DD6-9A50-4A129ADD64AB";

const cores: Core[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const core of cores.splice(0)) await core.shutdown(); });

/** botling (the developer project) with its 「圖表」 sub bot, and shop, whose reply drew two charts. */
function fixture({ chartBot = CHART_BOT_NAME, developer = true, language = "zh-Hant", firstTitle = "Sales by month", chartParent = BOTLING }: { chartBot?: string | null; developer?: boolean; language?: string; firstTitle?: string; chartParent?: string } = {}) {
  const dir = tempDir("bad-chart");
  const botlingFolder = tempDir("bad-chart-botling"), shopFolder = tempDir("bad-chart-shop");
  for (const folder of [botlingFolder, shopFolder]) mkdirSync(join(folder, ".bot"), { recursive: true });
  saveProjectRow(dir, { id: BOTLING, name: "botling", folder: botlingFolder, avatar: "triangle" });
  saveProjectRow(dir, { id: SHOP, name: "shop", folder: shopFolder, avatar: "cloud" });
  if (chartBot) saveProjectRow(dir, { id: CHARTS, name: chartBot, folder: botlingFolder, avatar: "square", job: "Charts", parent: chartParent, createdAt: 1_700_000_000_000, handoff: "c1" });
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
  const notices: { text: string; source?: string }[] = [];
  vi.spyOn(shop, "appNotice").mockImplementation((text: string, _choices?: unknown, _pick?: unknown, more?: { sourceID?: string }) => {
    notices.push({ text, ...(more?.sourceID ? { source: more.sourceID } : {}) });
    return "n";
  });
  const sendWith = vi.spyOn(core, "sendWith").mockResolvedValue({ messageId: "asked", turnId: null });
  /** Each relay to the chart bot: its words and its files' contents as they were when it was handed over. */
  const relays: { text: string; files: { path: string; html: string }[] }[] = [];
  const charts = core.bots.get(CHARTS);
  if (charts) vi.spyOn(charts, "relay").mockImplementation((text, options) => {
    relays.push({ text, files: (options?.files ?? []).map((path) => ({ path, html: readFileSync(path, "utf8") })) });
    return { messageId: "copy", turnId: null };
  });
  const call = <C extends Command>(cmd: C) => core.handle(cmd, new AbortController().signal) as Promise<ResultOf<C["type"]>>;
  const bad = (renderId: string, text = "", messageId = REPLY) => call({ type: "chat.badChart", botId: SHOP, messageId, renderId, text });
  return { dir, core, shop, first, second, notices, sendWith, relays, call, bad, store };
}

describe("「這張不好」 on a chat chart", () => {
  it("asks the chart's bot to redraw that chart in its own chat and files a copy with its HTML at the 「圖表」 sub bot", async () => {
    const h = fixture();
    expect(await h.bad(h.second.id, "  顏色太淡\n看不出差異  ")).toEqual({ sent: true, copied: true });
    // ③ The user's line in shop's chat, quoting the reply: which chart (the second of two), the words on one line.
    expect(h.sendWith).toHaveBeenCalledTimes(1);
    const [bot, text, options] = h.sendWith.mock.calls[0]!;
    expect(bot.id).toBe(SHOP);
    expect(options).toEqual({ replyTo: REPLY, files: [] });
    expect(text).toBe("這張圖不好：〈Costs ⏎ by team〉（這則回覆的第 2 張圖）\n哪裡不好：顏色太淡 ⏎ 看不出差異\n請重畫這張圖。");
    // ④ The case: the chart's id, whose chat, the reply, the words, where it is stored; its HTML as the attachment.
    expect(h.relays).toHaveLength(1);
    const [copy] = h.relays;
    expect(copy!.text).toContain(`html_render ${h.second.id}`);
    expect(copy!.text).toContain(`來源：shop 的對話，回覆 ${REPLY}`);
    expect(copy!.text).toContain("使用者說：顏色太淡 ⏎ 看不出差異");
    expect(copy!.text).toContain(join(h.store, `html-render-${h.second.id}.json`));
    expect(copy!.files).toHaveLength(1);
    expect(copy!.files[0]!.path).toMatch(/chart-[0-9a-f]{12}\.html$/);
    expect(copy!.files[0]!.html).toContain("甲組成本");
    expect(copy!.files[0]!.html).not.toContain("一月");
    // The handed-over file is the chart bot's copy now; the incoming one is gone.
    expect(existsSync(copy!.files[0]!.path)).toBe(false);
    expect(h.notices).toEqual([{ text: `已把這張圖的副本送給「${CHART_BOT_NAME}」存進案例庫。`, source: CHARTS }]);
  });

  it("words the request in English for an English app, and says when no words were given; one chart needs no place", async () => {
    const h = fixture({ language: "en" });
    await h.bad(h.first.id);
    expect(h.sendWith.mock.calls[0]![1]).toBe("This chart is not good: \"Sales by month\" (chart 1 of this reply)\nWhat is wrong: (no details given)\nPlease redraw this chart.");
    expect(h.relays[0]!.text).toContain("The user said: (no details given)");
  });

  it("refuses a chart that is not in that reply, before anything is sent", async () => {
    const h = fixture();
    await expect(h.bad(h.first.id, "", OTHER)).rejects.toMatchObject({ code: "not_found" });
    await expect(h.bad("0".repeat(64))).rejects.toMatchObject({ code: "not_found" });
    await expect(h.bad(h.first.id, "", "U1")).rejects.toBeInstanceOf(ContractError);
    expect(h.sendWith).not.toHaveBeenCalled();
    expect(h.relays).toEqual([]);
  });

  it("refuses in a chat that cannot be used (read-only)", async () => {
    const h = fixture();
    vi.spyOn(h.shop, "problem", "get").mockReturnValue("Its chat file cannot be read.");
    await expect(h.bad(h.first.id)).rejects.toMatchObject({ code: "conflict" });
    expect(h.sendWith).not.toHaveBeenCalled();
    expect(h.relays).toEqual([]);
  });

  it("without a 「圖表」 sub bot (none, another name, one under another project) the redraw still goes and a note says the copy was not filed", async () => {
    for (const setup of [{ chartBot: null }, { chartBot: "charts" }, { chartParent: SHOP }]) {
      const h = fixture(setup);
      expect(await h.bad(h.first.id, "x")).toEqual({ sent: true, copied: false });
      expect(h.sendWith).toHaveBeenCalledTimes(1);
      expect(h.relays).toEqual([]);
      expect(h.notices).toEqual([{ text: `沒有找到 Botling 專案的「${CHART_BOT_NAME}」sub bot，這張圖沒有存進案例庫。` }]);
    }
  });

  it("with developer mode off the redraw still goes, with no copy and no note (the case library is a developer tool)", async () => {
    const h = fixture({ developer: false });
    expect(await h.bad(h.first.id, "x")).toEqual({ sent: true, copied: false });
    expect(h.sendWith).toHaveBeenCalledTimes(1);
    expect(h.relays).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it("developer mode turned off during the send: no copy and no note (CS-02)", async () => {
    const h = fixture();
    h.sendWith.mockImplementation(async () => {
      writeFileSync(Layout.settings(h.dir), JSON.stringify({ developerMode: false, developerProjectID: BOTLING, languageChoice: "zh-Hant" }));
      return { messageId: "asked", turnId: null };
    });
    expect(await h.bad(h.first.id)).toEqual({ sent: true, copied: false });
    expect(h.relays).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it("a chart title (the bot wrote it) and the words call no bot in and carry no control characters (L-004)", async () => {
    const h = fixture({ firstTitle: "Sales @Maintainer\u001b[31m\tred" });
    await h.bad(h.first.id, "ask @botling\u0007 too");
    const text = h.sendWith.mock.calls[0]![1];
    expect(text).toBe("這張圖不好：〈Sales ＠Maintainer [31m red〉（這則回覆的第 1 張圖）\n哪裡不好：ask ＠botling  too\n請重畫這張圖。");
    expect(text).not.toContain("@");
    expect(h.relays[0]!.text).not.toContain("@");
    expect(h.relays[0]!.text).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
  });

  it("keeps the chart's HTML in a new folder of its own under incoming and leaves nothing there afterwards", async () => {
    const h = fixture();
    await h.bad(h.first.id);
    const path = h.relays[0]!.files[0]!.path;
    expect(dirname(dirname(path))).toBe(join(h.dir, "incoming"));
    expect(basename(dirname(path))).toMatch(/^chart-[A-Za-z0-9]{6}$/);
    expect(readdirSync(join(h.dir, "incoming"))).toEqual([]);
  });

  it("looks the 「圖表」 sub bot up again after the send: one closed meanwhile gets no copy (CS-02)", async () => {
    const h = fixture();
    h.sendWith.mockImplementation(async () => { h.core.removed.add(CHARTS); return { messageId: "asked", turnId: null }; });
    expect(await h.bad(h.first.id)).toEqual({ sent: true, copied: false });
    expect(h.relays).toEqual([]);
    expect(h.notices.map((notice) => notice.text)).toEqual([`沒有找到 Botling 專案的「${CHART_BOT_NAME}」sub bot，這張圖沒有存進案例庫。`]);
  });

  it("a copy the 「圖表」 sub bot refuses is said in the chart's chat, and the temporary file is removed", async () => {
    const h = fixture();
    let handed = "";
    vi.spyOn(h.core.bots.get(CHARTS)!, "relay").mockImplementation((_text, options) => { handed = options!.files![0]!; throw new Error("It is busy."); });
    expect(await h.bad(h.first.id)).toEqual({ sent: true, copied: false });
    expect(h.notices.map((notice) => notice.text)).toEqual([`這張圖的副本沒有送到「${CHART_BOT_NAME}」：It is busy.`]);
    expect(handed).not.toBe("");
    expect(existsSync(handed)).toBe(false);
    expect(readdirSync(join(h.dir, "incoming"))).toEqual([]);
  });

  it("a message a plugin stopped is reported as not sent; the copy still goes", async () => {
    const h = fixture();
    h.sendWith.mockResolvedValue({ messageId: "stopped", turnId: null, stoppedBy: "some.plugin" });
    expect(await h.bad(h.first.id)).toEqual({ sent: false, copied: true });
  });

  it("is a reply-scope command that is admitted once (a re-send after a crash is not run again)", () => {
    expect(COMMAND_SCOPES["chat.badChart"]).toBe("reply");
    expect(COMMAND_ROUTES["chat.badChart"]).toMatchObject({ kind: "legacy", replay: "reserveSlot" });
  });
});
