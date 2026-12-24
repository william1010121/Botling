import type { ResearchTicketsApi } from "../../../plugin-sdk/research-tickets";
import { join } from "node:path";
import { z } from "zod";
import { LIVE_VIEW_SOURCES, type LiveReading } from "../../../plugin-sdk/live-source";
import { sectionLabel } from "../../../plugin-sdk/tickets/model";
import { CARD_NAME } from "../../../plugin-sdk/tickets/report-md";
import {
  askQuestion, askSchema, claimDelivery, createTicket, finishDelivery, idSchema, listTickets, readCard, readReport, readReportCard, readTicketAt,
  reopenTicket, reportCardIn, reportIn, setTopic, setTitle, solveTicket, submissionSchema, titleText, topicName, type Ticket,
} from "../../../plugin-sdk/tickets/store";
import { reorganise, ticketBoard, undoReorganise } from "../../../plugin-sdk/tickets/chat";
import { beginFullReport, partFolders, reportFolder, takeFocus, updateFullReport } from "../../../plugin-sdk/tickets/full-report";
import { ticketPages } from "../../../plugin-sdk/tickets/page";
import { Titler, codexTitle } from "./title";

const Bot = z.object({ botId: z.string().min(1).max(64) });
const Detail = Bot.extend({ id: z.string() });
const Submit = Bot.extend({ submission: submissionSchema });
const Ask = Bot.extend({ question: askSchema });
const Retry = Detail.extend({ requestId: z.uuid().optional() });
/** A shown ticket view's live progress: its own id (a lease key in the core) and the tickets it shows now. */
const Live = Bot.extend({ view: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), ids: z.array(z.string().max(16)).max(LIVE_VIEW_SOURCES) });
const LiveStop = Bot.extend({ view: Live.shape.view });
/** A report other than the attached one: a merged ticket's (by its place in the ticket's parts) or a kept version. */
const From = z.string().regex(/^(?:part:\d{1,3}|version:\d{8}-\d{9}(?:-\d+)?)$/).optional();
const items = z.array(z.string().max(300)).max(80);
const WriteReport = Detail.extend({ requestId: z.uuid(), others: z.array(idSchema).max(30), include: items.min(1), exclude: items });
/** Unsent tickets and questions one list call reconciles; the rest wait for the next poll. */
const RECONCILE = 10;

/** One clean line of a ticket's text for the wake (the full text follows it as the user's own words). */
const line = (text: string, limit = 80) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? flat.slice(0, limit) + "…" : flat;
};

/** Where a sub-ticket was opened from, said for the coordinator: the parent's question or report section, with its words. */
export function originText(ticket: Ticket, parent: Ticket | undefined) {
  if (!ticket.parentId) return "";
  const origin = ticket.origin;
  if (origin && "q" in origin) {
    const text = origin.q === 1 ? parent?.text : parent?.questions[origin.q - 2]?.text;
    return `從 ${ticket.parentId} Q${origin.q}${text ? `「${line(text)}」` : ""}分出`;
  }
  if (origin && "section" in origin) {
    const title = parent?.sections.find(section => section.id === origin.section)?.title;
    return `從 ${ticket.parentId} 報告 ${sectionLabel(origin.section)}${title ? `「${line(title)}」` : ""}（id ${origin.section}）分出`;
  }
  return `接續 ${ticket.parentId}`;
}

/** The live sources a shown ticket's progress reads: its `--watch`es whose question is still open, oldest first. */
export function watchedSources(ticket: Ticket): string[] {
  return (ticket.watch ?? []).filter(watch => (watch.q === 1 ? ticket.answer : ticket.questions[watch.q - 2]?.answer) === null)
    .map(watch => watch.source);
}

/** The live progress card a shown ticket draws (its `--card`), while the question it was named for is still open. */
export function shownCard(ticket: Ticket): NonNullable<Ticket["card"]> | null {
  const card = ticket.card;
  if (!card) return null;
  const answer = card.q === 1 ? ticket.answer : ticket.questions[card.q - 2]?.answer;
  return answer === null ? card : null;
}

