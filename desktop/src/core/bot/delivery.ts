// BotDelivery (M7-S50): turn delivery to the head, message composition, wake briefings/notes,
// prompts selection, and attachment / line media resolution.
// Follows the M7-S41 bridge convention.
import { ruleAsNote, historicalChatNote, NOTE_PROJECT_LIST_CHANGED, restartedNote, savedMemoryNote, tabToolsPendingNote } from "../prompt-arch/notes";
import { fileURLToPath } from "node:url";
import { basename } from "node:path";
import type { Event } from "../../contract";
import { attachmentKind, namesPath } from "../attachments";
import { modelPicture } from "../model-picture";
import { ENGINE_CAPABILITIES } from "../agent/capabilities";
import { reactionIntro, reactionUpdate, recentChat, RECENT_LINES, readMemory, seenReactions } from "../briefing";
import type { Bot, Status } from "../bot";
import { displayName, isEngine, type Engine, type Heads } from "../heads";
import { grepsArchive } from "../app-tools/registry";
import type { BotPrompts } from "../prompts";
import { readImagePaths } from "../read-images";
import type { BotStore } from "../store/bot-store";
import { markGraphicReply, newId, toSwiftDate, type ChatRecord } from "../store/records";
import type { BotContext } from "./context";
import type { AgentHead, BotOptions, Turn } from "./types";
import { sleep } from "./view-functions";
import { ticketDelivery } from "./ticket-delivery";
import { ticketsOf } from "./tickets";

const SHARED_HISTORY_ROWS = 20;
const SHARED_HISTORY_BYTES = 8 * 1024;
const SHARED_HISTORY_EXCERPT = 512;

function historyHasDecision(row: ChatRecord): boolean {
  return !!(row.decisionID || row.permissionTool || row.choices || row.questions);
}

export class BotDelivery {
  /** What this head should hear with its next message (what the other head said), and the lines it covers. */
  pendingNote: string | null = null;
  pendingAbout: string[] = [];
  /** What the app tells it with its next message (`queueNote`). */
  queuedNote: string | null = null;
  /** The tab tool stamp the user was told waits for a head's own work (once per change and head: a later head has loaded). */
  private readonly tabToolsNoticed = new WeakMap<AgentHead, string>();
  /** `note` waits for the next message. */
  queueNote(note: string) { this.queuedNote = note; }
  /** The note that waited for the next message is dropped. */
  forgetQueuedNote() { this.queuedNote = null; }

  /** Your lines whose unseen pictures were named: the owner's set, for every head. */
  private readonly missedSaid = new Set<string>();

  constructor(private readonly host: Bot, private readonly ctx: BotContext) {}

  // ---- Bridge: shared context (ctx) and host Bot members (one line each) ----
  private get options(): BotOptions { return this.ctx.options; }
  private get store(): BotStore { return this.ctx.store; }
  private get engine(): Engine { return this.ctx.engine; }
  private get owner(): Bot { return this.ctx.owner; }
  private get members(): Bot[] { return this.ctx.members; }
  private get sharesChat(): boolean { return this.ctx.sharesChat; }
  private get chat(): ChatRecord[] { return this.ctx.chat; }
  private get heads(): Heads { return this.ctx.heads; }
  private get id() { return this.ctx.id; }
  private get paths() { return this.ctx.paths; }
  private log(line: string) { this.ctx.log(line); }
  private emit(event: Event) { this.ctx.emit(event); }
  private get draining() { return this.host.draining; }
  private get turn() { return this.host.turn; }
  private get turns() { return this.host.turns; }
  private get head() { return this.host.head; }
  private get session() { return this.host.session; }
  private get restartPending() { return this.host.restartPending; }
  private get restartForPluginsOnly() { return this.host.restartForPluginsOnly; }
  private hasCurrentPlugins() { return this.host.restarts.hasCurrentPlugins(); }
  private get modelSettingsPending() { return this.host.modelSettingsPending; }
  private switchInPlace(head: AgentHead) { return this.host.headRun.switchInPlace(head); }
  private waitsForRestart(turn: Turn) { return this.host.restarts.waitsForRestart(turn); }
  private get folderPending() { return this.host.folderPending; }
  private get ownWorkRunning() { return this.host.ownWorkRunning; }
  private get restartWorkRunning() { return this.host.restartWorkRunning; }
  private holdForSettings(turn: Turn) { return this.host.restarts.holdForSettings(turn); }
  private ensureHead() { return this.host.ensureHead(); }
  private finishTurn(turn: Turn, status: Status, error?: string) { return this.host.finishTurn(turn, status, error); }
  private get startedFresh() { return this.host.startedFresh; }
  private componentNote() { return this.host.componentNote(); }
  private withSavedMemory(prompt: string) { return this.host.decisions.withSavedMemory(prompt); }
  private get briefing() { return this.host.briefing; }
  private briefingGiven() { this.host.headRun.briefingGiven(); }
  private noteProgress() { return this.host.progress.noteProgress(); }
  private markSeen(ids: string[], head: Engine) { return this.host.recordsBook.markSeen(ids, head); }
  private get records() { return this.host.records; }
  private get componentsMayHaveChanged() { return this.host.cards.componentsMayHaveChanged; }
  private takeInterruptedNote() { return this.host.takeInterruptedNote(); }
  private get reactionsSeen() { return this.host.reactionsSeen; }

