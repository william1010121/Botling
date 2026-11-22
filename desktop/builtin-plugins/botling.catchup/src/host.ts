// Catch-up's program part: hears when you read a chat (`chatRead`) and when you post a line
// (`messagePosted`), reads the chat (`chat.messages`), has the summaries written by the claude or codex
// CLI as Botling starts it (`engines.cli`, the isolated one-shot call catchup.ts builds), and puts them
// in the chat as message decorations (`chat.decorate`) for its web part to draw.
import type { BotlingApi, ChatData } from "../../../../Web/host/src/api";
import {
  CatchUpCache, CatchUps, catchUpSettings, claudeSummarizer, codexSummarizer, engineSummarizer, SUMMARY_ENGINE_NAMES, SummaryFailure,
  type CatchUpChat, type ChatRecord, type Summarizer,
} from "./catchup";
import { migrate, settingsReader, summariesFile } from "./migrate";
import { appLanguage } from "./util";

/** How much of a chat a summary may look at: the newest lines, as many as the chat page holds. */
const LINES = 2_000;

/** A chat as the summaries read it, up to and with the line `through` when it is given. */
export function catchUpChat(data: ChatData, through?: string | null): CatchUpChat {
  const records = data.messages as unknown as ChatRecord[];
  const end = through ? records.findIndex((record) => record.id === through) : -1;
  return { id: data.botId, name: data.name, records: end >= 0 ? records.slice(0, end + 1) : records, unread: data.unread };
}

export async function activate(api: BotlingApi) {
  const setting = settingsReader(api, await migrate(api));
  const settings = () => catchUpSettings(setting);
  /** A summarizer that asks Botling for the engine's CLI each time (it can change while Botling runs). */
  const viaCli = (engine: "claude" | "codex", make: typeof codexSummarizer): Summarizer => async (prompt, model, language, which) => {
    const cli = await api.engines.cli(engine);
    if (!cli) throw new SummaryFailure(`${SUMMARY_ENGINE_NAMES[engine]} is not available for summaries.`);
    return make({ file: cli.file, prefixArgs: cli.args, env: cli.env })(prompt, model, language, which);
  };
  const read = (botId: string) => api.chat.messages(botId, { limit: LINES });

  // Each change of a chat's summaries is drawn once, from the chat as it is then.
  const pending = new Set<string>();
  const redraw = (botId: string) => {
    if (pending.has(botId)) return;
    pending.add(botId);
    queueMicrotask(async () => {
      pending.delete(botId);
      try { await api.chat.decorate(botId, catchUps.decorations(catchUpChat(await read(botId)))); } catch { /* the bot went away */ }
    });
  };

  // Whether the chat page is in the notes board style: only the page knows it (it says so with `style`, web.ts). Boards are summarized only then.
  let boardStyle = false;

  const catchUps = new CatchUps({
    cache: new CatchUpCache(summariesFile(api)),
    summarizer: engineSummarizer({ codex: viaCli("codex", codexSummarizer), claude: viaCli("claude", claudeSummarizer) }),
    settings,
    language: () => appLanguage(api.settings.app("language")),
    changed: redraw,
    boardStyle: () => boardStyle,
  });

  // You came back to a chat: more than the threshold of unread replies fold into a summary (`arrive(at:)`).
  api.subscriptions.push(api.events.on("chatRead", ({ botId, unread, through }) => {
    const now = settings();
    // The notes board style: the summaries made for this chat's boards come back from the cache (no model call).
    if (boardStyle) void read(botId).then((data) => catchUps.restoreBoards(catchUpChat(data, through)), () => {});
    // A chat with no more unread lines than the threshold has no more replies than it either.
    if (!now.catchUpEnabled || unread <= now.catchUpThreshold) return;
    void read(botId).then((data) => catchUps.arrive({ ...catchUpChat(data, through), unread }), () => {});
  }));
  // Your line closes an interval: it may be summarized by itself (`summarizeClosedInterval`); in the notes board style, the board it closes is,
  // when it is long.
  api.subscriptions.push(api.events.on("messagePosted", ({ botId, role, id }) => {
    if (role !== "user" || !(settings().intervalSummaryEnabled || boardStyle)) return;
    void read(botId).then((data) => {
      const chat = catchUpChat(data, id);
      catchUps.closedInterval(chat, id);
      catchUps.boardClosed(chat, id);
    }, () => {});
  }));

  // The page says which style the chat is in (when it opens and when the choice changes); summaries of boards need the board style.
  api.ui.expose("style", async (params) => {
    const { botId, board } = (params && typeof params === "object" ? params : {}) as { botId?: unknown; board?: unknown };
    boardStyle = board === true;
    if (boardStyle && typeof botId === "string") {
      try { catchUps.restoreBoards(catchUpChat(await read(botId))); } catch { /* the bot went away */ }
    }
    return { board: boardStyle };
  });

  // The card's Retry, and the footer's "Summarize N replies".
  api.ui.expose("retry", async (params) => {
    const { botId, key } = (params ?? {}) as { botId?: unknown; key?: unknown };
    if (typeof botId !== "string") return { started: false };
    return { started: catchUps.retry(catchUpChat(await read(botId)), typeof key === "string" && key ? key : undefined) };
  });
  api.ui.expose("interval", async (params) => {
    const { botId, userMessageId } = (params ?? {}) as { botId?: unknown; userMessageId?: unknown };
    if (typeof botId !== "string" || typeof userMessageId !== "string") return { started: false };
    return { started: catchUps.interval(catchUpChat(await read(botId)), userMessageId) };
  });
}
