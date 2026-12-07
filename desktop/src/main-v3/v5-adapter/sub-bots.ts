// v3's discussion and worker menus use the normal command contracts. Only this adapter posts sub-bot operations.
import { createHash } from "node:crypto";
import { z } from "zod";
import { type Command, type ResultOf, type SubagentRowView } from "../../contract";
import { pilotComposerEngines, pilotId, type PilotInput, type PilotSnapshot, type PilotProject } from "../../contract/pilot";
import { botName } from "../../core/projects";
import { errorText } from "../../core/error-text";
import { parseReply } from "../../core/reply";
import { fail, isAnswer, ok, SQLITE_UNSAFE, statusError, trackOr, type Answer } from "./answer";
import type { CommandHost } from "./commands";
import type { BotTrack, SyncHost } from "./sync";
import { type HeadEngine } from "./views";

type Host = Pick<CommandHost, "track" | "tracks" | "post" | "newId" | "refresh" | "refreshList" | "store" | "sync">;
type SubBotCommand = Extract<Command, { type: "subbot.discuss" | "subbot.close" | "agent.targets" | "agent.move" | "agent.group" }>;

const created = z.object({ id: pilotId, created: z.boolean() });
const closed = z.object({ closed: z.literal(true), parentBotId: pilotId, returned: z.int().nonnegative(), stopped: z.int().nonnegative() });
const engine = z.enum(pilotComposerEngines);
type Create = Omit<Extract<PilotInput, { type: "subBotCreate" }>, "type" | "id">;

async function open(parent: BotTrack, input: Create, host: Host): Promise<Answer> {
  const name = botName(input.name);
  if (!name || SQLITE_UNSAFE.test(name)) return fail("bad_request", "Give the sub bot a valid name.");
  if (input.task && (input.task.length > 8192 || SQLITE_UNSAFE.test(input.task))) {
    return fail("bad_request", "The sub bot's task is too long or contains an invalid character.");
  }
  const result = await host.post({ type: "subBotCreate", id: parent.botId, ...input, name });
  if (!result.ok) return result.status === 409
    ? fail("conflict", "The project folder, engine or selected workers are no longer available.")
    : statusError(result.status, "Creating a sub bot");
  const parsed = created.safeParse(result.value);
  if (!parsed.success || parsed.data.id !== input.childId) return fail("internal", "Core v5 returned an invalid sub bot.");
  if (host.track(parent.botId) !== parent) return fail("core_unavailable", "The project went away while creating a sub bot.");
  await host.refreshList();
  if (host.track(parent.botId) !== parent || !host.track(parsed.data.id)) {
    return fail("core_unavailable", "The sub bot was saved, but its project list could not be refreshed.");
  }
  if (input.workerIds?.length) await host.refresh(parent.botId);
  if (host.track(parent.botId) !== parent) return fail("core_unavailable", "The project went away while refreshing.");
  return ok(parsed.data.id);
}

async function close(track: BotTrack, deleteFiles: boolean | undefined, host: Host): Promise<Answer> {
  const parentId = track.project.parentId;
  if (!parentId) return fail("bad_request", "Only a sub bot can be closed.");
  const parent = host.track(parentId);
  if (!parent) return fail("not_found", "The parent bot is unavailable.");
  if (deleteFiles && track.project.subBotKind !== "discussion") {
    return fail("bad_request", "Only a discussion room can have scratch files deleted.");
  }
  const result = await host.post({ type: "subBotClose", id: track.botId });
  if (!result.ok) return result.status === 409
    ? fail("conflict", "Stop the sub bot's own turn, workers and active routines before closing it.")
    : statusError(result.status, "Closing a sub bot");
  const parsed = closed.safeParse(result.value);
  if (!parsed.success || parsed.data.parentBotId !== parentId) return fail("internal", "Core v5 returned an invalid parent bot.");
  if (host.track(parentId) !== parent) return fail("core_unavailable", "The parent went away while closing the sub bot.");
  await host.refreshList();
  if (host.track(parentId) !== parent) return fail("core_unavailable", "The parent went away while refreshing.");
  await host.refresh(parentId);
  if (host.track(parentId) !== parent) return fail("core_unavailable", "The parent went away while refreshing.");
  return ok({ ...parsed.data, ...(deleteFiles && { filesDeleted: false }) } satisfies ResultOf<"subbot.close">);
}

export async function subBotCommand(cmd: SubBotCommand, host: Host): Promise<Answer> {
  const parent = trackOr(cmd.botId, host);
  if (isAnswer(parent)) return parent;
  if (cmd.type === "subbot.close") return close(parent, cmd.deleteFiles, host);
  const ownEngine = host.store.primaryOf(parent.botId);
  const selection = { ...(ownEngine.chosen && { engine: ownEngine.engine }) };
  if (cmd.type === "subbot.discuss") {
    const result = await open(parent, { childId: `sub-${host.newId()}`, kind: "discussion", name: "Discuss", ...selection }, host);
    return result.ok ? ok({ subBotId: result.result } as ResultOf<"subbot.discuss">) : result;
  }
  if (cmd.type === "agent.targets") {
    const worker = parent.workers.get(cmd.subagentId);
    if (!worker) return fail("not_found", "No such worker in this bot.");
    return ok({
      engine: worker.engine ?? parent.heads[0] ?? "claude",
      targets: [{
        kind: "newSubBot", botId: null, name: "New sub bot…", folder: parent.project.cwd ?? "",
        sameFolder: true, disabled: worker.status === "running" && !parent.project.parentId ? null : "Move a running worker from its project.",
        mode: "owner",
      }],
    } satisfies ResultOf<"agent.targets">);
  }
  if (cmd.type === "agent.move" && cmd.to.kind !== "newSubBot") {
    return fail("forbidden", "Select New sub bot to move a worker on Core v5.");
  }
  const workerIds = [...new Set(cmd.type === "agent.move" ? [cmd.subagentId] : cmd.subagentIds)];
  const target = cmd.type === "agent.move" ? cmd.to : cmd;
  if (!("name" in target)) return fail("bad_request", "Give the sub bot a name.");
  const task = ("note" in target ? target.note : undefined)?.trim();
  const result = await open(parent, {
    childId: `sub-${host.newId()}`, kind: "chat", name: target.name, workerIds, ...selection, ...(task && { task }),
  }, host);
  if (!result.ok) return result;
  return cmd.type === "agent.move"
    ? ok({ ownerBotId: result.result, agentId: cmd.subagentId, mode: "owner" } as ResultOf<"agent.move">)
    : ok({ ownerBotId: result.result, agentIds: workerIds } as ResultOf<"agent.group">);
}

