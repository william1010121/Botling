// Narrow views: what of botlingd's views goes to a device, and how a bot list is fitted into one frame.
import type { BotView, MessageView } from "../contract";
import type { DaemonChat, DaemonLook } from "./daemon-types";
import { graphicOf } from "./graphic";
import { fitsOneFrame, type RemoteBot, type RemoteBotList, type RemoteChat, type RemoteWorker } from "./wire";

/** A row's last sentence is at most this long. */
const LAST_CHARS = 80;

/** Running, or waiting for its job (`app_wait`): not a finished one. */
const atWork = (worker: RemoteWorker) => worker.status === "running" || worker.held !== undefined;

/**
 * A bot list that does not fit one `d` would be refused whole (`too_large`) and the page would show no bot at all, so
 * it is cut by its real size and marked `cut` (what goes first: `RemoteBotList`). Bots go last: the list is the point.
 */
export function fitBotList(list: RemoteBotList): RemoteBotList {
  if (fitsOneFrame(list)) return list;
  // Finished workers are folded away on the phone: they go first, the Idle group's before the others', and alone do not
  // mark the list cut. Then the last sentences (a row's second line), which do not mark it either.
  for (const [keep, idleOnly] of [[3, true], [10, false], [3, false], [0, false]] as const) {
    for (const bot of list.bots) {
      if (idleOnly && !bot.idle) continue;
      const finished = bot.workers.filter((worker) => !atWork(worker));
      const kept = new Set(keep ? finished.slice(-keep) : []);
      bot.workers = bot.workers.filter((worker) => atWork(worker) || kept.has(worker));
    }
    if (fitsOneFrame(list)) return list;
  }
  for (const bot of list.bots) delete bot.last;
  if (fitsOneFrame(list)) return list;
  list.cut = true;
  // Option details, then questions and options (kept on the first half, quarter, … of the items that have them).
  for (const item of list.waiting) {
    for (const choice of item.choices ?? []) choice.detail = null;
    for (const question of item.questions ?? []) for (const option of question.options) option.detail = null;
  }
  if (fitsOneFrame(list)) return list;
  const asked = list.waiting.filter((item) => item.question !== undefined || item.choices || item.questions);
  for (let keep = Math.floor(asked.length / 2); asked.length; keep = Math.floor(keep / 2)) {
    for (const item of asked.slice(keep)) { delete item.question; delete item.choices; delete item.questions; }
    if (fitsOneFrame(list)) return list;
    if (keep === 0) break;
  }
  for (const bot of list.bots) bot.workers = [];
  while (list.waiting.length && !fitsOneFrame(list)) list.waiting = list.waiting.slice(0, Math.floor(list.waiting.length / 2));
  while (list.bots.length > 1 && !fitsOneFrame(list)) list.bots.pop();
  return list;
}

/**
 * A bot's workers, at most 30, in their order (oldest first): every running one, then those waiting for a job
 * (`app_wait`), then the newest finished ones. A child
 * chat's row is not a worker (always "running"; renderer/worker-panel.ts `workerRowsOf` drops it too).
 */
export function shownRows(all: BotView["subagentRows"]): BotView["subagentRows"] {
  const rows = all.filter((row) => !row.subBot);
  const rank = (row: BotView["subagentRows"][number]) => row.status === "running" ? 0 : row.wait ? 1 : 2;
  const keep = new Set([...rows].reverse().sort((a, b) => rank(a) - rank(b)).slice(0, 30));
  return rows.filter((row) => keep.has(row));
}

const HEX = /^#[0-9A-Fa-f]{6}$/;

/**
 * Where the desktop's left column has this bot (renderer/rail-idle.ts): in Idle or pinned, and its place there. Idle wins
 * over pinned; the Main bot, Maintainer and sub bots cannot be idle. Nothing when the settings were not read or the app
 * has no Idle group: the page then groups as before. Ids are compared without case (settings keep them upper case).
 */
