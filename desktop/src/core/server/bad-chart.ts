// 「這張不好」 on a chat chart (an html_render card's ⋯ menu): two separate fixes for one bad chart (2026-12-14 proposal ③ ④).
// ③ The bot whose reply drew the chart is asked, in its own chat, to redraw it: only it has the data and the context.
// ④ A copy goes to the 「圖表」 sub bot of the Botling project (the developer project) for its case library: the chart's
// HTML as it was, where it is stored, whose chat it came from and the user's words. No such sub bot: a visible note says
// the copy was not filed (developer mode off: no copy and no note, it is a developer tool). The request is the user's own
// line (it quotes the reply), so it adds no prompt rule.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ContractError, type Command, type ResultOf } from "../../contract";
import { readHtmlRender } from "../app-tools/html-render-store";
import { writeIncoming } from "../attachments";
import { oneLine } from "../groups";
import type { Core } from "../server";

/** The sub bot of the Botling project that keeps the chart case library (made by the user, found by its name). */
export const CHART_BOT_NAME = "圖表";
/** The user's words: one line, at most this many characters (CS-L004: text from a user reaches a prompt as one clean line). */
const WORDS_LIMIT = 500;

/**
 * Text that reaches a prompt (L-004): one line, control characters as spaces, and `@` as `＠`, so a chart title (the bot
 * wrote it) or the box's words never call another bot into the chat (`sendWith` reads `@Name` as the user naming it).
 */
export function cleanLine(text: string, limit: number): string {
  return oneLine(text.replace(/[\u0000-\u0009\u000e-\u001f\u007f-\u0084\u0086-\u009f]/g, " "), limit).replaceAll("@", "＠");
}

export type BadChartHost = Readonly<Pick<Core, "bot" | "bots" | "profiles" | "removed" | "developerProject" | "sendWith" | "language" | "options">>;
type BadChartCommand = Extract<Command, { type: "chat.badChart" }>;

/** The words of the request and of the copy, in the app's language (only these two). */
function words(zh: boolean) {
  return zh ? {
    ask: (title: string, place: string, said: string) => `這張圖不好：〈${title}〉${place}\n哪裡不好：${said || "（沒有說明）"}\n請重畫這張圖。`,
    place: (n: number) => `（這則回覆的第 ${n} 張圖）`,
    noChartBot: `沒有找到 Botling 專案的「${CHART_BOT_NAME}」sub bot，這張圖沒有存進案例庫。`,
    copyFailed: (problem: string) => `這張圖的副本沒有送到「${CHART_BOT_NAME}」：${problem}`,
    copied: `已把這張圖的副本送給「${CHART_BOT_NAME}」存進案例庫。`,
  } : {
    ask: (title: string, place: string, said: string) => `This chart is not good: "${title}"${place}\nWhat is wrong: ${said || "(no details given)"}\nPlease redraw this chart.`,
    place: (n: number) => ` (chart ${n} of this reply)`,
    noChartBot: `No "${CHART_BOT_NAME}" sub bot of the Botling project was found, so this chart was not added to the case library.`,
    copyFailed: (problem: string) => `The copy of this chart did not reach "${CHART_BOT_NAME}": ${problem}`,
    copied: `Sent a copy of this chart to "${CHART_BOT_NAME}" for the case library.`,
  };
}

/** The case for the chart bot's library: which chart, where its snapshot is, whose chat, the user's words. */
function caseText(zh: boolean, c: { title: string; renderId: string; botName: string; messageId: string; stored: string; said: string; attached: boolean }): string {
  return zh ? [
    "〔這張不好〕使用者把一張聊天裡的圖標成不好，請收進圖表案例庫。",
    `圖：〈${c.title}〉（html_render ${c.renderId}）`,
    `來源：${c.botName} 的對話，回覆 ${c.messageId}`,
    `使用者說：${c.said || "（沒有說明）"}`,
    c.attached ? `附件是這張圖當時的 HTML；存檔在 ${c.stored}` : `這張圖的 HTML 讀不到了；存檔原本在 ${c.stored}`,
    `${c.botName} 已在自己的對話裡被請求重畫這張圖，修好的版本會出現在那裡。`,
  ].join("\n") : [
    "[Chart case] The user marked a chart in a chat as not good: please add it to the chart case library.",
    `Chart: "${c.title}" (html_render ${c.renderId})`,
    `From: ${c.botName}'s chat, reply ${c.messageId}`,
    `The user said: ${c.said || "(no details given)"}`,
    c.attached ? `The attachment is the chart's HTML as it was; it is stored at ${c.stored}` : `The chart's HTML can no longer be read; it was stored at ${c.stored}`,
    `${c.botName} was asked in its own chat to redraw it; the fixed version will appear there.`,
  ].join("\n");
}

/** The 「圖表」 sub bot of the developer project, if there is one. */
function chartBot(host: BadChartHost, project: { id: string }) {
  const profile = host.profiles.find((candidate) => candidate.parent === project.id && !host.removed.has(candidate.id)
    && candidate.name.trim().toLowerCase() === CHART_BOT_NAME.toLowerCase());
  return profile ? host.bots.get(profile.id) ?? null : null;
}

/**
 * 「這張不好」: asks the chart's bot to redraw it (a line of the user's in that chat, quoting the reply) and files a copy with
 * the 「圖表」 sub bot. Refused in a read-only chat and for a chart that is not in that reply.
 */
export async function reportBadChart(host: BadChartHost, cmd: BadChartCommand): Promise<ResultOf<"chat.badChart">> {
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
  // Looked up after the send (CS-02): developer mode may have been turned off, the sub bot closed meanwhile.
  const project = host.developerProject();
  if (!project) return { sent: !sent.stoppedBy, copied: false };
  const target = chartBot(host, project);
  if (!target) {
    bot.appNotice(say.noChartBot);
    return { sent: !sent.stoppedBy, copied: false };
  }
  // The chart bot's own chart: its chat already has the request.
  if (target.id === bot.id) return { sent: !sent.stoppedBy, copied: false };
  const html = readHtmlRender(bot.store.directory, line.id, ref.id);
  // A folder of its own (mkdtemp: new, 0700, never one that was there), removed whatever happens; relay copies the file.
  let folder: string | null = null;
  try {
    let file: string | null = null;
    if (html) {
      const incoming = join(host.options.dataDir, "incoming");
      mkdirSync(incoming, { recursive: true });
      folder = mkdtempSync(join(incoming, "chart-"));
      file = writeIncoming(folder, `chart-${ref.id.slice(0, 12)}.html`, html);
    }
    target.relay(caseText(zh, {
      title, renderId: ref.id, botName: cleanLine(bot.profile.name, 80), messageId: line.id, said, attached: file !== null,
      stored: join(bot.store.directory, `html-render-${ref.id}.json`),
    }), { files: file ? [file] : [] });
  } catch (error) {
    bot.appNotice(say.copyFailed(error instanceof Error ? error.message : String(error)));
    return { sent: !sent.stoppedBy, copied: false };
  } finally {
    if (folder) rmSync(folder, { recursive: true, force: true });
  }
  bot.appNotice(say.copied, undefined, undefined, { sourceID: target.id });
  return { sent: !sent.stoppedBy, copied: true };
}