type Reply = NonNullable<PilotSnapshot["subBotReplies"]>[number];
const claimed = z.object({ claimed: z.boolean() });

/** The daemon claims a finalized coordinator reply once across window restarts. */
async function applySubBotTags(message: Reply, parent: BotTrack, host: Host): Promise<void> {
  if (!message.coordinatorMessageId || host.track(parent.botId) !== parent) return;
  const receipt = await host.post({ type: "subBotReplyClaim", id: parent.botId, messageId: message.id });
  if (!receipt.ok || !claimed.safeParse(receipt.value).data?.claimed) return;
  const tags = parseReply(message.text, []).requests.filter((tag) => tag.kind === "subBot" || tag.kind === "removeSubBot");
  for (const [index, tag] of tags.entries()) {
    if (host.track(parent.botId) !== parent) return;
    const target = tag.kind === "removeSubBot" && [...host.tracks()].find((child) =>
      child.project.parentId === parent.botId && child.project.subBotKind === "chat" &&
      child.project.name.toLowerCase() === tag.name.toLowerCase());
    const current = host.store.primaryOf(parent.botId);
    const chosen = tag.kind === "subBot" && tag.engine ? engine.safeParse(tag.engine) : undefined;
    const selection = chosen?.success ? { engine: chosen.data } : current.chosen ? { engine: current.engine } : {};
    const id = createHash("sha256").update(JSON.stringify([parent.botId, message.id, index])).digest("hex").slice(0, 48);
    const result = tag.kind === "removeSubBot"
      ? target ? await close(target, false, host) : fail("not_found", "No matching chat sub bot.")
      : await open(parent, {
        childId: `sub-${id}`, kind: "chat", name: tag.name, ...selection,
        workerIds: [...new Set([tag.subagent, ...(tag.subagents ?? [])].filter(Boolean))],
        ...(tag.note.trim() && { task: tag.note.trim() }),
      }, host);
    if (host.track(parent.botId) !== parent) return;
    host.sync.emit({ type: "message.added", botId: parent.botId, message: {
      id: `sub-notice-${id}`, role: "notice", time: host.sync.now(),
      text: result.ok ? (tag.kind === "subBot" ? `Opened sub bot “${tag.name}”.` : `Closed sub bot “${tag.name}”.`)
        : `Sub bot “${tag.name}” — ${result.error.message}`,
    } });
  }
}

export function childRow(child: BotTrack): SubagentRowView {
  return {
    id: child.botId, subBot: child.botId, title: botName(child.project.name) || child.botId, head: child.heads[0] ?? null,
    status: child.project.subBotKind === "workflow" ? "completed" : "running", startedAt: 0, endedAt: null,
    unsettledAt: null, settled: false, prompt: "",
  };
}

export function subBotHead(project: PilotProject, chosen: { engine: HeadEngine; chosen: boolean }): HeadEngine {
  const saved = engine.safeParse(project.coordinatorEngine);
  return chosen.chosen || !saved.success ? chosen.engine : saved.data;
}

export function tellChildren(tracks: ReadonlyMap<string, BotTrack>, sync: SyncHost, served: boolean): void {
  for (const parent of tracks.values()) parent.childRows = [];
  for (const child of tracks.values()) {
    const parent = child.project.parentId && tracks.get(child.project.parentId);
    if (parent) parent.childRows.push(childRow(child));
  }
  if (served) for (const parent of tracks.values()) parent.tellRow(sync);
}

export class SubBotRequests {
  private readonly commands = new Map<string, Promise<Answer>>();
  private readonly replies = new WeakMap<BotTrack, Promise<void>>();

  once(cmd: Command, generation: number, run: () => Promise<Answer>): Promise<Answer> {
    if (cmd.type !== "subbot.discuss" && cmd.type !== "agent.move" && cmd.type !== "agent.group") return run();
    const key = JSON.stringify([generation, cmd]);
    const pending = this.commands.get(key);
    if (pending) return pending;
    const answer = run().finally(() => this.commands.delete(key));
    this.commands.set(key, answer);
    return answer;
  }

  apply(snapshot: PilotSnapshot, parent: BotTrack, host: Host, audit: (message: string) => void): void {
    const replies = snapshot.subBotReplies;
    if (!replies?.length || parent.project.parentId || (parent.project.role ?? "project") !== "project") return;
    const last = this.replies.get(parent) ?? Promise.resolve();
    const next = last.then(async () => {
      for (const reply of replies) await applySubBotTags(reply, parent, host);
    }).catch((error: unknown) => audit(`Core v5 sub-bot request failed: ${errorText(error)}`));
    this.replies.set(parent, next);
  }
}
