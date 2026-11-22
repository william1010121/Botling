// Bots answering in chats that are not their own (1.x's CallIn.swift, BotMentions.swift and the
// running half of GroupChat.swift): the turns, one at a time per chat, each from the guest's own
// session; its line in the chat under its own name; your pick or words on its line go back to it.
// The strings are groups.ts's (checked against the Swift app's).
import { callInNameCorrected, callInNotAnswered, callInQueued, callInStillAnswering } from "./prompt-arch/notes";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Bot, GuestAnswer } from "./bot";
import { writeFileAtomic } from "./durable/atomic";
import {
  GROUP_TIMING, botAnswerNote, botFollowUpNote, botFollowUpMissedNote, botUnansweredNote, botCallInPrompt, botCallInWorkNote, callInWorkNote, botMentionCandidates, callInNote, callInPrompt, firstLineOf, heardSinceLastTurn,
  isPass, mentionBody, mentioned, quoteName, transcriptBefore, type Member,
} from "./groups";
import { botName } from "./projects";
import { parseReply, type BotRequest } from "./reply";
import { specTrace } from "./spec-trace";
import { newId, toSwiftDate, type ChatRecord } from "./store/records";

/** A delivered bot @ (`BotMentionRecord`), kept so the same reply is not delivered again. */
export interface BotMentionRecord { message: string; sender: string; recipient: string; body: string; date: string }

/**
 * bot-mentions.json (`BotMentionLog`): the bot @s delivered, newest last, at most 500; written before the
 * call-in starts, so a crash can lose a delivery but never repeat one. An unreadable file is never
 * overwritten: nothing is delivered until it reads again. Dates are ISO 8601, as 1.x writes this file.
 */
export class BotMentionLog {
  static readonly kept = 500;
  records: BotMentionRecord[] = [];
  private unreadable = false;

  constructor(readonly file: string) {
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { return; }
    try {
      const value = JSON.parse(text);
      if (!Array.isArray(value)) throw new Error("not a list");
      this.records = value.filter((entry): entry is BotMentionRecord => !!entry && typeof entry.message === "string" && typeof entry.sender === "string" && typeof entry.recipient === "string" && typeof entry.body === "string" && typeof entry.date === "string");
    } catch {
      this.unreadable = true;
    }
  }

  add(record: BotMentionRecord) {
    if (this.unreadable) throw new Error("bot-mentions.json could not be read");
    const next = [...this.records, record].slice(-BotMentionLog.kept);
    writeFileAtomic(this.file, JSON.stringify(next.map((entry) => ({ ...entry, date: entry.date.replace(/\.\d{3}Z$/, "Z") }))));
    this.records = next;
  }
}

/** A bot owned by a peer server in the cluster (M5-02a). */
export type RemoteMember = Member & { server: string; serverName: string };

/** Inputs for a cross-server call-in turn (M5-02c). */
export interface RemoteTurnRequest {
  member: RemoteMember;
  host: { botId: string; name: string };
  transcript: readonly ChatRecord[];
  newest: string | null;
  ask: string | null;
  asked: string;
  by: "user" | "bot";
  depth: number;
  /** Names the chat's speakers for the transcript lines (a bot's own name, a removed bot). */
  speakerName: (id: string) => string | null;
  onBegin?: () => void;
}

/** A remote guest's answer that came late (M5-03a): the host chat, who answered, the cleaned reply. */
export interface LateAnswer {
  /** The call-in (fu-callin-outbox): with it the notice and the line are posted once, however often this is called (a crash
   * after the post and before the host's outbox row was deleted calls it again). Absent: no such guard. */
  callId?: string;
  chatId: string;
  member: Member;
  answer: Extract<GuestAnswer, { kind: "reply" }>;
}

const isRemoteMember = (member: Member): member is RemoteMember => "server" in member && typeof (member as RemoteMember).server === "string";

export interface ConversationsDeps {
  dataDir: string;
  /** Everyone who can answer outside their own chat, in turn order: the main bot, projects and bots, Maintainer (`everyMember`). */
  members: () => Member[];
  /** Peer bots owned by other servers, listed after local members (Botling 3 only). */
  remoteMembers?: () => RemoteMember[];
  /** Runs a cross-server call-in turn on the guest's owner (Botling 3 M5-02c). */
  remoteTurn?: (call: RemoteTurnRequest) => Promise<GuestAnswer>;
  /** Sub bots, each under its project bot: callable with @ in that bot's chat only (null: none). */
  subBots?: () => (Member & { parent: string })[];
  bot: (id: string) => Bot | null;
  mainBotId: string;
  /** A guest's line was posted: plugins' bots.onReply hear it as that bot's reply. */
  replied?: (bot: Bot, line: ChatRecord) => void;
  /** Plugins' afterReply hooks for a bot's reply (null: none). */
  replyFilter: (bot: Bot) => ((text: string) => Promise<string>) | null;
  /** Acts on the tags in a guest's reply, as from its own chat. */
  handle: (bot: Bot, requests: BotRequest[]) => void;
  /** After the main bot's turn: what it wrote into inboxes goes out (`deliverInboxes`). */
  afterMainTurn: () => void;
  /** A bot's row changed with the call-ins: who answers or waits in its chat, or whether it answers in another. */
  speaking: (botId: string) => void;
  refreshWaiting: () => void;
  /** What a bot is told of components your words name with / (`components.mentionNote(for:)`). */
  mentionNote?: (text: string) => string | null;
  log: (line: string) => void;
  timing?: typeof GROUP_TIMING;
}