/** The request a press of 開始寫 sends: `said` is the user's message in chat, `context` what the coordinator reads with it. */
export function fullReportWake(tickets: readonly { id: string; title: string }[], include: readonly string[], exclude: readonly string[],
  guide: string, cli: string, folder: string) {
  const first = tickets[0]!;
  const said = `把工單 ${tickets.map(row => `${row.id}「${line(row.title, 40)}」`).join("、")}整理成完整報告。\n寫進去：${include.map(text => line(text, 120)).join("；")}`
    + (exclude.length ? `\n不用寫：${exclude.map(text => line(text, 120)).join("；")}` : "");
  const context = [
    `〔研究工單 ${first.id} 完整報告〕使用者在研究工單分頁按了「開始寫」，報告放在 ${first.id}。照工單指南的 Full report 一節做；工單：${tickets.map(row => row.id).join(", ")}。`,
    `先讀工單指南 ${JSON.stringify(guide)}。CLI：${JSON.stringify(cli)}。專案：${JSON.stringify(folder)}。`,
    "分頁已顯示撰寫中，寫完前不用在 Chat 回報。",
  ].join("\n");
  return { said, context };
}

/** The wake's first lines for question `n` of `ticket` (1: the ticket's own text). */
export function wakeContext(ticket: Ticket, n: number, parent: Ticket | undefined, guide: string, cli: string, folder: string) {
  const where = originText(ticket, parent);
  const head = n === 1
    ? `〔研究工單 ${ticket.id} Q1${where ? `，${where}` : ""}〕使用者開了這張工單，原文在下方。`
      + (where ? `它是 ${ticket.parentId} 的子工單，有自己的一份報告；報告可以引用 ${ticket.parentId} 的那一題或那一段。` : "")
    : `〔研究工單 ${ticket.id} Q${n}〕使用者在 ${ticket.id} 再問一題，原文在下方；答案寫回 ${ticket.id}，`
      + `報告就是 ${ticket.id} 的那一份：answer ${ticket.id} --q ${n} "一兩句" --cite <段落 id>。`;
  return [
    head,
    `先讀工單指南 ${JSON.stringify(guide)}。CLI：${JSON.stringify(cli)}。專案：${JSON.stringify(folder)}。`,
    "工單全文與報告留在分頁。Chat 通知依工單指南處理。",
  ].join("\n");
}

/** The numbers merged into `id`, in the order the tab lists them. */
const partsOf = (folder: string, id: string) => ticketBoard(folder).find(row => row.id === id)?.parts.map(part => part.id) ?? [];

