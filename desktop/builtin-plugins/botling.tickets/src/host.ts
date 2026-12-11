import type { BotlingApi } from "@botling/plugin-sdk";
import { join } from "node:path";
import { z } from "zod";
import { claimDelivery, createTicket, finishDelivery, listTickets, readReport, submissionSchema } from "./store";

const Bot = z.object({ botId: z.string().min(1).max(64) });
const Detail = Bot.extend({ id: z.string() });
const Submit = Bot.extend({ submission: submissionSchema });

export function activate(api: BotlingApi) {
  // The project coordinator is the owner. Sub bots can share the same folder, but aren't returned by bots.list.
  async function project(botId: string) {
    if (!(await api.bots.list()).some(bot => bot.id === botId && bot.role === "manager")) {
      throw new Error("請在專案主 bot 的分頁使用研究工單。");
    }
    const folder = await api.bots.folder(botId);
    if (!folder) throw new Error("找不到專案資料夾。");
    return folder;
  }

  async function deliver(botId: string, folder: string, id: string, retry = false) {
    const { ticket, claimed } = await claimDelivery(folder, id, retry);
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
    try {
      await api.bots.send(botId, ticket.text, { as: "user", tabContext });
    } catch {
      return finishDelivery(folder, id, "failed");
    }
    return finishDelivery(folder, id, "sent");
  }

  api.subscriptions.push(
    api.ui.expose("list", async input => listTickets(await project(Bot.parse(input).botId))),
    api.ui.expose("report", async input => {
      const { botId, id } = Detail.parse(input);
      return readReport(await project(botId), id);
    }),
    api.ui.expose("submit", async input => {
      const { botId, submission } = Submit.parse(input);
      const folder = await project(botId);
      const ticket = await createTicket(folder, submission);
      return deliver(botId, folder, ticket.id);
    }),
    api.ui.expose("retry", async input => {
      const { botId, id } = Detail.parse(input);
      return deliver(botId, await project(botId), id, true);
    }),
  );
}