/**
 * A bot @ (`BotMention`): the reply that did it, whom it named, the words for it. `receipt`: the chat gets "Sent to @Name."
 * when the callee's turn begins (not when the name was written short: that @ already has its own "Sent to … (written as …)").
 */
interface BotMention { message: string; recipient: string; body: string; depth?: number; receipt?: boolean }

/** A call-in not answered yet: whom, since when (ms), the words a bot's @ gave it, and whether its turn has come. */
interface PendingCallIn { member: Member; since: number; body: string | null; state: "queued" | "answering" }
/** What a call-in carrying a card's answer is told (`answerCallIn`): its turn began, the bot is busy, or it never will. */
export interface CallInDelivery { began(): void; busy(): void; failed(): void }

/** `HH:mm` in local time, as the chat shows it. */
const clock = (ms: number) => { const date = new Date(ms); return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`; };

/** How many bot-to-bot hops one user line may start: the asker's follow-up reply may still @ once more, no further. */
const MAX_FOLLOW_DEPTH = 2;

/** How many bot names a refused @ lists for the bot to choose from (more: only how many). */
const LISTED_NAMES = 8;
/** How many names the note for an @ that matches no bot lists (more: only how many more): the bot has no @ menu, so it needs them all. */
const LISTED_ALL_NAMES = 80;
/** "@a, @b": the names a refused @ offers, at most `cap` of them; a peer's name as one clean line (L-004). */
const listNames = (members: Member[], cap = LISTED_NAMES) => {
  const names = members.map((member) => `@${isRemoteMember(member) ? botName(member.name) : member.name}`);
  return names.length <= cap ? names.join(", ") : `${names.slice(0, cap).join(", ")} and ${names.length - cap} more`;
};
/** A name with the separators (space - _ . /) left out, in lower case: "Life Bot", "life-bot" and "LifeBot" all give "lifebot". */
const bare = (name: string) => name.toLowerCase().replace(/[-_ /.]+/g, "");

export class Conversations {
  readonly mentionLog: BotMentionLog;
  /** Who answers in a chat right now (`callInSpeakers`, `groupSpeakers`), by the chat's id. */
  readonly speakers = new Map<string, string>();
  private queues = new Map<string, Promise<void>>();
  /** Call-ins started and not answered yet, by the chat's id, in turn order. */
  private pending = new Map<string, PendingCallIn[]>();

  constructor(private readonly deps: ConversationsDeps) {
    this.mentionLog = new BotMentionLog(join(deps.dataDir, "bot-mentions.json"));
  }

  /** How long a guest waits for a busy bot and may take (`groupTiming`). */
  get groupTiming() { return this.deps.timing ?? GROUP_TIMING; }
  private get timing() { return this.groupTiming; }

  /** Everyone who can answer outside their own chat, in turn order (`everyMember`). */
  members(): Member[] { return this.deps.members(); }

  private remoteMembers(): RemoteMember[] {
    const localIds = new Set(this.deps.members().map((member) => member.id));
    return (this.deps.remoteMembers?.() ?? []).filter((member) => !localIds.has(member.id));
  }

  /** Components `text` names with / (`components.mentionNote(for:)`). */
  mentionNote = (text: string): string | null => this.deps.mentionNote?.(text) ?? null;

  /** Who a member id is (`speakerName(for:)`). */
  speakerName = (id: string): string | null => [...this.deps.members(), ...(this.deps.subBots?.() ?? []), ...this.remoteMembers()].find((member) => member.id === id)?.name ?? null;

  /** The call-ins in `chatId` not answered yet: who, and whether answering or waiting their turn. */
  callIns(chatId: string): { id: string; state: "queued" | "answering" }[] {
    return (this.pending.get(chatId) ?? []).map((entry) => ({ id: entry.member.id, state: entry.state }));
  }

  /** The chat `botId` is answering a call-in in now (null: none). */
  answeringIn(botId: string): string | null {
    for (const [chatId, entries] of this.pending) if (entries.some((entry) => entry.state === "answering" && entry.member.id === botId)) return chatId;
    return null;
  }

  /** For the chat's own bot, with its next turn: its @s still being answered or waiting (status only). */
  callInStatus(chatId: string): string | null {
    const lines = (this.pending.get(chatId) ?? []).filter((entry) => entry.body !== null).map((entry) => entry.state === "answering"
      ? callInStillAnswering(quoteName(entry.member.name), clock(entry.since))
      : callInQueued(quoteName(entry.member.name), clock(entry.since)));
    // The @s that failed since its last turn (or went to a bot under a close name): told once, so it can say so to the user.
    lines.push(...(this.failures.get(chatId) ?? []));
    this.failures.delete(chatId);
    return lines.length ? lines.join("\n") : null;
  }

  /** Per chat, what its own bot is told with its next turn about @s that were not delivered or not answered, or went to a close name. */
  private failures = new Map<string, string[]>();

  /** An @ of `chat`'s own bot failed: the chat gets the notice (`words`), and the bot itself is told too, so it can tell the user. */
  private failed(chat: Bot, words: string) {
    chat.appNotice(words);
    this.tell(chat.id, callInNotAnswered(words));
  }

  /** A line for `chatId`'s own bot with its next turn (callInStatus), the latest 5 kept. */
  private tell(chatId: string, line: string) {
    const lines = this.failures.get(chatId) ?? [];
    this.failures.set(chatId, [...lines.slice(-4), line]);
  }

  /** A spec trace line (spec/models/callin) in `chatId`, with what its pending list shows then. */
  private trace(action: string, chatId: string, state: Record<string, unknown>) {
    specTrace("callin", action, { chat: chatId, ...state, pending: this.callIns(chatId) });
  }

  private settle(chatId: string, entry: PendingCallIn) {
    const entries = this.pending.get(chatId) ?? [];
    if (!entries.includes(entry)) return;
    const left = entries.filter((other) => other !== entry);
    if (left.length) this.pending.set(chatId, left); else this.pending.delete(chatId);
    this.deps.speaking(chatId);
  }

  /** `chatId`'s own sub bots. */
  private subBotsOf(chatId: string): Member[] {
    return (this.deps.subBots?.() ?? []).filter((sub) => sub.parent === chatId).map(({ id, name }) => ({ id, name }));
  }

  /**
   * The sub bots `chatId` reaches by their name alone: a project bot's own sub bots, and, for a sub bot, its siblings
   * (the other sub bots of its project bot). Never the sub bots of another project bot.
   */
  private kinOf(chatId: string): Member[] {
    const subs = this.deps.subBots?.() ?? [];
    const self = subs.find((sub) => sub.id === chatId);
    if (!self) return this.subBotsOf(chatId);
    return subs.filter((sub) => sub.parent === self.parent && sub.id !== chatId).map(({ id, name }) => ({ id, name }));
  }

  /**
   * The names a bot's @ can be written with, for `chatId`'s chat: every project bot by its name, every sub bot by
   * its full path ("Parent/Sub"), by its name alone the chat's own sub bots (a sub bot's siblings; and, to say they
   * are out of reach, other bots' sub bots), and peer bots by "@name (machine)" and "@name" after local members.
   */
  private mentionAliases(chatId: string): { member: Member; name: string; full: boolean; own: boolean; path: string; local: boolean }[] {
    const tops = this.deps.members();
    const own = this.kinOf(chatId);
    const aliases: { member: Member; name: string; full: boolean; own: boolean; path: string; local: boolean }[] = tops.map((member) => ({ member, name: member.name, full: true, own: true, path: member.name, local: true }));
    for (const sub of this.deps.subBots?.() ?? []) {
      const parent = tops.find((member) => member.id === sub.parent);
      const member = { id: sub.id, name: sub.name };
      const isOwn = own.some((candidate) => candidate.id === sub.id);
      const path = parent ? `${parent.name}/${sub.name}` : sub.name;
      if (parent) aliases.push({ member, name: path, full: true, own: isOwn, path, local: true });
      aliases.push({ member, name: sub.name, full: false, own: isOwn, path, local: true });
    }
    for (const remote of this.remoteMembers()) {
      const qualified = `${remote.name} (${remote.serverName})`;
      aliases.push({ member: remote, name: qualified, full: true, own: true, path: qualified, local: false });
      aliases.push({ member: remote, name: remote.name, full: true, own: true, path: qualified, local: false });
    }
    return aliases;
  }

  /**
   * Which bot a line starting with @ names in `chatId`'s chat: a full name ("Parent/Sub", "Name (machine)", or a
   * project bot's name) names that one bot; a sub bot's name alone names it while exactly one bot here has that name;
   * a local bot wins a clash with a peer bot of the same name. Longer names win.
   */
  private resolveMention(candidate: string, chatId: string):
    | { kind: "bot" | "elsewhere"; member: Member; written: string }
    | { kind: "ambiguous"; note: string }
    | { kind: "unknown" } {
    const aliases = this.mentionAliases(chatId).map((alias, index) => ({ ...alias, id: String(index) }));
    const first = mentioned(candidate, aliases)[0];
    if (!first || !candidate.toLowerCase().startsWith("@" + first.name.toLowerCase())) return { kind: "unknown" };
    const key = first.name.toLowerCase();
    const same = aliases.filter((alias) => alias.name.toLowerCase() === key);
    // The bots it can mean here: those with that full name, and the chat's own sub bots by their name alone.
    const reachable = same.filter((alias) => alias.full || alias.own);
    const localReachable = reachable.filter((alias) => alias.local);
    const pick = localReachable.length ? localReachable : reachable.length ? reachable : same;
    const distinct = [...new Map(pick.map((alias) => [alias.member.id, alias])).values()];
    if (distinct.length > 1) {
      const paths = [...new Set(distinct.map((alias) => alias.path))];
      const shown = paths.map((path) => `@${path}`).join(", ");
      const subPath = paths.find((path) => path.includes("/"));
      const note = paths.length < distinct.length
        ? `Not sent with @: ${distinct.length} bots are named "${first.name}" (${shown}) and @ cannot tell them apart; rename one.`
        : subPath
          ? `Not sent with @: ${distinct.length} bots are named "${first.name}" (${shown}); write the full name, @Parent/${first.name} (e.g. @${subPath}).`
          : `Not sent with @: ${distinct.length} bots are named "${first.name}" (${shown}); write the full name (e.g. @${paths[0]}).`;
      return { kind: "ambiguous", note };
    }
    const one = distinct[0]!;
    return { kind: reachable.length ? "bot" : "elsewhere", member: one.member, written: first.name };
  }

  /**
   * The bots this chat can call in whose name is close to `word`, an @ name no bot has exactly (a bot cannot see the
   * @ menu, so it may write "@gkey" for "gkey-release-candidate"): `word` (2 characters or more, any case) starts the
   * name, or is one of its parts split on - _ space / ., or is the whole name with those separators left out ("lifebot" for
   * "Life Bot"; a sub bot is matched by its name and by "Parent/Sub").
   * Only bots this chat can call in: another bot's sub bot is never close. No fuzzy matching.
   */
  private closeMentions(word: string, chatId: string): Member[] {
    const key = word.toLowerCase();
    if ([...key].length < 2) return [];
    const callable = this.callable(chatId);
    const joined = bare(key);
    const close = (name: string) => {
      const lower = name.toLowerCase();
      return lower.startsWith(key) || lower.split(/[-_ /.]+/).includes(key) || ([...joined].length >= 2 && bare(lower) === joined);
    };
    // A local bot wins a clash with a peer bot of the same name (resolveMention, calledIn): that peer is reached by "@Name (machine)" only.
    const localNames = new Set([...this.deps.members(), ...this.kinOf(chatId)].map((member) => member.name.toLowerCase()));
    const found = this.mentionAliases(chatId)
      .filter((alias) => (alias.full || alias.own) && close(alias.name))
      .flatMap((alias) => callable.filter((member) => member.id === alias.member.id && member.id !== chatId))
      .filter((member) => !isRemoteMember(member) || !localNames.has(member.name.toLowerCase()));
    return [...new Map(found.map((member) => [member.id, member])).values()];
  }

  /**
   * The bots that can be called into `chat` with @: everyone but its own bot, its own sub bots, and peer bots
   * (`callable(into:)`); for a sub bot's chat, the project bots (its parent too), its sibling sub bots and peer bots.
   */
  callable(chatId: string): Member[] {
    const members = this.deps.members();
    const remotes = this.remoteMembers().filter((member) => member.id !== chatId);
    if (members.some((member) => member.id === chatId)) return [...members.filter((member) => member.id !== chatId), ...this.subBotsOf(chatId), ...remotes];
    // A sub bot may call the project bots in (its parent too) and its sibling sub bots, never another bot's sub bots.
    return (this.deps.subBots?.() ?? []).some((sub) => sub.id === chatId) ? [...members, ...this.kinOf(chatId), ...remotes] : [];
  }

  /** The names the @ menu offers (the main bot and Maintainer), then every other bot (`callInView`). */
  mentionNames(chatId: string, offered: string[]): { names: string[]; allNames: string[] } {
    const callable = this.callable(chatId);
    const first = callable.filter((member) => offered.includes(member.id));
    const rest = callable.filter((member) => !offered.includes(member.id));
    return { names: first.map((member) => member.name), allNames: [...first, ...rest].map((member) => member.name) };
  }

  /** The bots your words call into `chat` (`calledIn`). */
  calledIn(text: string, chatId: string): Member[] {
    const callable = this.callable(chatId);
    if (!callable.length) return [];
    // Local names win a clash with a peer bot of the same bare name; @name (machine) still reaches the peer.
    const localNames = new Set([
      ...this.deps.members().map((member) => member.name.toLowerCase()),
      ...this.kinOf(chatId).map((member) => member.name.toLowerCase()),
    ]);
    const entries = callable
      .filter((member) => !isRemoteMember(member) || !localNames.has(member.name.toLowerCase()))
      .map((member) => ({ ...member, member }));
    // A sub bot may also be named by its full path, @Parent/Sub, and a peer bot by @Name (machine).
    const paths = this.mentionAliases(chatId)
      .filter((alias) => alias.full && callable.some((member) => member.id === alias.member.id))
      .filter((alias) => alias.local || !localNames.has(alias.name.toLowerCase()))
      .map((alias, index) => ({ id: `path:${index}`, name: alias.name, member: alias.member }));
    const named = mentioned(text, [...entries, ...paths]).map((entry) => entry.member);
    return [...new Map(named.map((member) => [member.id, member])).values()];
  }

  /** What goes to the chat's own bot, unseen, with your line: what guests said since, who else answers. */
  notes(chat: Bot, called: Member[], words = ""): string | null {
    const notes = [heardSinceLastTurn(chat.lines(), this.speakerName), callInNote(called), this.mentionNote(words)].filter((note): note is string => !!note);
    return notes.length ? notes.join("\n") : null;
  }

  /** A guest's line in a bot's own chat, a project bot's or a sub bot's (`isCalledIn`). */
  isCalledIn(record: ChatRecord, chatId: string): boolean {
    return record.role === "bot" && typeof record.sourceID === "string"
      && (this.deps.members().some((member) => member.id === chatId) || (this.deps.subBots?.() ?? []).some((sub) => sub.id === chatId));
  }

  /**
   * Your pick or words on a called-in bot's line go back to it (`answerCallIn`); false if it is gone. With `delivery`
   * (a card's answer that must reach it): the call-in does not wait for it to be free; it is told when the bot's turn
   * begins (`began`), that the bot is busy (`busy`: the answer goes another way), or that it never will (`failed`).
   */
  answerCallIn(chat: Bot, record: ChatRecord, text: string, delivery?: CallInDelivery): boolean {
    const member = this.callable(chat.id).find((candidate) => candidate.id === record.sourceID);
    if (!member) return false;
    this.startCallIn(chat, [member], null, text, undefined, delivery);
    return true;
  }

  /**
   * A reply of `chat`'s own bot (`receiveBotMention`): a line that starts with @ and another bot's name
   * calls that bot in with it — one bot per reply, once (bot-mentions.json); no cap per message of yours, a chain of
   * hand-backs ends at MAX_FOLLOW_DEPTH.
   */
  receiveBotMention(record: ChatRecord, chat: Bot) {
    if (record.role !== "bot" || typeof record.sourceID === "string") return;
    // The reply to a woken follow-up (the callee's answer handed back): its @ wakes others only below MAX_FOLLOW_DEPTH.
    const wake = this.followUps.get(chat.id);
    if (wake) this.followUps.delete(chat.id);
    const depth = wake && wake.until > Date.now() ? wake.depth : 0;
    const route = (to: string | null, body: string | null, outcome: string) => {
      // A project bot's chat or a sub bot's (spec/models/callin: every bot has a chat).
      if (this.deps.members().some((member) => member.id === chat.id) || (this.deps.subBots?.() ?? []).some((sub) => sub.id === chat.id)) this.trace("BotReply", chat.id, { to, body, msg: record.id, depth, outcome });
    };
    if (!record.text.includes("@")) { route(null, null, "none"); return; }
    const isSub = (this.deps.subBots?.() ?? []).some((sub) => sub.id === chat.id);
    if (!isSub && !this.deps.members().some((member) => member.id === chat.id)) return;
    const callable = this.callable(chat.id);
    const addressed: { member: Member; body: string; written?: string }[] = [];
    const unreachable: { id: string; name: string }[] = [];
    const unknown: string[] = [];
    const ambiguous: string[] = [];
    const several: string[] = [];
    for (const candidate of botMentionCandidates(record.text)) {
      const found = this.resolveMention(candidate, chat.id);
      if (found.kind === "unknown") {
        const word = /^@([^\s,，:：、]+)/u.exec(candidate)?.[1];
        if (!word) continue;
        // No bot has that name exactly: one close name here is meant; several are listed for the bot to choose.
        const close = this.closeMentions(word, chat.id);
        if (close.length === 1) addressed.push({ member: close[0]!, body: mentionBody(candidate, word), written: word });
        else if (close.length > 1) several.push(`Not sent to @${word}: no bot with that exact name. Close names this chat can call in: ${listNames(close)}. Write the full name.`);
        else unknown.push(word);
        continue;
      }
      if (found.kind === "ambiguous") { ambiguous.push(found.note); continue; }
      if (found.member.id === chat.id) continue;
      if (found.kind === "elsewhere" || !callable.some((member) => member.id === found.member.id)) { unreachable.push({ id: found.member.id, name: found.written }); continue; }
      addressed.push({ member: found.member, body: mentionBody(candidate, found.written) });
    }
    if (unreachable.length) {
      const names = [...new Set(unreachable.map((entry) => entry.name))];
      this.failed(chat, `Not sent to ${names.join(", ")} with @: ${names.length === 1 ? "it is" : "they are"} not a bot this chat can call in (another bot's sub bot answers only in that bot's chat).`);
    }
    if (unknown.length) {
      const names = [...new Set(unknown)].map((name) => `@${name}`);
      // A bot cannot see the @ menu: it is told the names it can write (all of them, up to LISTED_ALL_NAMES).
      const reach = callable.length === 0 ? " This chat can call in no bot."
        : ` Bots this chat can call in: ${listNames(callable, LISTED_ALL_NAMES)}. Write one's full name.`;
      this.failed(chat, `Not sent to ${names.join(", ")}: no bot with that name (a sub bot that was closed is gone).${reach}`);
    }
    for (const note of new Set(several)) this.failed(chat, note);
    // A name more than one bot has: nothing in this reply is sent, and the bot is told the full names to write.
    if (ambiguous.length) {
      for (const note of new Set(ambiguous)) this.failed(chat, note);
      route(null, null, "many");
      return;
    }
    const recipients = [...new Set(addressed.map((entry) => entry.member.id))];
    if (!recipients.length) { route(unreachable[0]?.id ?? null, null, unreachable.length ? "unreachable" : "none"); return; }
    if (recipients.length !== 1) {
      this.failed(chat, "Not sent with @: this reply names more than one bot at the start of a line. Name one bot per reply.");
      route(null, null, "many");
      return;
    }
    const recipient = addressed[0]!.member;
    const body = addressed.map((entry) => entry.body).filter(Boolean).join("\n");
    const log = this.mentionLog;
    // The same reply heard again: no new @.
    if (log.records.some((entry) => entry.message === record.id)) { route(recipient.id, body, "seen"); return; }
    if (depth >= MAX_FOLLOW_DEPTH) {
      this.failed(chat, `Not sent to ${recipient.name} with @: bots have already called each other in ${MAX_FOLLOW_DEPTH} times in a row from one message of yours.`);
      route(recipient.id, body, "dropped");
      return;
    }
    // Since the user's last line: the same words again are a retry.
    const lastUser = chat.lines().findLast((line) => line.role === "user");
    const since = lastUser ? new Date(Date.UTC(2001, 0, 1) + lastUser.date * 1000).getTime() : 0;
    const recent = log.records.filter((entry) => entry.sender === chat.id && Date.parse(entry.date) > since);
    if (recent.some((entry) => entry.recipient === recipient.id && entry.body === body)) {
      // Still to be answered: that answer covers this one too.
      if (!(this.pending.get(chat.id) ?? []).some((entry) => entry.member.id === recipient.id && entry.body === body)) {
        this.failed(chat, `Not sent to ${recipient.name} with @: it was already asked the same since your last message.`);
        route(recipient.id, body, "dropped");
      } else route(recipient.id, body, "merged");
      return;
    }
    try {
      log.add({ message: record.id, sender: chat.id, recipient: recipient.id, body, date: new Date().toISOString() });
    } catch (error) {
      this.failed(chat, `Not sent to ${recipient.name} with @: could not keep a record of it (${(error as Error).message}).`);
      route(recipient.id, body, "dropped");
      return;
    }
    // Written with a close name: the chat shows the bot it went to, and the bot learns its full name.
    const written = addressed.find((entry) => entry.written)?.written;
    if (written) {
      chat.appNotice(`Sent to @${recipient.name} (written as @${written}).`);
      this.tell(chat.id, callInNameCorrected(written, recipient.name));
    }
    this.startCallIn(chat, [recipient], record.id, null, { message: record.id, recipient: recipient.id, body, depth: depth + 1, receipt: !written });
    route(recipient.id, body, "queued");
  }

  /** Chats whose bot was just handed a callee's answer: the next reply there is that follow-up (depth, expiry). */
  private followUps = new Map<string, { depth: number; until: number }>();

  /** Queues the called bots' turns after any still running for this chat, so they never talk over each other (`startCallIn`). */
  startCallIn(chat: Bot, members: Member[], newest: string | null, ask: string | null, caller?: BotMention, delivery?: CallInDelivery) {
    const entries: PendingCallIn[] = members.map((member) => ({ member, since: Date.now(), body: caller?.body ?? null, state: "queued" }));
    this.pending.set(chat.id, [...(this.pending.get(chat.id) ?? []), ...entries]);
    this.deps.speaking(chat.id);
    this.enqueue(chat.id, async () => {
      try { await this.runCallIn(chat, entries, newest, ask, caller, delivery); } finally { for (const entry of entries) this.settle(chat.id, entry); }
    });
  }

  /** Runs `work` after what is queued for `key` (a chat). */
  enqueue(key: string, work: () => Promise<void>) {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.then(work).catch((error) => this.deps.log(`conversation ${key}: ${(error as Error).message}`));
    this.queues.set(key, next);
    void next.then(() => { if (this.queues.get(key) === next) this.queues.delete(key); });
  }

  private async runCallIn(chat: Bot, entries: PendingCallIn[], newest: string | null, ask: string | null, caller?: BotMention, delivery?: CallInDelivery) {
    const before = transcriptBefore(newest, chat.lines());
    const unheard: string[] = [];
    const host = this.speakerName(chat.id) ?? chat.profile.name;
    for (const entry of entries) {
      const member = entry.member;
      const bot = this.deps.bot(member.id);
      const remote = !bot && isRemoteMember(member) ? member : null;
      // Not answered (`why`): a bot that asked is handed a turn saying so, like an answer; otherwise told with the notice below.
      let began = false;
      // The ask reached the callee (its turn is starting): a card's delivery is told, and a bot's @ is acknowledged in the sender's
      // chat, once. A notice only: the sender's bot is not woken (the callee's answer wakes it, as before). Not for a bot on
      // another machine: there `onBegin` only means the ask was queued for it, not that its machine took it.
      const onBegin = () => {
        const first = !began;
        began = true;
        delivery?.began();
        if (first && caller?.receipt && !remote) chat.appNotice(`Sent to @${member.name}.`);
      };
      const notHeard = (action: "Start" | "GiveUp" | "NoAnswer", why: string) => {
        if (delivery && !began) delivery.failed();
        if (!this.wakeUnheard(chat, member.name, why, caller)) unheard.push(`${member.name} (${why})`);
        this.trace(action, chat.id, { to: member.id, outcome: "unheard", followUp: this.followUps.get(chat.id)?.depth ?? 0 });
      };
      if (!bot && !remote) { this.settle(chat.id, entry); notHeard("Start", "it is not running"); continue; }
      if (!this.callable(chat.id).some((candidate) => candidate.id === member.id)) { this.settle(chat.id, entry); notHeard("Start", "it can no longer be called into this chat"); continue; }
      if (remote && !this.deps.remoteTurn) { this.settle(chat.id, entry); notHeard("Start", "its machine cannot take call-ins yet"); continue; }
      entry.state = "answering";
      this.trace("Start", chat.id, { to: member.id, outcome: "answering" });
      this.speak(chat.id, member.id, member.id);
      const askedAt = toSwiftDate();
      const asked = ask ?? (caller ? `@${member.name} ${caller.body}` : (newest ? chat.lines().find((line) => line.id === newest)?.text : undefined) ?? "");
      let answer: GuestAnswer;
      try {
        if (remote) {
          answer = await this.deps.remoteTurn!({
            member: remote,
            host: { botId: chat.id, name: host },
            transcript: before,
            newest,
            ask,
            asked: asked || `@${member.name}`,
            by: caller ? "bot" : "user",
            depth: caller?.depth ?? 1,
            speakerName: this.speakerName,
            onBegin,
          });
        } else {
          const prompt = caller
            ? botCallInPrompt({ member, host, chat: chat.lines(), transcript: before, body: caller.body, speakerName: this.speakerName }) + "\n" + botCallInWorkNote()
            : callInPrompt({ member, host, chat: chat.lines(), transcript: before, newest, ask, speakerName: this.speakerName, mentionNote: (text) => this.mentionNote(text) }) + "\n" + callInWorkNote();
          // A card's answer does not wait for a busy bot: it goes into the bot's own chat instead (`delivery.busy`).
          answer = await bot!.groupTurn(prompt, delivery ? 0 : this.timing.busyNamed, this.timing.answerNamed, {
            callIn: chat.id, ...(caller ? { asked: caller.body } : { asked: asked || `@${member.name}`, by: "user" as const }), onBegin,
          });
        }
      } catch (error) {
        answer = { kind: "failed", why: (error as Error).message || "Its turn could not start." };
      } finally {
        // Answered or not, it is no longer pending (before the answer is handed back, which takes a turn).
        this.settle(chat.id, entry);
        this.speak(chat.id, null, member.id);
      }
      if (!remote && member.id === this.deps.mainBotId) this.deps.afterMainTurn();
      if (answer.kind === "busy" && delivery) { this.trace("GiveUp", chat.id, { to: member.id, outcome: "rerouted" }); delivery.busy(); }
      else if (answer.kind === "busy") notHeard("GiveUp", "busy");
      else if (answer.kind === "failed") notHeard("NoAnswer", firstLineOf(answer.why));
      else {
        // You named it, so its tags act as they would in its own chat. Called in by a bot, its answer
        // is only a line: no tags act, nothing in it is dispatched.
        let said = "";
        const posted = await this.postGuestReply(answer, member, bot, chat, { passes: false, tagsAct: !caller }, (line) => {
          said = line.text;
          bot?.guests.keepCallIn(`Called into ${host}'s chat with @: ${asked}`, askedAt, line);
        });
        // A bot asked and nothing was posted: not an answer; it is told so like any @ not answered, never left waiting.
        if (caller && !posted) { notHeard("NoAnswer", "it answered nothing"); this.deps.refreshWaiting(); continue; }
        // A bot asked: wake it with the answer, once, so it is not left unaware of it.
        if (caller && posted && (caller.depth ?? 1) < MAX_FOLLOW_DEPTH) {
          this.followUps.set(chat.id, { depth: caller.depth ?? 1, until: Date.now() + 30 * 60_000 });
          chat.appMessage(botAnswerNote({ callee: member.name, question: caller.body, answer: said.trim() ? said : "(no words: only what its line in the chat shows)" }));
        }
        this.trace("Answer", chat.id, { to: member.id, outcome: "answered", posted: !!posted, followUp: this.followUps.get(chat.id)?.depth ?? 0 });
      }
      this.deps.refreshWaiting();
    }
    if (unheard.length) { const words = `Did not answer this time: ${unheard.join(", ")}.`; if (caller) this.failed(chat, words); else chat.appNotice(words); }
  }

  /**
   * A bot's @ (`caller`) to `name` was not answered (`why`; spec/models/callin: GiveUp, NoAnswer, Start): below the
   * depth limit the bot that asked is handed a turn saying so, as it would be handed the answer, and the chat shows the
   * notice. False when it was not (a user's @, the depth limit, or the bot cannot take a turn): the caller tells it then.
   */
  private wakeUnheard(chat: Bot, name: string, why: string, caller?: BotMention): boolean {
    if (!caller || (caller.depth ?? 1) >= MAX_FOLLOW_DEPTH) return false;
    const before = this.followUps.get(chat.id);
    this.followUps.set(chat.id, { depth: caller.depth ?? 1, until: Date.now() + 30 * 60_000 });
    if (!chat.appMessage(botUnansweredNote({ callee: name, question: caller.body, why }))) {
      if (before) this.followUps.set(chat.id, before); else this.followUps.delete(chat.id);
      return false;
    }
    chat.appNotice(`Did not answer this time: ${name} (${why}).`);
    return true;
  }

  /**
   * `callee`'s reply in its own chat on the news of a worker it started when called into `callerId`'s chat
   * (`callInFollowUp`): posted there as its line, and a bot that called it in is woken with it like its answer.
   * The user's @ (`by: "user"`): posted there only, where the user asked; that chat's bot did not ask, so it is not woken,
   * and the copy's card is the called bot's to hear (`callInBy`, Core.answerRelayedCopy).
   */
  callInFollowUp(callerId: string, callee: Bot, asked: string, record: ChatRecord, by?: "user") {
    const chat = this.deps.bot(callerId);
    if (!chat || chat === callee || !asked || !(record.text.trim() || record.choices?.length)) return;
    const member = { id: callee.id, name: this.speakerName(callee.id) ?? callee.profile.name };
    const line: ChatRecord = { id: newId(), role: "bot", text: record.text, date: toSwiftDate(), sourceID: member.id };
    if (record.engine) line.engine = record.engine;
    if (record.choices) line.choices = record.choices;
    if (record.questions) line.questions = record.questions;
    if (record.displays) line.displays = record.displays;
    // A question: the copy names its original, so an answer on either one shows on both (Core.closeRelayedCopies).
    if (record.choices?.length || record.questions?.length) line.sourceMessageID = record.id;
    if (by) line.callInBy = by;
    chat.post(line);
    if (by) return;
    this.followUps.set(chat.id, { depth: 1, until: Date.now() + 30 * 60_000 });
    chat.appMessage(botFollowUpNote({ callee: member.name, question: asked, news: record.text, choices: record.choices?.map((choice) => choice.label)
      ?? record.questions?.map((question) => `${question.question}: ${question.options.map((option) => option.label).join(" / ")}`) }));
  }

  /**
   * `callee`'s turn on the report of a worker it started for `callerId`'s bot's @ ended without a reply (`why`):
   * the chat says so and its bot is woken with it, so it never waits on news that is not coming.
   */
  callInFollowUpMissed(callerId: string, callee: Bot, asked: string, why: string, by?: "user") {
    const chat = this.deps.bot(callerId);
    if (!chat || chat === callee || !asked) return;
    const name = this.speakerName(callee.id) ?? callee.profile.name;
    chat.appNotice(`${name}'s worker for your @ ended, but ${name} sent no answer on it (${why}).`);
    if (by) return;
    this.followUps.set(chat.id, { depth: 1, until: Date.now() + 30 * 60_000 });
    chat.appMessage(botFollowUpMissedNote({ callee: name, question: asked, why }));
  }

  /**
   * D51 (Botling 3 M5-03a): a remote guest's answer that came after the host gave up ("Did not answer this time: …").
   * The chat says so, then shows the guest's line; nothing else happens: nobody is handed a turn, no follow-up is set, no
   * pending call-in is touched, and no tag in the line acts (`tagsAct: false`). One call, one line.
   */
  async postLate(late: LateAnswer): Promise<void> {
    const chat = this.deps.bot(late.chatId);
    if (!chat) { this.deps.log("callin: a late answer was dropped: its chat is gone"); return; }
    if (!late.answer.text.trim()) { this.deps.log("callin: a late answer was dropped: it had no words"); return; }
    // The notice and the line each carry a key of the call-in (`moveNotice`, which only `hasMoveNotice` reads), so a repeat after
    // a crash posts what is missing and nothing twice, even when the crash fell between the two.
    const noticeKey = late.callId ? `late:${late.callId}` : undefined;
    const lineKey = late.callId ? `late-line:${late.callId}` : undefined;
    if (lineKey && chat.views.hasMoveNotice(lineKey)) return;
    if (!noticeKey || !chat.views.hasMoveNotice(noticeKey)) {
      chat.appNotice(`Late answer from ${late.member.name} (after its machine was not reachable): nobody was woken for it.`,
        undefined, undefined, noticeKey ? { moveNotice: noticeKey } : {});
    }
    await this.postGuestReply(late.answer, late.member, null, chat, { passes: false, tagsAct: false }, lineKey ? (line) => { line.moveNotice = lineKey; } : undefined);
  }

  /** Who answers in `chatId` now (null: nobody); `guest`, the bot that starts or stops answering there, is drawn again too. */
  speak(chatId: string, memberId: string | null, guest?: string) {
    if (memberId) this.speakers.set(chatId, memberId);
    else this.speakers.delete(chatId);
    this.deps.speaking(chatId);
    if (guest) this.deps.speaking(guest);
  }

  /**
   * A guest's reply (`postGuestReply`): filtered by plugins, parsed, posted as its line with its steps,
   * its tags handled when `policy` lets them act. The posted line's id; null when nothing was posted.
   */
  async postGuestReply(answer: Extract<GuestAnswer, { kind: "reply" }>, member: Member, bot: Bot | null, chat: Bot, policy: { passes: boolean; tagsAct: boolean }, keep?: (line: ChatRecord) => void): Promise<string | null> {
    let text = answer.text;
    const filter = bot ? this.deps.replyFilter(bot) : null;
    if (filter) { try { text = await filter(text); } catch { /* as it was */ } }
    if (policy.passes && isPass(text)) return null;
    const parsed = parseReply(text);
    chat.guests.guestReactions(parsed.reactions, `guest:${member.id}:${answer.engine}`);
    const line: ChatRecord = { id: newId(), role: "bot", text: parsed.body, date: toSwiftDate(), sourceID: member.id, engine: answer.engine };
    if (parsed.choices) line.choices = parsed.choices.map((choice) => ({ label: choice.label, ...(choice.detail ? { detail: choice.detail } : {}), recommended: choice.recommended }));
    if (parsed.questions) line.questions = parsed.questions;
    if (parsed.displays.length) line.displays = parsed.displays as unknown as ChatRecord["displays"];
    if (answer.steps.length) line.steps = answer.steps;
    keep?.(line);
    let posted: string | null = null;
    if (line.text || line.choices || line.displays) {
      chat.post(line);
      posted = line.id;
      // Plugins listening with bots.onReply hear it as the guest's reply (`bot.replyObserver`).
      if (bot) this.deps.replied?.(bot, line);
    }
    if (bot && parsed.requests.length && policy.tagsAct) this.deps.handle(bot, parsed.requests);
    return posted;
  }
}