  // ---- Moved from `Bot` ----
  /** Writes the turn's message to a head (starting one, in a new session, if the bot is asleep). */
  async deliver(turn: Turn, given?: AgentHead) {
    // A stopped turn's head may still be ending it: its result line must not land in this turn.
    while (this.draining) await this.draining.promise;
    if (this.turn !== turn || !turn.open) return;
    // A start that holds the plugin programs (botlingd): the session needs their tools and their secrets.
    const plugins = this.options.pluginsPending?.();
    if (plugins) {
      await plugins;
      if (this.turn !== turn || !turn.open || this.host.shuttingDown) return;
    }
    if (this.host.headRun.tabRetirementPending) {
      try { await this.host.headRun.finishTabRetirement(); }
      catch {
        this.finishTurn(turn, "failed", "The old tab bot process has not exited. Send again to retry.");
        return;
      }
      if (this.turn !== turn || !turn.open) return;
    }
    const old = this.head;
    let restarted: { told: string; shown: string } | null = null;
    // The restart waiting was only for plugins, and they came back to what its session has (`restartWaiting`).
    if (!given && this.restartPending && this.restartForPluginsOnly && this.hasCurrentPlugins()) this.host.restarts.dropPluginsOnly();
    // A head that takes the new model/effort in place needs no restart, so nothing has to wait for its work.
    if (!given && this.modelSettingsPending && old?.running) {
      await this.switchInPlace(old);
      if (this.turn !== turn || !turn.open) return;
    }
    // Keep workers alive, but never send a user turn under a known stale model/effort: it waits for this
    // head's own work to finish (a partner head's work does not count), then the restart, then it goes.
    if (!given && this.waitsForRestart(turn) && (this.modelSettingsPending || this.folderPending) && old?.running && this.restartWorkRunning) {
      this.turns.close();
      turn.head = null;
      turn.sent = false;
      // It was shown as under way: no longer (its reply line does not exist yet).
      this.emit({ type: "turn.finished", botId: this.id, turnId: turn.id, messageId: turn.messageId, status: "stopped", text: "" });
      this.holdForSettings(turn);
      return;
    }
    // "Restart now" on the card it waited behind: the restart goes ahead and its active work (said in the restart note) ends with the process.
    const cutWork = !given && this.host.restarts.holdExit(turn) === "restart" && this.restartWorkRunning ? this.host.workers.ownWorkWords() : null;
    if (!given && this.restartPending && old?.running && (!this.restartWorkRunning || cutWork !== null)) {
      restarted = this.host.consumeRestart(old);
      if (cutWork !== null) {
        const reason = restarted ?? { told: "restarted at your user's request", shown: "restart now" };
        restarted = { ...reason, told: `${reason.told}; your active work (${cutWork}) was stopped for this restart at your user's request, so start again what is still needed` };
      }
      this.log("starting its process again before this message");
      // Work it was told to stop lives in the old process group (a background command, a subagent): the new head starts only after
      // that whole group is confirmed gone (CS-15), as for changed tab tools; unconfirmed, the turn fails and the next one checks again.
      if (this.host.headRun.hasChangedTabTools() || cutWork !== null) {
        try { await this.host.headRun.finishTabRetirement(old); }
        catch {
          this.finishTurn(turn, "failed", cutWork !== null ? "The old process and the work it stopped have not exited yet. Send again to retry."
            : "The old tab bot process has not exited. Send again to retry.");
          return;
        }
      } else {
        old.finish();
        const exited = await Promise.race([old.exited.then(() => true), sleep(5_000).then(() => false)]);
        if (!exited) await old.terminate(1_000);
      }
      if (this.turn !== turn || !turn.open) return;
    }
    // The one place every new turn passes before it is sent: a head that is still running (a long idle timer, a handed-over or given
    // head) whose prompt cache went cold ends here too, so the turn goes to a new session (ensureHead) and not to the old one. Its own
    // work under way (a subagent, a background command, an outage) is not cut off for it; a tidy turn is what a sleep runs.
    if (turn.origin !== "tidy" && !this.host.shuttingDown && !this.ownWorkRunning && !this.host.tidying) {
      const cold = this.head;
      if (cold?.running && this.host.headRun.cacheCold()) {
        this.log(`its prompt cache is cold and its process still runs: ending it, so this message starts a new session`);
        // Given as the turn's head (or already its head): its exit below must not fail the turn.
        if (turn.head === cold) turn.head = null;
        cold.finish();
        const exited = await Promise.race([cold.exited.then(() => true), sleep(5_000).then(() => false)]);
        if (!exited) await cold.terminate(1_000);
        if (this.turn !== turn || !turn.open) return;
        // `given` was that head: gone now, so the new session's head (ensureHead) serves the turn.
        given = undefined;
      }
    }
    const waking = !given && !this.head?.running;
    let head: AgentHead;
    try {
      head = given ?? this.ensureHead();
    } catch (error) {
      if (this.engine === "agy" && this.session.started) this.store.saveSetting("agyRecovery", { sessionId: this.session.sessionId, state: "resume-required", reason: (error as Error).message.slice(-1000) });
      this.finishTurn(turn, "failed", `Could not start the agent: ${(error as Error).message}`);
      return;
    }
    turn.head = head;
    turn.sent = true;
    turn.started = toSwiftDate();
    // A new session (a changed prompt, or "Restart bot") says so with its own divider and carries the briefing.
    const fresh = this.startedFresh;
    this.host.headRun.endFresh();
    if (restarted && !fresh) {
      // Said in the chat, and told with this message (1.x's `resume(_:reason:)`).
      this.owner.add({ id: newId(), role: "divider", text: `Restarted → ${restarted.shown}`, date: toSwiftDate() });
      // claude keeps the session's first system prompt on --resume, so what may have changed since (the
      // briefing) goes with the note, and a Codex head gets its saved memory too, as in 1.x.
      const briefing = [this.wakeNote(), this.componentNote()].filter(Boolean).join("\n\n");
      const note = restartedNote(restarted.told, briefing);
      const { words, briefed } = this.withSavedMemory(note);
      turn.words = `${words}\n\n${turn.words}`;
      turn.briefed = briefed;
    }
    // Its tabs' tools changed, but the restart that loads them waits for its own work (no restart above): it hears so, the user once.
    const tabToolsWait = !given && head === old && this.restartPending && this.host.headRun.hasChangedTabTools();
    if (tabToolsWait) {
      const stamp = this.options.tabToolStamp?.() ?? "";
      if (this.tabToolsNoticed.get(head) !== stamp) {
        this.tabToolsNoticed.set(head, stamp);
        this.owner.appNotice("Tab tools changed. They load when this bot's current work ends, or restart the bot to load them now.");
      }
    }
    // `fresh`: a new conversation whose head was started before this message (a restart's recovery) still owes its briefing.
    const brief = (waking || fresh) && this.briefing;
    try {
      let words = this.compose(turn, brief);
      if (tabToolsWait) words = `${tabToolsPendingNote((this.options.tabTools?.() ?? []).map((tool) => tool.name).join(", ") || "none")}\n\n${words}`;
      const history = !brief && !restarted ? this.sharedHistory(turn) : null;
      turn.catchUp = history?.ids;
      const { images, missed } = this.turnPictures(turn);
      const chart = turn.chart === "index" ? undefined : turn.chart;
      const receipt = turn.tabRequestId ? ticketDelivery(this.owner.profile.storeDir, turn.tabRequestId) : null;
      receipt?.beforeSend();
      try {
        head.send(history?.note ? `${history.note}\n\n${words}` : words, turn.userId ?? turn.messageId, images, chart ? { chart } : undefined);
        this.sayMissed(turn, missed);
      } catch (error) {
        try { receipt?.sendRejected(); }
        catch { this.log("Could not save the ticket's rejected delivery."); }
        throw error;
      }
    } catch (error) { this.finishTurn(turn, "failed", (error as Error).message); return; }
    if (brief) this.briefingGiven();
    this.noteProgress();
    const seen = [...(turn.briefed ?? []), ...turn.about, ...(turn.userId ? [turn.userId] : [])];
    if (brief) seen.push(...this.chat.slice(-RECENT_LINES).map(row => row.id));
    this.markSeen(seen, this.engine);
  }