export function activate(api: ResearchTicketsApi) {
  // The project coordinator is the owner. Sub bots can share the same folder, but aren't returned by bots.list.
  async function project(botId: string) {
    if (!(await api.bots.list()).some(bot => bot.id === botId && bot.role === "manager")) {
      throw new Error("請在專案主 bot 的分頁使用研究工單。");
    }
    const folder = await api.bots.folder(botId);
    if (!folder) throw new Error("找不到專案資料夾。");
    return folder;
  }

  /** Sends a ticket's question `requestId` (default: its first) to the coordinator once; a repeat call polls the same receipt. */
  async function deliver(botId: string, folder: string, id: string, retry = false, queued?: Ticket, requestId?: string) {
    const target = (ticket: Ticket) => requestId === undefined || requestId === ticket.requestId
      ? ticket : ticket.questions.find(row => row.requestId === requestId);
    const { ticket, claimed } = queued && target(queued)?.deliveryVersion
      ? { ticket: queued, claimed: true } : await claimDelivery(folder, id, retry, requestId);
    if (!claimed) return ticket;
    const question = target(ticket)!;
    const number = question === ticket ? 1 : ticket.questions.indexOf(question as Ticket["questions"][number]) + 2;
    const parent = ticket.parentId ? listTickets(folder).find(row => row.id === ticket.parentId) : undefined;
    const guide = join(api.plugin.dir, "skills", "research-tickets", "SKILL.md");
    const cli = join(api.plugin.dir, "bin", "ticket.mjs");
    const context = wakeContext(ticket, number, parent, guide, cli, folder);
    // The core owns deduplication. Polling the same submission recovers an interrupted request.
    const result = await api.tickets.deliver(botId, question.text, context, question.requestId, retry);
    return result === "sending" ? ticket : finishDelivery(folder, id, result, requestId);
  }

  // Short titles for the question tree, by Codex's luna (title.ts); without Codex the tree keeps the questions' words.
  const titler = new Titler(async prompt => {
    const cli = await api.engines.cli("codex");
    if (!cli) throw new Error("Codex is not available.");
    return codexTitle(cli)(prompt);
  });

  api.subscriptions.push(
    api.ui.expose("workerCapacity", async input => {
      const { botId } = Bot.parse(input);
      return api.tickets.workerCapacity(botId);
    }, { readOnly: true }),
    api.ui.expose("list", async input => {
      const { botId } = Bot.parse(input);
      const folder = await project(botId);
      let rows = listTickets(folder);
      const unsent = (delivery: Ticket["delivery"]) => delivery === "pending" || delivery === "sending";
      const due = rows.flatMap(row => [
        ...(unsent(row.delivery) ? [{ id: row.id, requestId: undefined }] : []),
        ...row.questions.filter(question => unsent(question.delivery)).map(question => ({ id: row.id, requestId: question.requestId })),
      ]).slice(0, RECONCILE);
      for (const { id, requestId } of due) {
        const row = rows.find(ticket => ticket.id === id)!;
        let next = row;
        try { next = await deliver(botId, folder, id, false, row, requestId); }
        catch { /* the row stays as read; the next poll tries again */ }
        rows = rows.map(ticket => ticket.id === id ? next : ticket);
      }
      // Tickets from before titles (or whose title call failed before a restart) get one while they are shown.
      void titler.want(folder, rows);
      // The chat pane's arrow names a ticket once; the pages are read with the same code as the pane (chat.ts).
      const focus = takeFocus(folder), pages = ticketPages(folder);
      return rows.map(row => ({ ...row, page: pages.get(row.id), ...(row.id === focus ? { focus: true } : {}) }));
    }),
    api.ui.expose("setTopic", async input => {
      const { botId, id, topic } = Detail.extend({ topic: topicName }).parse(input);
      return setTopic(await project(botId), id, topic);
    }),
    api.ui.expose("setTitle", async input => {
      const { botId, id, title } = Detail.extend({ title: titleText }).parse(input);
      return setTitle(await project(botId), id, title);
    }),
    api.ui.expose("report", async input => {
      const { botId, id, from } = Detail.extend({ from: From }).parse(input);
      const folder = await project(botId);
      if (!from) return readReport(folder, id);
      const at = reportFolder(folder, id, from, partsOf(folder, id));
      return at ? reportIn(at) : null;
    }, { readOnly: true }),
    api.ui.expose("reportCard", async input => {
      const { botId, id, name, from } = Detail.extend({ name: z.string().regex(CARD_NAME), from: From }).parse(input);
      const folder = await project(botId);
      if (!from) return readReportCard(folder, id, name);
      const at = reportFolder(folder, id, from, partsOf(folder, id));
      return at ? reportCardIn(at, name) : null;
    }, { readOnly: true }),
    // A merged ticket's own ticket file: the questions, answers and steps of that time.
    api.ui.expose("part", async input => {
      const { botId, id, index } = Detail.extend({ index: z.number().int().min(0).max(999) }).parse(input);
      const folder = await project(botId);
      const parts = partsOf(folder, id), path = partFolders(folder, id, parts)[index];
      if (!path) return null;
      return readTicketAt(path, parts[index]!);
    }, { readOnly: true }),
    api.ui.expose("writeReport", async input => {
      const { botId, id, requestId, others, include, exclude } = WriteReport.parse(input);
      const folder = await project(botId);
      const cards = ticketBoard(folder);
      const tickets = [...new Set([id, ...others])].map(wanted => {
        const card = cards.find(row => row.id === wanted);
        if (!card) throw new Error(`沒有工單 ${wanted}。`);
        return card;
      });
      await beginFullReport(folder, tickets.map(row => row.id));
      const { said, context } = fullReportWake(tickets, include, exclude, join(api.plugin.dir, "skills", "research-tickets", "SKILL.md"),
        join(api.plugin.dir, "bin", "ticket.mjs"), folder);
      // Only a known outcome is recorded: "sending" (the usual answer to a new request) is the report under way.
      try {
        const result = await api.tickets.deliver(botId, said, context, requestId, false);
        if (result !== "sending") await updateFullReport(folder, id, { delivery: result });
      } catch (error) {
        await updateFullReport(folder, id, { delivery: "uncertain" });
        throw error;
      }
      return null;
    }),
    api.ui.expose("dismissReport", async input => {
      const { botId, id } = Detail.parse(input);
      await updateFullReport(await project(botId), id, { dismissed: true });
      return null;
    }),
    api.ui.expose("merge", async input => {
      const { botId, id, source } = Detail.extend({ source: idSchema }).parse(input);
      const { undo } = await reorganise(await project(botId), [{ op: "merge", from: [source], into: id }]);
      return { undo };
    }),
    // The merge just made in the tab, taken back as app_tickets `undo` does.
    api.ui.expose("unmerge", async input => {
      const { botId, undo } = Bot.extend({ undo: z.number().int().nonnegative() }).parse(input);
      await undoReorganise(await project(botId), undo);
      return null;
    }),
    api.ui.expose("submit", async input => {
      const { botId, submission } = Submit.parse(input);
      const folder = await project(botId);
      const ticket = await createTicket(folder, submission);
      void titler.want(folder, [ticket]);
      try { return await deliver(botId, folder, ticket.id); }
      catch { return listTickets(folder).find(row => row.id === ticket.id) ?? ticket; }
    }),
    api.ui.expose("ask", async input => {
      const { botId, question } = Ask.parse(input);
      const folder = await project(botId);
      const ticket = await askQuestion(folder, question);
      try { return await deliver(botId, folder, ticket.id, false, undefined, question.requestId); }
      catch { return listTickets(folder).find(row => row.id === ticket.id) ?? ticket; }
    }),
    api.ui.expose("solve", async input => {
      const { botId, id } = Detail.parse(input);
      return solveTicket(await project(botId), id);
    }),
    api.ui.expose("reopen", async input => {
      const { botId, id } = Detail.parse(input);
      return reopenTicket(await project(botId), id);
    }),
    // The view calls this every few seconds while it is visible, with the tickets it shows; the app reads their sources.
    // Sources come from the tickets' own data (a worker's --watch), never from the view. The answer: each ticket's
    // readings, in its --watch order (a ticket with none is absent); at most LIVE_VIEW_SOURCES sources in all.
    api.ui.expose("live", async input => {
      const { botId, view, ids } = Live.parse(input);
      const rows = listTickets(await project(botId));
      const hasCard = (id: string) => { const ticket = rows.find(row => row.id === id); return !!ticket && shownCard(ticket) !== null; };
      const watched = ids.flatMap(id => {
        const ticket = rows.find(row => row.id === id);
        return ticket ? watchedSources(ticket).map(source => ({ id, source })) : [];
      });
      const sources = [...new Set(watched.map(row => row.source))].slice(0, LIVE_VIEW_SOURCES);
      const readings = await api.live.watch(botId, view, sources);
      const bySource = new Map(readings.map(reading => [reading.source, reading]));
      const out: Record<string, LiveReading[]> = {};
      // A source two shown tickets watch carries its tail on the first only (the answer must fit a frame); a ticket with a
      // card goes first, as its card draws from the tail. Each ticket keeps its own --watch order.
      const order = [...new Set(watched.map(row => row.id))].sort((a, b) => Number(hasCard(b)) - Number(hasCard(a)));
      const tailed = new Set<string>();
      for (const id of order) {
        for (const { source } of watched.filter(row => row.id === id)) {
          const reading = bySource.get(source);
          if (!reading) continue;
          const { tail, ...rest } = reading;
          (out[id] ??= []).push(tail && !tailed.has(source) ? { ...rest, tail } : rest);
          tailed.add(source);
        }
      }
      return out;
    }),
    // The worker's live progress card of a shown ticket (`step … --card`), read from the project when the view needs it:
    // null without one (or once its question is answered); a file gone, too large or outside the project throws.
    api.ui.expose("card", async input => {
      const { botId, id } = Detail.parse(input);
      const folder = await project(botId);
      const ticket = listTickets(folder).find(row => row.id === id);
      return ticket && shownCard(ticket) ? readCard(folder, id) : null;
    }, { readOnly: true }),
    // Hidden (another tab, scrolled away, window minimized): nothing is read for this view any more.
    api.ui.expose("liveStop", async input => {
      const { view } = LiveStop.parse(input);
      await api.live.unwatch(view);
      return null;
    }),
    api.ui.expose("retry", async input => {
      const { botId, id, requestId } = Retry.parse(input);
      return deliver(botId, await project(botId), id, true, undefined, requestId);
    }),
  );
}