function placeOf(bot: BotView, look: DaemonLook | null): Pick<RemoteBot, "pinned" | "idle" | "rank"> {
  const id = bot.id.toLowerCase();
  const at = (list: string[]) => list.findIndex((item) => item.toLowerCase() === id);
  const pin = look ? at(look.pinned) : -1;
  if (!look?.idle) return { pinned: pin >= 0 };
  const away = bot.role === "main" || bot.maintainer === true || bot.parent ? -1 : at(look.idle);
  const rank = away >= 0 ? away : pin;
  return { pinned: pin >= 0, idle: away >= 0, ...(rank >= 0 ? { rank } : {}) };
}

export function remoteBot(bot: BotView, doing: string | null, look: DaemonLook | null, steps: Map<string, string>): RemoteBot {
  // A settled colour counts only while the bot keeps the shape it was settled on (renderer/avatars.ts heldBotColors).
  const held = look && Object.hasOwn(look.colors, bot.id) ? look.colors[bot.id] : undefined;
  return {
    id: bot.id, name: bot.name.slice(0, 200), role: bot.role, avatar: bot.avatar.slice(0, 40), parent: bot.parent ?? null,
    phase: bot.phase, working: bot.working, unread: bot.unread, approvals: bot.approvals, problem: bot.problem ? bot.problem.slice(0, 400) : null,
    job: bot.job ? bot.job.slice(0, 400) : null, doing: doing ? doing.slice(0, 400) : null,
    workers: shownRows(bot.subagentRows).map((row) => ({
      id: row.id.slice(0, 200), title: row.title.slice(0, 200), status: row.status, startedAt: row.startedAt, endedAt: row.endedAt,
      waiting: row.waitingOn ? row.waitingOn.title.slice(0, 200) : null,
      engine: row.workerEngine ?? row.pick?.engine ?? row.head ?? null, step: steps.get(`${bot.id}/${row.id}`) ?? null,
      // The desktop's rule (renderer/payload.ts `waiting`): not running, with a wait.
      ...(row.status !== "running" && row.wait ? { held: oneLine(row.wait.label).slice(0, 80) } : {}),
    })),
    ...placeOf(bot, look), color: held && held.avatar === bot.avatar && HEX.test(held.color) ? held.color : null,
    maintainer: bot.maintainer === true, lastAt: bot.lastActivity ?? null,
    graphic: graphicOf(bot),
  };
}

/** The engine choice of a chat, when there is one to make. */
export function answerOf(heads: DaemonChat["heads"]): Pick<RemoteChat, "answer"> {
  const to = heads?.answerWith;
  return heads && heads.engines.length > 1 && to && to !== "both" && heads.engines.includes(to) ? { answer: { engines: [...heads.engines], to } } : {};
}

/** The last sentence said in a line, as plain words: no chart markers, code fences or Markdown marks. */
export function lastSentence(text: string): string | null {
  const plain = text.replace(/```[\s\S]*?(```|$)/g, " ").replace(/<render [^>]*\/>/g, " ").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "").replace(/\*\*|`/g, "");
  const sentence = plain.split(/(?<=[。！？!?])|(?<=\.)\s+|\n+/).map(oneLine).filter((part) => /[\p{L}\p{N}]/u.test(part)).at(-1);
  if (!sentence) return null;
  const chars = Array.from(sentence);
  return chars.length > LAST_CHARS ? `${chars.slice(0, LAST_CHARS - 1).join("")}…` : sentence;
}

/**
 * When the user last wrote among these lines (ms), or null: their own words only. Not a plugin's (`via`), not words
 * still waiting to be sent or that failed; app notes, other bots' lines and worker reports have other roles.
 */
export function userWroteAt(lines: MessageView[]): number | null {
  const times = lines.filter((line) => line.role === "user" && !line.via && !line.queued && line.state !== "failed")
    .map((line) => Date.parse(line.time)).filter((time) => !Number.isNaN(time));
  return times.length ? Math.max(...times) : null;
}

export const askedKey = (botId: string, messageId: string): string => `${botId}\u0000${messageId}`;
export const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