  /**
   * What claude reads (`Bot.wake` / `Bot.deliver`): a new session's first message has the wake
   * line, the chat's last lines and the reactions intro before the words; later messages have
   * their reactions update after them.
   */
  /** The pictures your line has, as the head is handed them (`modelPicture`), and the names of those the model cannot view. */
  turnPictures(turn: Turn): { images: string[]; missed: string[] } {
    const out = { images: [] as string[], missed: [] as string[] };
    if (!turn.userId) return out;
    const record = this.owner.records.find((candidate) => candidate.id === turn.userId);
    const anyType = ENGINE_CAPABILITIES[this.engine].imagePathAnyType;
    for (const file of record?.attachments ?? []) {
      if (file.kind !== "image" || typeof file.url !== "string" || !file.url.startsWith("file:")) continue;
      let path: string;
      try { path = fileURLToPath(file.url); } catch { continue; }
      const shown = modelPicture(path, this.options.modelPictures, anyType);
      if (shown) out.images.push(shown);
      else out.missed.push(basename(path).replace(/\p{Cc}/gu, " ").slice(0, 80));
    }
    return out;
  }

  /** Says in the chat which pictures of your line the bot could not view: one is never left out in silence. Once a line,
   * however often it is sent (a failed resume) or to however many heads. */
  sayMissed(turn: Turn, missed: string[]) {
    const said = this.owner.delivery.missedSaid;
    if (!missed.length || !turn.userId || said.has(turn.userId)) return;
    said.add(turn.userId);
    const names = missed.join(", ");
    this.owner.appNotice(this.options.language?.() === "zh-Hant"
      ? `bot 看不到這些圖片：${names}（檔案太大，或是它讀不了的格式）。它只拿到檔案路徑。`
      : `The bot could not view ${names}: too large, or a picture type it cannot read. It only got the file's path.`);
  }

