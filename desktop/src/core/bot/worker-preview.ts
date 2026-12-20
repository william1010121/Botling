// A worker's html_preview (BotWorkers.botTool), moved out of workers.ts unchanged.
import { join } from "node:path";
import { RESEARCH_TICKETS_FOLDER } from "../../contract/research-tickets";
import type { PreviewTheme } from "../app-tools/html-preview-browser";

/**
 * A worker's html_preview (2026-12-15: a ticket worker checks its report cards as it draws them). It only draws: nothing is
 * attached to a reply, so no turn has to be current. Files come from the same places as the coordinator's, plus the
 * project's research tickets, whose report cards a worker writes.
 */
export async function workerPreview(args: Record<string, unknown>,
  bot: { project: string; artifacts: string; worktree: string | undefined; theme: PreviewTheme; live: () => boolean }): Promise<unknown> {
  const { previewChatHtml } = await import("../app-tools/html-preview");
  const workspace = args.file === undefined ? undefined : { project: bot.project, artifacts: bot.artifacts, worktree: bot.worktree, shared: [join(bot.project, RESEARCH_TICKETS_FOLDER)] };
  return previewChatHtml(args, bot.theme, bot.live, workspace);
}
