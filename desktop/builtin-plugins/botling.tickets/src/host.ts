import type { ResearchTicketsApi } from "../../../plugin-sdk/research-tickets";
import { join } from "node:path";
import { z } from "zod";
import {
  claimDelivery, createReply, createTicket, finishDelivery, listTickets, readReport, replySchema, setTopic, submissionSchema,
  topicName, type Ticket,
} from "./store";

const Bot = z.object({ botId: z.string().min(1).max(64) });
const Detail = Bot.extend({ id: z.string() });
const Submit = Bot.extend({ submission: submissionSchema });
const Answer = Bot.extend({ reply: replySchema });
const Retry = Detail.extend({ requestId: z.uuid().optional() });
/** Unsent tickets and replies one list call reconciles; the rest wait for the next poll. */
const RECONCILE = 10;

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

  /** Sends a ticket, or its reply `requestId`, to the coordinator once; a repeat call polls the same receipt. */
  async function deliver(botId: string, folder: string, id: string, retry = false, queued?: Ticket, requestId?: string) {
    const queuedTarget = requestId === undefined ? queued : queued?.reviews?.find(row => row.requestId === requestId);
    const { ticket, claimed } = queuedTarget?.deliveryVersion
      ? { ticket: queued!, claimed: true } : await claimDelivery(folder, id, retry, requestId);
    if (!claimed) return ticket;
    const guide = join(api.plugin.dir, "skills", "research-tickets", "SKILL.md");
    const cli = join(api.plugin.dir, "bin", "ticket.mjs");
    const reviews = ticket.reviews ?? [];
    const number = reviews.findIndex(row => row.requestId === requestId) + 1;
    const review = reviews[number - 1];
    const target = review ? `回覆 ${ticket.id} #${number}`
      : ticket.judgement ? `審視 ${ticket.parentId}，留言記在 ${ticket.id}`
      : `新工單 ${ticket.id}${ticket.parentId ? `，接續 ${ticket.parentId}` : ""}`;
    const tabContext = [
      review ? `〔研究工單 ${target}〕使用者在 ${ticket.id} 的頁面送出下方原文（問題或判斷），答案寫回 ${ticket.id}。`
        // The exact command, so the answer lands on this reply even when an earlier one is still open.
        + `這則回覆的每個 review 指令都帶 --reply ${number}：review ${ticket.id} received|working|done --reply ${number}。`
        : `〔研究工單 ${target}〕使用者在研究工單分頁送出下方原文。`,
      `先讀工單指南 ${JSON.stringify(guide)}。CLI：${JSON.stringify(cli)}。專案：${JSON.stringify(folder)}。`,
      "工單全文與報告留在分頁。Chat 通知依工單指南處理。",
    ].join("\n");
    const text = review ? review.text : ticket.text, request = review ? review.requestId : ticket.requestId;
    // The core owns deduplication. Polling the same submission recovers an interrupted request.
    const result = await api.tickets.deliver(botId, text, tabContext, request, retry);
    return result === "sending" ? ticket : finishDelivery(folder, id, result, requestId);
  }

  api.subscriptions.push(
    api.ui.expose("workerCapacity", async input => {
      const { botId } = Bot.parse(input);
      return api.tickets.workerCapacity(botId);
    }),
    api.ui.expose("list", async input => {
      const { botId } = Bot.parse(input);
      const folder = await project(botId);
      let rows = listTickets(folder);
      const unsent = (delivery: Ticket["delivery"]) => delivery === "pending" || delivery === "sending";
      const due = rows.flatMap(row => [
        ...(unsent(row.delivery) ? [{ id: row.id, requestId: undefined }] : []),
        ...(row.reviews ?? []).filter(review => unsent(review.delivery)).map(review => ({ id: row.id, requestId: review.requestId })),
      ]).slice(0, RECONCILE);
      for (const { id, requestId } of due) {
        const row = rows.find(ticket => ticket.id === id)!;
        let next = row;
        try { next = await deliver(botId, folder, id, false, row, requestId); }
        catch { /* the row stays as read; the next poll tries again */ }
        rows = rows.map(ticket => ticket.id === id ? next : ticket);
      }
      return rows;
    }),
    api.ui.expose("setTopic", async input => {
      const { botId, id, topic } = Detail.extend({ topic: topicName }).parse(input);
      return setTopic(await project(botId), id, topic);
    }),
    api.ui.expose("report", async input => {
      const { botId, id } = Detail.parse(input);
      return readReport(await project(botId), id);
    }),
    api.ui.expose("submit", async input => {
      const { botId, submission } = Submit.parse(input);
      const folder = await project(botId);
      const ticket = await createTicket(folder, submission);
      try { return await deliver(botId, folder, ticket.id); }
      catch { return listTickets(folder).find(row => row.id === ticket.id) ?? ticket; }
    }),
    api.ui.expose("reply", async input => {
      const { botId, reply } = Answer.parse(input);
      const folder = await project(botId);
      const ticket = await createReply(folder, reply);
      try { return await deliver(botId, folder, ticket.id, false, undefined, reply.requestId); }
      catch { return listTickets(folder).find(row => row.id === ticket.id) ?? ticket; }
    }),
    api.ui.expose("retry", async input => {
      const { botId, id, requestId } = Retry.parse(input);
      return deliver(botId, await project(botId), id, true, undefined, requestId);
    }),
  );
}