  /**
   * The file the chat origin serves for a file URL a line names, or null: the file as it is now (since 2026-12-15 no
   * line keeps a copy; Botling 3's server serves an indexed line's file the same way). `line`: the line showing it.
   */
  attachmentPath(url: string, line?: string): string | null {
    if (this.options.primary) return this.options.primary.attachmentPath(url, line);
    return this.namedAttachmentPath(url);
  }

  namedAttachmentPath(url: string): string | null {
    if (!url.startsWith("file:")) return null;
    const named = this.records.some((record) => record.attachments?.some((file) => file.url === url));
    let path: string;
    try { path = fileURLToPath(url); } catch { return null; }
    if (named) return path;
    // A picture or video a line shows by its local path (`![caption](file:///…/x.png)` or the bare
    // path), as 1.x's file:// chat page loads it: only image and video files, only ones a line names.
    if (attachmentKind(path) === "file") return null;
    if (this.records.some((record) => namesPath(record.text, path))) return path;
    const steps = [
      ...this.records.flatMap(record => record.steps ?? []),
      ...this.members.flatMap(bot => bot.shownTurn?.steps ?? []),
      ...this.members.flatMap(bot => bot.subagents.list.flatMap(agent => agent.steps)),
    ];
    if (steps.some(step => readImagePaths(step).includes(path))) return path;
    // A subagent's older steps are on disk, not in memory.
    for (const bot of this.members) for (const agent of bot.subagents.list) {
      if (!agent.stepCount && !agent.runs) continue;
      const saved = bot.views.subagentHistory(agent);
      if ([...saved.runs.flatMap(run => run.steps), ...saved.steps].some(step => readImagePaths(step).includes(path))) return path;
    }
    return null;
  }

