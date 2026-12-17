// 「這張不好」 on a chat chart (an html_render card's ⋯ menu): two separate fixes for one bad chart (2026-12-14 proposal ③ ④).
// ③ The bot whose reply drew the chart is asked, in its own chat, to redraw it: only it has the data and the context.
// ④ A case is filed in the developer project's chart case library (`<its folder>/.bot/artifacts/chart-cases/`, the format its
// README gives: one folder per case with case.md and the chart's HTML as it was), and the developer project's chat says so.
// Developer mode off: no case and no note (it is a developer tool). The request is the user's own line (it quotes the reply),
// so it adds no prompt rule. (Until 2026-12-18 the case went to a 「圖表」 sub bot; sub bots were removed.)
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ContractError, type Command, type ResultOf } from "../../contract";
import { readHtmlRender } from "../app-tools/html-render-store";
import { oneLine } from "../groups";
import type { Core } from "../server";

/** The user's words: one line, at most this many characters (CS-L004: text from a user reaches a prompt as one clean line). */
const WORDS_LIMIT = 500;
/** Cases of one chart on one day: `<date>-chart-<id>`, then `-2`, `-3`… up to this many. */
const CASES_PER_DAY = 50;

/**
 * Text that reaches a prompt (L-004): one line, control characters as spaces, and `@` as `＠`, so a chart title (the bot
 * wrote it) or the box's words never call another bot into the chat (`sendWith` reads `@Name` as the user naming it).
 */
export function cleanLine(text: string, limit: number): string {
  return oneLine(text.replace(/[\u0000-\u0009\u000e-\u001f\u007f-\u0084\u0086-\u009f]/g, " "), limit).replaceAll("@", "＠");
}

export type BadChartHost = Readonly<Pick<Core, "bot" | "developerProject" | "sendWith" | "language">>;
type BadChartCommand = Extract<Command, { type: "chat.badChart" }>;

/** The words of the request and of the notices, in the app's language. */
function words(zh: boolean) {
  return zh ? {
    ask: (title: string, place: string, said: string) => `這張圖不好：〈${title}〉${place}\n哪裡不好：${said || "（沒有說明）"}\n請重畫這張圖。`,
    place: (n: number) => `（這則回覆的第 ${n} 張圖）`,
    notFiled: (problem: string) => `這張圖沒有存進圖表案例庫：${problem}`,
    filed: (file: string) => `已把這張圖存進圖表案例庫：${file}`,
    newCase: (botName: string, file: string) => `〔這張不好〕${botName} 的對話裡有一張圖被標成不好，已存成新的圖表案例：${file}`,
  } : {
    ask: (title: string, place: string, said: string) => `This chart is not good: "${title}"${place}\nWhat is wrong: ${said || "(no details given)"}\nPlease redraw this chart.`,
    place: (n: number) => ` (chart ${n} of this reply)`,
    notFiled: (problem: string) => `This chart was not filed in the chart case library: ${problem}`,
    filed: (file: string) => `Filed this chart in the chart case library: ${file}`,
    newCase: (botName: string, file: string) => `[Chart case] A chart in ${botName}'s chat was marked not good and filed as a new case: ${file}`,
  };
}

/** case.md in the library's own format (chart-cases/README.md: its headings, 「待補」 for what is not known yet). */
function caseText(c: { date: string; title: string; renderId: string; botName: string; botId: string; messageId: string; stored: string; said: string; attached: boolean }): string {
  return [
    `# ${c.date} ${c.title}`,
    "",
    "## 原圖與來源",
    "",
    c.attached ? "[原始 HTML](original.html)" : "原始 HTML：讀不到了，待補。",
    "",
    `${c.botName}，bot ID ${c.botId}。回覆 ${c.messageId} 的 html_render ${c.renderId}，存檔：`,
    "",
    `- ${c.stored}`,
    "",
    "## 使用者原話",
    "",
    c.said ? `> ${c.said}` : "待補（使用者沒有寫說明）",
    "",
    "## 問題分類",
    "",
    "待補",
    "",
    "## 修好的版本",
    "",
    `待補。${c.botName} 已在自己的對話裡被請求重畫這張圖，修好的版本會出現在那裡。`,
    "",
    "## 能否歸納成通用經驗",
    "",
    "待補",
    "",
  ].join("\n");
}

