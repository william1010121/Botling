// /discuss in the app page (the core half is core/discussion.ts): the app's own / row, running it, and closing a room. A room is an
// ordinary sub bot (`BotView.parent`) marked `ephemeral`; the breadcrumb, the sub bot menu and the rail show it like any other.
import { isMaintainer, type BotView } from "../contract";
import type { Client } from "./client";
import { discussWords } from "./discuss-text";
import type { SlashCommand } from "./plugin-commands";

/** What the / row runs: the app's own command, not a plugin's (the chat page asks for it by this id, `via: "slash"`). */
export const DISCUSS_COMMAND = "app.discuss";

/** Whether a command the chat page asks for is /discuss picked in the / menu (a key or a message menu never runs it). */
export const isDiscussPick = (via: unknown, id: unknown): boolean => via === "slash" && id === DISCUSS_COMMAND;

/** Only a project bot has a discussion room: a manager bot with no parent (the test "+ New sub bot…" uses, `canAdd` in App.tsx), and not Maintainer (which `canAdd` does not exclude). The core refuses the rest. */
export function canDiscuss(bot: Pick<BotView, "id" | "role" | "parent" | "maintainer">): boolean {
  return bot.role === "manager" && !bot.parent && !isMaintainer(bot);
}

/** The app's / rows for `bot`'s chat, before the plugins': /discuss under a project bot, nothing elsewhere. */
export function appSlashCommands(bot: BotView, lang?: string | null): SlashCommand[] {
  return canDiscuss(bot) ? [{ name: "discuss", about: discussWords(lang).about, command: DISCUSS_COMMAND }] : [];
}

type Shown = { getView(): { bots: BotView[]; chat: { botId: string } | null; settings?: { effectiveLanguage?: string | null } | null }; select(botId: string): Promise<void> | void };
type Asks = Pick<Client, "request">;

const making = new Set<string>();

/**
 * A command the chat page asks for (`runCommand`): /discuss picked in the / menu runs `runDiscuss` in the chat that is shown. True when it
 * was /discuss (handled, even with no chat shown); false for anything else, which the caller goes on with.
 */
export function runIfDiscuss(via: unknown, id: unknown, chatBotId: string | undefined, client: Asks, store: Shown, onError: (failure: unknown) => void): boolean {
  if (!isDiscussPick(via, id)) return false;
  if (chatBotId) void runDiscuss(client, store, chatBotId, onError);
  return true;
}

/**
 * "/discuss" picked in `botId`'s chat: ask for a room under it, then show the room. The project-bot test is made here again (the menu
 * row may be stale), a second pick while one is being made does nothing, and you are not pulled out of a chat you moved on to.
 */
export async function runDiscuss(client: Asks, store: Shown, botId: string, onError: (failure: unknown) => void): Promise<void> {
  const bot = store.getView().bots.find((candidate) => candidate.id === botId);
  if (!bot || !canDiscuss(bot) || making.has(botId)) return;
  making.add(botId);
  try {
    const made = await client.request({ type: "subbot.discuss", botId });
    if (store.getView().chat?.botId === botId) await store.select(made.subBotId);
  } catch (failure) {
    onError(failure);
  } finally {
    making.delete(botId);
  }
}

/**
 * "Close sub bot" confirmed: its agents go back to their host, then its project bot's chat is shown again. For a room `deleteFiles` is
 * the dialog's choice (the core deletes its scratch files after closing, its chat archive stays); for any other sub bot it is not sent.
 * `onNotice` hears when some of a room's files could not be deleted (the room is closed all the same).
 */
export async function closeSubBotRoom(client: Asks, store: Shown, target: Pick<BotView, "id" | "ephemeral">, deleteFiles: boolean | undefined,
  { onError, onNotice }: { onError: (failure: unknown) => void; onNotice: (text: string) => void }, lang?: string | null): Promise<void> {
  const shown = store.getView().chat?.botId === target.id;
  try {
    const result = await client.request({ type: "subbot.close", botId: target.id, ...(target.ephemeral ? { deleteFiles: deleteFiles === true } : {}) });
    if (target.ephemeral && result.filesDeleted === false) onNotice(discussWords(lang).notDeleted);
    if (shown || store.getView().chat?.botId === target.id) await store.select(result.parentBotId);
  } catch (failure) {
    onError(failure);
  }
}

/** What the close dialog is given for the bot being closed: a room asks keep-or-delete in the page's language; `confirm` hears `deleteFiles`. */
export function closeDialogProps(target: Pick<BotView, "name" | "ephemeral">, lang: string | null | undefined, cancel: () => void, confirm: (deleteFiles?: boolean) => void) {
  return { name: target.name, ephemeral: target.ephemeral === true, lang: lang ?? null, onCancel: cancel, onConfirm: confirm };
}

/**
 * The dialog's confirm in the app page: the dialog goes, the old error is cleared, then `closeSubBotRoom`; a refusal goes to `fail`, and
 * the "some files could not be deleted" notice, in the page's language, goes where the errors go (`setError`).
 */
export function confirmClose(target: Pick<BotView, "id" | "ephemeral">, deleteFiles: boolean | undefined,
  env: { client: Asks; store: Shown; fail: (failure: unknown) => void; setError: (text: string | null) => void; closeDialog: () => void }): Promise<void> {
  env.closeDialog();
  env.setError(null);
  return closeSubBotRoom(env.client, env.store, target, deleteFiles, { onError: env.fail, onNotice: env.setError }, env.store.getView().settings?.effectiveLanguage);
}