  private historyPeer(row: ChatRecord): Engine | null {
    const engine = row.role === "user" ? row.to : row.role === "bot" ? row.engine : null;
    return isEngine(engine) && engine !== this.engine ? engine : null;
  }

  private sharedHistory(turn: Turn): { note: string; ids: string[] } {
    if (!this.sharesChat || turn.origin === "tidy" || turn.guest) return { note: "", ids: [] };
    const excluded = new Set([...(turn.briefed ?? []), ...turn.about, turn.userId, turn.messageId]);
    const chat = this.chat;
    const decisions = new Set(chat.filter(historyHasDecision).map(row => row.id));
    const peers = new Set(this.owner.members.map(member => member.engine));
    const lines: string[] = [];
    const ids: string[] = [];
    let note = "";
    for (let i = chat.length - 1; i >= 0 && ids.length < SHARED_HISTORY_ROWS; i--) {
      const row = chat[i]!;
      const peer = this.historyPeer(row);
      if (!peer || !peers.has(peer) || !row.text || excluded.has(row.id) || row.seenBy?.includes(this.engine)) continue;
      if (row.via || row.sourceID || row.sourceMessageID || historyHasDecision(row)) continue;
      if (row.replyTo && decisions.has(row.replyTo)) continue;
      if (row.role === "bot" && row.state && row.state !== "done") continue;

      const label = row.role === "user" ? `User to ${displayName(peer)}` : displayName(peer);
      const excerpt = row.text.slice(0, SHARED_HISTORY_EXCERPT) + (row.text.length > SHARED_HISTORY_EXCERPT ? "…" : "");
      // JSON quotes C0 controls; also escape C1, Unicode line breaks and bidi controls.
      const quoted = JSON.stringify(excerpt).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu,
        ch => ch.split("").map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
      const line = `${label}: ${quoted}`;
      const candidate = historicalChatNote([line, ...lines].join("\n"));
      if (Buffer.byteLength(JSON.stringify(candidate)) > SHARED_HISTORY_BYTES) break;
      lines.unshift(line);
      ids.push(row.id);
      note = candidate;
    }
    return { note, ids };
  }