/** Today's local date, YYYY-MM-DD (the library names its cases this way). */
function localDate(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/**
 * A new, empty case folder in `<project>/.bot/artifacts/chart-cases/`. The library folder must be where it is named (a link
 * at .bot, artifacts or chart-cases is refused, L-001); the case folder is made with a plain mkdir, so one that is there
 * already (a folder or a link) is never reused: the next free `-n` is taken instead.
 */
function newCaseFolder(projectFolder: string, date: string, renderId: string): string {
  const root = realpathSync.native(projectFolder);
  // Made one part at a time, each checked before the next is made in it, so nothing is made through a link.
  const parts = [".bot", "artifacts", "chart-cases"];
  const library = join(root, ...parts);
  for (let i = 1; i <= parts.length; i++) {
    const folder = join(root, ...parts.slice(0, i));
    try { mkdirSync(folder); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    if (!lstatSync(folder).isDirectory()) throw new Error(`its folder (${parts.slice(0, i).join("/")}) is a link to somewhere else.`);
  }
  const base = `${date}-chart-${renderId.slice(0, 12)}`;
  for (let n = 1; n <= CASES_PER_DAY; n++) {
    const folder = join(library, n === 1 ? base : `${base}-${n}`);
    try { mkdirSync(folder); return folder; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  throw new Error(`this chart already has ${CASES_PER_DAY} cases today.`);
}

/**
 * 「這張不好」: asks the chart's bot to redraw it (a line of the user's in that chat, quoting the reply) and files a case in
 * the developer project's chart case library. Refused in a read-only chat and for a chart that is not in that reply.
 */
export async function reportBadChart(host: BadChartHost, cmd: BadChartCommand, now: () => Date = () => new Date()): Promise<ResultOf<"chat.badChart">> {
  const bot = host.bot(cmd.botId);
  if (bot.readOnly || bot.problem) throw new ContractError("conflict", "This chat is read-only.");
  const line = bot.lines().find((candidate) => candidate.id === cmd.messageId);
  const renders = line?.role === "bot" ? line.htmlRenders ?? [] : [];
  const index = renders.findIndex((ref) => ref.id === cmd.renderId);
  const ref = renders[index];
  if (!line || !ref) throw new ContractError("not_found", "That chart is not in that reply.");
  const zh = host.language() === "zh-Hant";
  const say = words(zh);
  const said = cleanLine(cmd.text.trim(), WORDS_LIMIT);
  const title = cleanLine(ref.title, 120);
  // With two heads in one chat, the head that drew the chart is the one asked.
  const head = bot.members.length > 1 && bot.members.some((member) => member.engine === line.engine) ? line.engine as "claude" | "codex" | "agy" : undefined;
  const sent = await host.sendWith(bot, say.ask(title, renders.length > 1 ? say.place(index + 1) : "", said), { replyTo: line.id, files: [], ...(head ? { to: head } : {}) });
  // Looked up after the send (CS-02): developer mode may have been turned off meanwhile.
  const project = host.developerProject();
  if (!project) return { sent: !sent.stoppedBy, copied: false };
  const html = readHtmlRender(bot.store.directory, line.id, ref.id);
  const botName = cleanLine(bot.profile.name, 80);
  let file: string;
  try {
    const date = localDate(now());
    const folder = newCaseFolder(project.profile.folder, date, ref.id);
    // "wx": the folder is new, so nothing is there; a file that appeared meanwhile is never written through.
    if (html) writeFileSync(join(folder, "original.html"), Buffer.from(html, "base64"), { flag: "wx" });
    file = join(folder, "case.md");
    writeFileSync(file, caseText({
      date, title, renderId: ref.id, botName, botId: bot.id, messageId: line.id, said, attached: html !== null,
      stored: join(bot.store.directory, `html-render-${ref.id}.json`),
    }), { flag: "wx" });
  } catch (error) {
    bot.appNotice(say.notFiled(error instanceof Error ? error.message : String(error)));
    return { sent: !sent.stoppedBy, copied: false };
  }
  bot.appNotice(say.filed(file), undefined, undefined, { sourceID: project.id });
  if (project.id !== bot.id) project.appNotice(say.newCase(botName, file), undefined, undefined, { sourceID: bot.id });
  return { sent: !sent.stoppedBy, copied: true };
}
