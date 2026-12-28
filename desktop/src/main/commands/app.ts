// Commands about the app itself: the doctor's copy button, reloading the chat page, component pages, and the update
// notice. Code moved verbatim from main.ts (behavior unchanged); `ctx` is what main.ts hands over.
import { clipboard, shell } from "electron";
import { reloadNativeEditor } from "../editor-host";
import { copyDoctorFix } from "../doctor-copy";
import type { CommandHandlers, MainCommandContext } from "./context";

export function appCommands(ctx: MainCommandContext): CommandHandlers {
  const { core, updater, announce, withInstallRequest, restartWithContinuation, openedReleases, oldServer } = ctx;
  return {
    "doctor.copy": async (cmd) => copyDoctorFix(cmd.tool, await core.call({ type: "doctor.view" }), text => clipboard.writeText(text)),
    "chat.reloadPage": async (_cmd, sender) => ({ reloaded: await reloadNativeEditor(sender) }),
    "updates.check": async (cmd) => ({ ...(cmd.peek ? await updater.peek() : announce(await updater.check(cmd.manual))), oldService: oldServer.view() }),
    "updates.stage": () => withInstallRequest(async () => {
      const state = await updater.check(true);
      if (!state.newer) throw new Error("There is no newer release to download");
      return updater.download();
    }),
    "updates.restart": async (cmd) => {
      // Not under withInstallRequest: the service restart takes it itself, around its stop.
      if (cmd.service) await oldServer.restart();
      else await withInstallRequest(restartWithContinuation);
      return { restarting: true };
    },
    "updates.open": async () => {
      const page = updater.releasePage();
      if (!page) throw Object.assign(new Error("There is no newer release to open."), { code: "not_found" });
      openedReleases.push(page);
      if (process.env.BOTLING_NO_EXTERNAL !== "1") await shell.openExternal(page);
      return { opened: true };
    },
    "card.page": (cmd) => ({ url: ctx.addPage(cmd.html, cmd.panel === true, false, cmd.panelId) }),
  };
}
