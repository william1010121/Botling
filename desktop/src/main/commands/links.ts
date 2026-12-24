// Commands that open something the user clicked: a result, a chat link, a plugin link, a worker's file. Code moved
// verbatim from main.ts (behavior unchanged); `ctx` is what main.ts hands over.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { shell, type WebContents } from "electron";
import { pluginLinkRoute } from "../../core/plugin-link";
import { attachmentFile } from "../../contract/attachment-url";
import type { Command } from "../../contract";
import { isWebUrl } from "../../browser-wire";
import { linkPdfPath } from "../../main-v3/browser-pdf-v3";
import { linkOpenWay, markdownLinkPath, reportPreviewURL } from "../report-preview";
import { markdownPage } from "../markdown-page";
import { resolveReportTheme } from "../report-theme";
import { ticketReportPage } from "../ticket-report-page";
import { openWorkerFile } from "../worker-file";
import type { CommandHandlers, MainCommandContext } from "./context";

/** Files a result may open with their own app (1.x opens a result page in a window of its own); anything else is shown in Finder. */
const RESULT_TYPES = new Set([".html", ".htm", ".md", ".txt", ".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".csv", ".json", ".mp4", ".mov", ".m4v", ".webm", ".mp3", ".m4a", ".wav"]);

export interface LinkOps {
  openLink(url: string, reveal?: boolean): Promise<{ opened: boolean }>;
  markdownPreview(path: string, link?: string): { opened: boolean; previewURL: string };
}

export function linkCommands(ctx: MainCommandContext): { handlers: CommandHandlers; ops: LinkOps } {
  const { core, openedResults, browserFor } = ctx;

  /**
   * One of a bot's results (the right panel's Results): only a link that is in that bot's chat. A web link
   * opens in the browser; a local file opens with its app when it is a page, a picture, a video or a
   * document, and is shown in Finder otherwise (never run).
   */
  async function openResult(botId: string, url: string): Promise<{ opened: boolean; previewURL?: string }> {
    const access = await core.call({type:"link.authorize",botId,url});
    if (!access.result) throw Object.assign(new Error("That link is not one of this bot's results."), { code: "not_found" });
    const markdown = markdownLinkPath(url);
    return markdown ? markdownPreview(markdown, url) : openLink(url);
  }
  async function openOrdinaryLink(
    botId: string, url: string, source: "user" | "component", messageId?:string,pinId?:string,reveal=false,preview=false,
    cardImage?:string,external=false,sender?:WebContents,report=false,
  ): Promise<{opened:boolean;previewURL?:string}> {
    // A file attached in this chat, as the chat page shows it (served by the chat origin): the file it
    // names, which the core accepts only when a line of this chat has it (1.x opens it like any link).
    url = attachmentFile(url, botId) ?? url;
    // A report button's press is the user's own (ChatFrame drops any other); a `report` from anywhere else is refused.
    if (report && source !== "user") throw Object.assign(new Error("A report opens only from your own press of its button."),{code:"not_found"});
    const access = await core.call({type:"link.authorize",source,botId,url,...(messageId?{messageId}:{}),...(pinId?{pinId}:{}),...(cardImage?{cardImage}:{})});
    if (!(source === "user" && /^(https?|mailto):/i.test(url)) && !access.linked) throw Object.assign(new Error("That link is not in this chat."),{code:"not_found"});
    // A ticket's report (the pane's button, or a chat one): drawn as the 研究工單 tab draws it, never the file itself.
    if (report && !reveal) {
      const page = ticketReportPage(url, ctx.reportPageScript, resolveReportTheme(ctx.reportTheme(), ctx.appDark));
      if (page) { openedResults.push(url); return { opened: true, previewURL: ctx.addPage(page.html, false, false, undefined, page.csp) }; }
    }
    const pane = sender ? browserFor(sender) : null;
    const way = linkOpenWay({ url, source, preview, reveal, external, report, pane: !!pane });
    if (way === "pane") {
      // A local PDF (browser-pdf.ts) the pane cannot show (not a readable PDF) opens as any other file does.
      const pdf = linkPdfPath(url);
      if (pdf && !(await pane!.openFile(botId, pdf))) return openLink(url, reveal);
      openedResults.push(url);
      if (!pdf) pane!.open(botId, url);
      return { opened: true };
    }
    if (way === "markdown") return markdownPreview(markdownLinkPath(url)!, url);
    if (way === "preview") return { opened: true, previewURL: reportPreviewURL(url) };
    return openLink(url, reveal);
  }
  /**
   * A local Markdown file in the app's report preview (chat links, plugin links): an artifacts one from the preview origin
   * like a chat report, any other drawn once as a page. Never the system's app for .md.
   */
  function markdownPreview(path: string, link = path): { opened: boolean; previewURL: string } {
    if (!existsSync(path)) throw Object.assign(new Error("That file is not there."), { code: "not_found" });
    openedResults.push(link);
    try { return { opened: true, previewURL: reportPreviewURL(path) }; } catch { /* not in an artifacts folder */ }
    let text: string;
    try { text = readFileSync(path, "utf8"); } catch { throw Object.assign(new Error("That file could not be read."), { code: "not_found" }); }
    const page = markdownPage(text, path, ctx.markdownStyles(), resolveReportTheme(ctx.reportTheme(), ctx.appDark));
    return { opened: true, previewURL: ctx.addPage(page, false, true) };
  }
  /**
   * A plugin frame's `ccb.openLink` (the Note tab's links): the core says what the href names (plugin-link.ts), and it opens
   * as a chat link does. A web link in the default browser; a Markdown file in the app's report preview (an artifacts one
   * from the preview origin like a chat report, any other drawn once as a page; the page shows `previewURL`); any other file
   * with its app when it is a page, picture, video or document, else in Finder (never run). No prompt.
   */
  async function openPluginLink(cmd: Extract<Command, { type: "plugins.openLink" }>, sender?: WebContents): Promise<{ opened: boolean; previewURL?: string }> {
    const target = await core.call({ type: "plugins.linkTarget", name: cmd.name, botId: cmd.botId, href: cmd.href });
    const route = pluginLinkRoute(target);
    // A web page opens in the app's browser pane, for the bot the plugin named (mailto: still goes outside).
    const pane = sender ? browserFor(sender) : null;
    if (target.kind === "web" && pane && isWebUrl(target.url)) { openedResults.push(target.url); pane.open(cmd.botId, target.url); return { opened: true }; }
    if (target.kind === "web") return openLink(target.url);
    if (route === "markdown") return markdownPreview(target.path);
    // `botling.openFile`: a page in an `artifacts` folder opens in the app's report view (as a Storage row's page does); any other page as before.
    if (target.kind === "file" && pluginLinkRoute(target, cmd.preview === true) === "preview") {
      try { const previewURL = reportPreviewURL(target.path); openedResults.push(target.path); return { opened: true, previewURL }; } catch { /* not in an artifacts folder: its app */ }
    }
    return openLink(target.path);
  }
  /** `reveal`: the lightbox's "Show in Finder" (a local file only, shown in Finder rather than opened). */
  async function openLink(url: string, reveal = false): Promise<{opened:boolean}> {
    const external = process.env.BOTLING_NO_EXTERNAL === "1";
    if (/^(https?|mailto):/i.test(url)) {
      if (reveal) throw Object.assign(new Error("Only a file can be shown in Finder."), { code: "not_found" });
      openedResults.push(url);
      if (!external) await shell.openExternal(url);
      return { opened: true };
    }
    let path: string;
    try { path = url.startsWith("file:") ? fileURLToPath(url) : url.startsWith("/") ? url : ""; } catch { path = ""; }
    if (!path || !existsSync(path)) throw Object.assign(new Error("That result's file is not there."), { code: "not_found" });
    openedResults.push(url);
    if (external) return { opened: true };
    const dot = path.lastIndexOf(".");
    if (!reveal && RESULT_TYPES.has(dot >= 0 ? path.slice(dot).toLowerCase() : "")) {
      const problem = await shell.openPath(path);
      if (problem) throw new Error(problem);
    } else {
      shell.showItemInFolder(path);
    }
    return { opened: true };
  }

  const handlers: CommandHandlers = {
    "result.open": (cmd) => openResult(cmd.botId, cmd.url),
    "worker.file": async (cmd) => {
      const steps = (await core.call({ type: "subagent.view", botId: cmd.botId, subagentId: cmd.subagentId })).subagent.steps;
      const { cwd } = await core.call({ type: "worker.cwd", botId: cmd.botId, subagentId: cmd.subagentId });
      return openWorkerFile(steps, cwd, cmd.path, {
        exists: existsSync, realpath: (path) => realpathSync(path),
        preview: async (path) => {
          openedResults.push(path);
          if (process.env.BOTLING_NO_EXTERNAL !== "1") await new Promise<void>((done, fail) => execFile("open", ["-a", "Preview", path], (error) => error ? fail(error) : done()));
        },
        open: async (path) => { openedResults.push(path); if (process.env.BOTLING_NO_EXTERNAL !== "1") { const problem = await shell.openPath(path); if (problem) throw new Error(problem); } },
        reveal: (path) => { openedResults.push(path); if (process.env.BOTLING_NO_EXTERNAL !== "1") shell.showItemInFolder(path); },
      });
    },
    "link.open": (cmd, sender) => openOrdinaryLink(
      cmd.botId, cmd.url, cmd.source, cmd.messageId, cmd.pinId, cmd.reveal === true, cmd.preview === true, cmd.cardImage, cmd.external === true, sender, cmd.report === true,
    ),
    "plugins.openLink": (cmd, sender) => openPluginLink(cmd, sender),
  };
  return { handlers, ops: { openLink, markdownPreview } };
}
