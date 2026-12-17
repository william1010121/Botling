// M7-S63: `CoreSubBots` cut out of `Core` (core/server.ts). Child chats: a hidden chat under a project bot, in its folder (a /discuss room,
// a plugin tab's bot, a plugin's `bots.create({ parent })`). Making one, a /discuss room, and closing one. The sub-bot feature itself (the
// <sub-bot> tag, moving workers into a new sub bot, progress files) was removed on 2026-12-18; the names `subbot.close` / `subbot.discuss`
// stay on the wire. Same convention as `CoreWatch` (core/server/watch.ts, in its header): what it borrows from `Core` is the narrow
// `SubBotsHost` below, used as `this.host.x`.
import { appNote } from "../prompt-arch/notes";
import type { Core } from "../server";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { botName, folderURLText, saveProjectRow } from "../projects";
import { ContractError, type ResultOf } from "../../contract";
import { childChatClosedNotice } from "../agent-relay";
import { type Engine } from "../heads";
import { projectProfile, type BotProfile } from "../store/workspace";
import { DISCUSSION_NAME, DISCUSSION_TEXT, deleteDiscussionFiles } from "../discussion";

/** What `CoreSubBots` borrows from `Core`: exactly these members (`Core` passes itself; the type is the narrow interface). */
export type SubBotsHost = Readonly<Pick<Core,
  | "agentBotName"
  | "agents"
  | "attach"
  | "bots"
  | "checkBot"
  | "log"
  | "maintainerId"
  | "moveOwners"
  | "options"
  | "profiles"
  | "removeBot"
  | "removed"
  | "seedEngineDefaults"
  | "singleEngine"
  | "writeInstructions"
>>;

export class CoreSubBots {
  constructor(private readonly host: SubBotsHost) {}

  /**
   * `subbot.close`: a child chat is closed. The agents it owns (a worker moved to it) go back to the bot that runs them (or, when that bot
   * is gone, are only listed as stopped), the ones it runs itself are stopped, then it is removed. Its project bot's chat says which went
   * where; a /discuss room closes silently.
   */
  async closeSubBot(id: string, options: { deleteFiles?: boolean } = {}): Promise<ResultOf<"subbot.close">> {
    this.host.checkBot(id);
    const profile = this.host.profiles.find((candidate) => candidate.id === id);
    if (!profile || this.host.removed.has(id)) throw new ContractError("not_found", "No such bot.");
    if (!profile.parent) throw new ContractError("bad_request", "Only a child chat (a /discuss room, a plugin's chat) can be closed.");
    // Deleting files is for a /discuss room only; refused before anything is closed (another child chat's files are its project's work).
    if (options.deleteFiles && !profile.ephemeral) throw new ContractError("bad_request", "Only a discussion room can have its files deleted.");
    const parentId = profile.parent;
    const returned: { title: string; to: string }[] = [];
    const stopped: { title: string; why: string }[] = [];
    for (const record of this.host.agents.movedIn(id)) {
      const title = record.summary.description || "Agent";
      const host = this.host.removed.has(record.host.botId) ? undefined : this.host.bots.get(record.host.botId);
      if (!host || record.state === "lost") { stopped.push({ title, why: "the bot that ran it is gone" }); continue; }
      try { await this.host.moveOwners([record], { kind: "back" }, {}); returned.push({ title, to: this.host.agentBotName(record.host.botId) }); }
      catch (error) {
        // It cannot go back now (its report is being handed over this very moment): stopped instead, never left without an owner.
        await host.workers.commandWorker(record.nativeId, { kind: "stop" }).catch(() => undefined);
        stopped.push({ title, why: `it could not go back: ${(error as Error).message}` });
      }
    }
    const sub = this.host.bots.get(id);
    for (const record of this.host.agents.all.filter((candidate) => candidate.host.botId === id && candidate.state === "running")) {
      const stoppedNow = await sub?.workers.commandWorker(record.nativeId, { kind: "stop" }).catch(() => null);
      if (stoppedNow?.ok) stopped.push({ title: record.summary.description || "Agent", why: "it ran on this chat" });
    }
    await this.host.removeBot(id, { quiet: true });
    const parent = this.host.removed.has(parentId) ? undefined : this.host.bots.get(parentId);
    // Discussion rooms close silently.
    if (!profile.ephemeral) {
      const words = childChatClosedNotice({ name: profile.name, returned, stopped });
      parent?.appNotice(words, undefined, undefined, { sourceID: id });
      parent?.queueNote(appNote(words));
    }
    parent?.refresh();
    const result = { closed: true, parentBotId: parentId, returned: returned.length, stopped: stopped.length };
    if (!options.deleteFiles) return result;
    const filesDeleted = deleteDiscussionFiles(profile.folder, id);
    if (!filesDeleted) this.host.log(`discussion ${profile.name}: some of its files could not be deleted`);
    return { ...result, filesDeleted };
  }

