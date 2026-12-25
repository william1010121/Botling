// Remote v1 (docs/remote-v1.md "Visual replies"): what a paired device sees of a bot's visual replies and their two
// refinements, and the one change it may make: one of those three booleans of a bot in its scope. The command is built
// here (`bot.configure` with that one field), never from the device's frame. As in prefs.ts: the change names what the
// page showed (`was`), the device and its scope are checked again right before the write, and it is never applied late
// (the same outbox path). Nothing is offered that the Mac's composer does not offer (Web/src/composer-submit.ts).
import { z } from "zod";
import type { BotView } from "../contract";
import { guard } from "../contract/guard";
import type { CallResult, DaemonOutcome } from "./gateway";
import type { PrefsHost } from "./prefs";
import type { GraphicField, RemoteError, RemoteGraphic } from "./wire";

const isFlag = guard(z.boolean());

/** The mode as the bot list says it: `on` absent when the chat has none to show. */
export function graphicOf(bot: Pick<BotView, "graphicMode" | "graphicModeBlocked" | "polishedMode" | "slidesMode">): RemoteGraphic {
  const blocked = bot.graphicModeBlocked;
  return {
    ...(isFlag(bot.graphicMode) ? { on: bot.graphicMode } : {}),
    ...(blocked === "readOnly" || blocked === "unsupported" ? { blocked } : {}),
    ...(bot.polishedMode === true ? { polished: true as const } : {}),
    ...(bot.slidesMode === true ? { slides: true as const } : {}),
  };
}

const no = (code: RemoteError["code"], message: string): CallResult => ({ ok: false, error: { code, message } });
const CHANGED = () => no("changed", "This was changed on the computer meanwhile.");

/** `bot.graphic`: one of the three switches of one bot, from the value the page showed to the wanted one. */
export async function setGraphic(host: PrefsHost, botId: string, field: GraphicField, value: boolean, was: boolean): Promise<CallResult> {
  if (!await host.bot(botId)) return no("not_found", "No such bot on this host.");
  await host.beforeDispatch?.();
  const [bot, view] = await Promise.all([host.bot(botId), host.daemon.botSettings(botId)]);
  // No await from here to the write.
  if (!bot) return no("not_found", "No such bot on this host.");
  if (!host.allowed(bot)) return no("revoked", "This device is no longer paired with this host.");
  const blocked = bot.graphicModeBlocked ?? (bot.graphicMode === undefined ? "unsupported" : undefined);
  if (blocked === "readOnly") return no("forbidden", "This chat is read-only.");
  const now = view[field] === true;
  if (now === value) return { ok: true, result: { botId } };
  if (now !== was) return CHANGED();
  // Turning visual replies off is always allowed.
  if (field === "graphicMode" && value && blocked) return no("forbidden", "Visual replies are not available for this bot.");
  // The Mac offers the two refinements only while visual replies are on and usable.
  if (field !== "graphicMode" && (view.graphicMode !== true || blocked)) return no("forbidden", "Visual replies are off for this bot.");
  return finish(botId, await host.daemon.write({ type: "bot.configure", botId, [field]: value }, () => host.allowed(bot)));
}

/** botlingd's own words may name a path or a file: only its code goes to the device, with words of ours. */
function finish(botId: string, outcome: Exclude<DaemonOutcome, { state: "pending" }>): CallResult {
  if (outcome.state === "done") return { ok: true, result: { botId } };
  const { code } = outcome.error;
  if (code === "revoked") return no(code, "This device is no longer paired with this host.");
  return no(code, code === "unconfirmed" ? "Not sure it changed." : "The computer did not take the change.");
}