  compose(turn: Turn, brief: boolean, words = turn.words): string {
    // What the other head said since this one last heard: ahead of the words (`pendingNote`).
    if (this.pendingNote && turn.origin !== "tidy") {
      words = `${this.pendingNote}\n\n${words}`;
      turn.about.push(...this.pendingAbout);
      for (const id of this.pendingAbout) turn.peer.add(id);
      this.pendingNote = null;
      this.pendingAbout = [];
    }
    for (const id of turn.about) turn.peer.add(id);
    if (turn.guest && brief) {
      // Woken for a turn in another chat (1.x's `wake(with:)`): its wake briefing first.
      const recent = (_leavingOut: string | null, tail?: number) =>
        recentChat(this.chat, { archive: this.paths.archive, leavingOut: null, head: this.sharesChat ? this.engine : null, tail, grep: grepsArchive(this.engine) });
      return [this.wakeLine(turn, recent), this.wakeNote(), this.componentNote(), this.takeInterruptedNote(), this.engine === "claude" ? recent(null) : "", words].filter(Boolean).join("\n\n");
    }
    if (turn.origin === "tidy") {
      // A turn it takes in another chat (an @ call-in, a group) is a "tidy" too, but is its next turn like any other:
      // a change to its components since it was told (Maintainer put one on its list) goes with it, not only at a wake.
      if (turn.guest && this.componentsMayHaveChanged) {
        const note = this.componentNote();
        if (note) return `${note}\n\n${words}`;
      }
      return words;
    }
    turn.graphicMode = this.owner.settings.graphicMode && this.host.headRun.canRenderHtml;
    // A retry reuses the reply's line: its mark follows the mode sent this time.
    if (turn.record && markGraphicReply(turn.record, turn.graphicMode)) this.host.changed(turn.record);
    if (turn.graphicMode) words = `${this.host.headRun.visualNote(turn.report === true)}\n\n${words}`;
    const ticket = ticketsOf(this.owner).compose(turn);
    if (ticket) words = `${ruleAsNote(ticket)}\n\n${words}`;
    // Its @s still being answered or waiting their turn: status only, so a slow answer is not taken for a lost one.
    const callIns = this.options.callInNote?.();
    if (callIns) words = `${callIns}\n\n${words}`;
    // A queued "the list of projects and bots changed" note carries the whole current list (peer-inbox `briefAwakeMainBot`).
    let listTold = false;
    if (this.queuedNote && !brief) {
      listTold = this.queuedNote.startsWith(NOTE_PROJECT_LIST_CHANGED);
      words = `${this.queuedNote}\n\n${words}`;
      this.queuedNote = null;
    }
    // What changed in its components since its session was told (the whole list at a wake).
    if (!brief && this.componentsMayHaveChanged) {
      const note = this.componentNote();
      if (note) words = `${note}\n\n${words}`;
    }
    const recent = (leavingOut: string | null, tail?: number) =>
      recentChat(this.chat, { archive: this.paths.archive, leavingOut, head: this.sharesChat ? this.engine : null, tail, grep: grepsArchive(this.engine) });
    // Preserve reaction targets and updates without duplicating peer excerpts outside the historical note.
    const chat = this.chat;
    const reactionChat = this.sharesChat ? chat.map(row => this.historyPeer(row) ? { ...row, text: "" } : row) : chat;
    const parts: string[] = [];
    if (brief && turn.origin === "app") {
      // Woken by the app (work the other head handed over): its wake briefing, then the note.
      parts.push(this.wakeLine(turn, recent), this.wakeNote(), this.componentNote(), this.takeInterruptedNote());
      parts.push(words);
    } else if (turn.origin === "app") {
      // B3: a routine's note no longer carries the project list. A warm main bot is told it here, once, unless a queued note already did.
      const list = turn.routine && !listTold && this.owner.profile.role === "main" ? this.wakeNote() : "";
      return list ? `${list}\n\n${words}` : words;
    } else if (brief) {
      // 1.x's order: wake line, note, components, the background work cut off, the recent chat.
      parts.push(this.wakeLine(turn, recent), this.wakeNote(), this.componentNote(), this.takeInterruptedNote());
      if (this.engine === "claude") parts.push(recent(turn.userId));
      parts.push(reactionIntro(reactionChat, turn.userId), words);
    } else {
      parts.push(words, this.reactionsSeen ? reactionUpdate(reactionChat, this.reactionsSeen, turn.userId) : reactionIntro(reactionChat, turn.userId));
    }
    this.host.recordsBook.seeReactions(seenReactions(chat));
    return parts.filter(Boolean).join("\n\n");
  }

  /** The wake line and memory.md as it is now; an engine that cannot read its chat gets that too (claude's is added by `compose`). */
  wakeLine(turn: Turn, recent: (leavingOut: string | null, tail?: number) => string): string {
    const parts = [this.prompts().wake, savedMemoryNote(this.paths.memoryFile, readMemory(this.paths.memoryFile))];
    if (this.engine !== "claude") {
      // The last 6,000 characters of the lines; the note's own words (where older messages are) are never cut off.
      const history = recent(turn.userId, 6_000);
      if (history) parts.push(historicalChatNote(history));
    }
    return parts.join("\n\n");
  }

  /** The note it wakes with after its wake line (1.x's order: wake line, note, components, …). */
  wakeNote(): string {
    return this.owner.options.wakeNote?.() ?? "";
  }

  /** This head's instructions now. */
  prompts(): BotPrompts {
    return this.options.prompts(this.engine, this.sharesChat ? this.heads : null);
  }
}