  /**
   * /discuss (`subbot.discuss`): a throw-away child chat under the project bot `botId`, on its engine, with no first message and no word to
   * the project bot (it is left out of its @ names and its idle tidy). Refused for the main bot, Maintainer and a child chat.
   */
  discussSubBot(botId: string): ResultOf<"subbot.discuss"> {
    this.host.checkBot(botId);
    const profile = this.host.profiles.find((candidate) => candidate.id === botId);
    const parent = this.host.bots.get(botId);
    if (!profile || !parent || this.host.removed.has(botId)) throw new ContractError("not_found", "No such bot.");
    if (profile.role === "main" || profile.id === this.host.maintainerId) throw new ContractError("forbidden", "A discussion room belongs to a project bot, not the main bot or Maintainer.");
    if (profile.parent) throw new ContractError("bad_request", "A child chat cannot have a discussion room; ask in its project bot.");
    // Only a project (role "manager"): a bot of its own is not one. Its folder must be there: `makeSubBot` would make it again.
    if (profile.role !== "manager") throw new ContractError("bad_request", "A discussion room belongs to a project bot, not a bot of its own.");
    if (profile.problem) throw new ContractError("conflict", `This project cannot start a discussion: ${profile.problem}`);
    const subId = this.makeSubBot(profile, DISCUSSION_NAME, DISCUSSION_TEXT, parent.engine, { instructions: DISCUSSION_TEXT, ephemeral: true });
    this.host.log(`discussion room made under ${profile.name}`);
    return { subBotId: subId };
  }

  /** Makes a hidden child chat: a Bot of its own (head, chat.json, subagents.json) under `parent`, in the same folder, no worktree. */
  makeSubBot(parent: BotProfile, rawName: string, job: string, engine?: Engine,
    extras: { plugin?: string; delegation?: "onRequest"; instructions?: string; ephemeral?: boolean;
      tab?: BotProfile["tab"] } = {}): string {
    const taken = new Set(this.host.profiles.filter((profile) => profile.parent === parent.id).map((profile) => profile.name.toLowerCase()));
    let name = botName(rawName) || "Chat";
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${botName(rawName) || "Chat"} ${n}`;
    const id = randomUUID().toUpperCase();
    mkdirSync(join(parent.folder, ".bot", "sub-bots", id), { recursive: true });
    this.host.seedEngineDefaults(id);
    // An engine given (a /discuss room: its project bot's; a plugin chat that works by itself: Claude) is its single head.
    if (engine) this.host.singleEngine(id, engine);
    const instructionsFile = this.host.writeInstructions(parent.folder, id, true, extras.instructions);
    const row = { id, name, folder: parent.folder, avatar: parent.avatar, job, parent: parent.id, createdAt: Date.now(),
      ...(extras.plugin ? { plugin: extras.plugin } : {}), ...(extras.delegation ? { delegation: extras.delegation } : {}), ...(instructionsFile ? { instructionsFile } : {}), ...(extras.ephemeral ? { ephemeral: true } : {}),
      ...(extras.tab ? { tab: extras.tab } : {}) };
    saveProjectRow(this.host.options.dataDir, row);
    this.host.attach(projectProfile(this.host.options.dataDir, { ...row, folder: folderURLText(parent.folder) }));
    // The project bot's subagent list gains the row.
    this.host.bots.get(parent.id)?.refresh();
    return id;
  }
}
