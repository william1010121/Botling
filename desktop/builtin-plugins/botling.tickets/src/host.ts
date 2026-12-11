import type { ResearchTicketsApi } from "../../../plugin-sdk/research-tickets";
import { join } from "node:path";
import { z } from "zod";
import { claimDelivery, createTicket, finishDelivery, listTickets, readReport, setTopic, submissionSchema, topicName, type Ticket } from "./store";

const Bot = z.object({ botId: z.string().min(1).max(64) });
const Detail = Bot.extend({ id: z.string() });
const Submit = Bot.extend({ submission: submissionSchema });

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

  async function deliver(botId: string, folder: string, id: string, retry = false, queued?: Ticket) {
    const { ticket, claimed } = queued?.deliveryVersion
      ? { ticket: queued, claimed: true } : await claimDelivery(folder, id, retry);
    if (!claimed) return ticket;
    const guide = join(api.plugin.dir, "skills", "research-tickets", "SKILL.md");
    const cli = join(api.plugin.dir, "bin", "ticket.mjs");
    const target = ticket.judgement ? `審視 ${ticket.parentId}，留言記在 ${ticket.id}`
      : `新工單 ${ticket.id}${ticket.parentId ? `，接續 ${ticket.parentId}` : ""}`;
    const tabContext = [
      `〔研究工單 ${target}〕使用者在研究工單分頁送出下方原文。`,
      `先讀工單指南 ${JSON.stringify(guide)}。CLI：${JSON.stringify(cli)}。專案：${JSON.stringify(folder)}。`,
      "工單全文與報告留在分頁。新工單派工後保持 Chat 安靜，需要使用者、卡住或完成時才發一行通知。",
    ].join("\n");
    // The core owns deduplication. Polling the same submission recovers an interrupted request.
    const result = await api.tickets.deliver(botId, ticket.text, tabContext, ticket.requestId, retry);
    return result === "sending" ? ticket : finishDelivery(folder, id, result);
  }

  api.subscriptions.push(
    api.ui.expose("workerCapacity", async input => {
      const { botId } = Bot.parse(input);
      return api.tickets.workerCapacity(botId);
    }),
    api.ui.expose("list", async input => {
      const { botId } = Bot.parse(input);
      const folder = await project(botId);
      const rows = listTickets(folder);
      const reconciled = new Map<string, typeof rows[number]>();
      for (const row of rows.filter(ticket => (ticket.delivery === "pending" || ticket.delivery === "sending")).slice(0, 10)) {
        try { reconciled.set(row.id, await deliver(botId, folder, row.id, false, row)); }
        catch { reconciled.set(row.id, row); }
      }
      return rows.map(row => reconciled.get(row.id) ?? row);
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
    api.ui.expose("retry", async input => {
      const { botId, id } = Detail.parse(input);
      return deliver(botId, await project(botId), id, true);
    }),
  );
}
