// Explicit restart is a one-shot execution handover, not a process resurrection.
import { NOTE_RESTART } from "./prompt-arch/notes";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { logCore } from "./core-log";
import { writeFileAtomic } from "./durable/atomic";
import type { SwapEntry, SwapQueued } from "./hot-swap";
import { HEAD_CAPABILITIES } from "./agent/head-adapter";
import { isEngine } from "./heads";
import type { WorkerRecord } from "./agent/codex";
import { isChartKind } from "./chart-skill";
import { TicketRequestId } from "../contract/research-tickets";

export const RESTART_FILE = "restart-continuation.json";
/** A ready journal older than this is stale (an old quit the user may have meant to be final): not resumed. */
export const RESTART_MAX_AGE_MS = 15 * 60_000;
export const RESTART_NOTE = NOTE_RESTART;

export interface RestartQueued extends SwapQueued {
  turnId: string;
  messageId: string;
  handoffId: string | null;
  conducted: boolean;
}
export interface RestartEntry extends SwapEntry {
  nativeChildren?: import("./claude-restart").NativeRestartChild[];
  nativeCwd?: string;
  nativeConfigDir?: string;
  sessionStarted?: boolean;
  providerTurnId?: string;
  queued: RestartQueued[];
  turnId?: string;
  messageId?: string;
  userId?: string | null;
  handoffId?: string | null;
  blocked?: string;
  /** Read for one version: written by cores before the worker ledger (its workers now say what they need there). */
  workers?: WorkerRecord[];
  /** Read for one version: Claude app workers that were at work (the ledger now names them: interruptedBy "restart"). */
  claudeWorkers?: string[];
  /** When the restart was prepared: the workers it interrupted are the ledger's records interrupted by a restart since. */
  restartedAt?: number;
  state?: "pending" | "claimed" | "dispatched" | "blocked";
}
interface RestartIntent { v: 1; id: string; phase: "preparing" | "ready"; entries: RestartEntry[]; at?: number }

/** The reason recorded and shown when delivering an entry threw; the thrown value itself is only logged by class. */
const DELIVERY_STOPPED = "Restart continuation stopped. Inspect the original conversation before retrying.";

function logDeliveryFailure(cause: unknown, log: (line: string) => void): void {
  try {
    const kind = cause instanceof Error ? cause.constructor.name : "NonError";
    const errorClass = /^[A-Za-z_$][\w$]{0,63}$/.test(kind) ? kind : "Error";
    log(`Restart continuation delivery failed (${errorClass}).`);
  } catch { /* Diagnostics must not interrupt recovery. */ }
}

// Recovery is synchronous, but a delivery or notice can reenter the core. The guard follows the
// intent across journal instances, so a nested recovery cannot advance the outer one's snapshot.
const recovering = new Set<string>();

function pauseReason(intent: RestartIntent, entry: RestartEntry, now: number): string | undefined {
  if (entry.blocked) return entry.blocked;
  if (typeof intent.at === "number" && now - intent.at > RESTART_MAX_AGE_MS) {
    return "The restart checkpoint is too old to resume safely; nothing was restarted.";
  }
  if (intent.phase !== "ready") return "Shutdown did not confirm the restart checkpoint.";
  if (entry.state === "claimed") return "Continuation delivery is uncertain after a crash.";
  if (entry.continue && entry.sessionStarted === false) return "Provider session creation was not confirmed.";
  if (entry.continue && HEAD_CAPABILITIES[entry.engine].confirmsRestartTurn && !entry.providerTurnId?.trim()) {
    // Older journals also used continue for worker-only recovery. There is no coordinator turn to replay.
    if (entry.turnId === undefined && entry.workers?.length) return;
    return "Coordinator turn delivery is unconfirmed; reconcile the original thread.";
  }
}

/**
 * The chat notice for an entry that was not continued. Its queued messages never reached the provider, and nothing sends
 * them by itself (the entry is blocked as a whole), so the notice names them: the user's words and workers' reports are
 * not lost without a word. `own` gives a message of the user's as they wrote it (its chat line): the words queued for the
 * provider may start with the app's notes (2026-11-09: "(App: In this chat, after your last reply, …" hid the user's
 * line). `offered`: the chat offers to send them now as they were.
 */
export function restartPausedNotice(entry: RestartEntry, reason: string, own?: (userId: string) => string | null, offered = false, language?: string): string {
  const zh = language === "zh-Hant";
  const why = reason === DELIVERY_STOPPED ? "接回原本的對話時失敗" : reason.replace(/[.。]\s*$/, "");
  const head = zh
    ? `重啟後沒有自動接續：${why}。為了避免同一件事做兩次，我沒有自動重送任何指令。請先看一下上面最後的回覆和已產生的檔案；如果還沒做完，直接傳「繼續未完成的工作」就可以。`
    : `Restart continuation paused: ${reason}`;
  const waiting = entry.queued ?? [];
  if (!waiting.length) return head;
  const clip = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit)}…` : text;
  const shown = waiting.slice(0, 5).map((q) => {
    if (q.tabRequestId) return zh ? "- 一則研究工單" : "- a research ticket submission";
    const words = q.words.replace(/\s+/g, " ").trim();
    const task = /^<app_task_result\b[^>]*\btask_id="([^"]+)"/.exec(words)?.[1];
    if (/^<app_task_result\b/.test(words)) return zh ? "- 一份 worker 的回報" : `- a worker's report${task ? ` (task ${task})` : ""}`;
    const yours = q.origin === "user" && q.userId ? own?.(q.userId)?.replace(/\s+/g, " ").trim() : undefined;
    if (yours) return zh ? `- 你的訊息「${clip(yours, 300)}」` : `- your message "${clip(yours, 300)}"`;
    if (zh) return `- ${q.origin === "user" ? "你的訊息" : "一則 App 訊息"}「${clip(words, 80)}」`;
    return `- ${q.origin === "user" ? "your message" : "an app message"} "${clip(words, 80)}"`;
  });
  if (waiting.length > shown.length) shown.push(zh ? `- 另外還有 ${waiting.length - shown.length} 則` : `- and ${waiting.length - shown.length} more`);
  if (zh) {
    const ask = offered ? `按「${resendWaitingLabel(language)}」就會照原樣送出，或自行重新傳送還需要的內容` : "請重新傳送還需要的內容";
    return `${head}\n有 ${waiting.length} 則訊息還在排隊，沒有送出；${ask}：\n${shown.join("\n")}`;
  }
  const ask = offered ? "pick “Send them now” to send them as they were, or send again what is still needed" : "send again what is still needed";
  return `${head}\n${waiting.length === 1 ? "This message was" : `These ${waiting.length} messages were`} waiting and were not sent; ${ask}:\n${shown.join("\n")}`;
}

/** The notice's offer for the messages that waited behind a paused entry. */
export const resendWaitingLabel = (language?: string) => language === "zh-Hant" ? "現在送出" : "Send them now";

function validEntry(e: RestartEntry): boolean {
  return !!e && typeof e.botId === "string" && ["claude", "codex", "agy"].includes(e.engine)
    && typeof e.sessionId === "string" && e.sessionId.length > 0 && typeof e.continue === "boolean"
    && ["pending", "claimed", "dispatched", "blocked"].includes(e.state ?? "")
    && (e.blocked === undefined || typeof e.blocked === "string")
    && (e.plugin === undefined || typeof e.plugin === "string")
    && (e.chart === undefined || isChartKind(e.chart))
    && (e.sessionStarted === undefined || typeof e.sessionStarted === "boolean")
    && (e.providerTurnId === undefined || typeof e.providerTurnId === "string")
    && Array.isArray(e.queued) && e.queued.every(q => q && typeof q.words === "string"
      && (q.tabRequestId === undefined || (q.origin === "user" && q.userId === null && TicketRequestId.safeParse(q.tabRequestId).success))
      && (q.routineEngine === undefined || isEngine(q.routineEngine))
      && (q.chart === undefined || isChartKind(q.chart))
      && ["user", "app", "background"].includes(q.origin) && typeof q.turnId === "string"
      && typeof q.messageId === "string" && (q.userId === null || typeof q.userId === "string") && (q.plugin === undefined || typeof q.plugin === "string"))
    && (e.claudeWorkers === undefined || Array.isArray(e.claudeWorkers) && e.claudeWorkers.every(id => typeof id === "string"))
    && (e.restartedAt === undefined || Number.isFinite(e.restartedAt))
    && (e.workers === undefined || Array.isArray(e.workers) && e.workers.every(w => w
      && typeof w.id === "string" && typeof w.name === "string" && typeof w.instructions === "string"
      && Number.isSafeInteger(w.run) && w.run >= 1 && typeof w.wasActive === "boolean" && typeof w.reportPending === "boolean"));
}

/** A claim is durable before provider I/O. A crash after claim requires reconciliation, never retry. */
export class RestartJournal {
  private readonly file: string;
  constructor(dataDir: string, private readonly log: (line: string) => void = (line) => logCore(line)) { this.file = join(dataDir, RESTART_FILE); }

  private read(): RestartIntent | null {
    if (!existsSync(this.file)) return null;
    const value = JSON.parse(readFileSync(this.file, "utf8")) as RestartIntent;
    if (!value || value.v !== 1 || typeof value.id !== "string" || !Array.isArray(value.entries)
      || !["preparing", "ready"].includes(value.phase) || !value.entries.every(validEntry)
      || new Set(value.entries.map(e => `${e.botId}:${e.engine}`)).size !== value.entries.length) {
      throw Error("Restart continuation is unreadable; preserved for reconciliation.");
    }
    return value;
  }

  private save(value: RestartIntent) { writeFileAtomic(this.file, JSON.stringify(value)); }

  prepare(entries: RestartEntry[]) {
    const prior = this.read();
    if (prior?.entries.some(e => e.state === "pending" || e.state === "claimed")) {
      throw Error("An earlier restart requires reconciliation.");
    }
    const value: RestartIntent = { v: 1, id: randomUUID(), phase: "preparing", at: Date.now(), entries: entries.map(e => ({ ...e, state: "pending" })) };
    this.save(value);
  }

  cancel() { rmSync(this.file, { force: true }); }

  checkpoint(entries: RestartEntry[]) {
    const value = this.read();
    if (!value || value.phase !== "preparing") throw Error("Missing restart preparation");
    value.entries = entries.map(e => ({ ...e, state: "pending" }));
    this.save(value);
  }

  /** Shutdown is over. `failed`: bots whose own shutdown failed (by id, with why); their entries are held back, the rest resume. */
  ready(failed: ReadonlyMap<string, string> = new Map()) {
    const value = this.read();
    if (!value) throw Error("Missing restart intent");
    for (const entry of value.entries) {
      const reason = failed.get(entry.botId);
      if (reason !== undefined && !entry.blocked) entry.blocked = `This bot's shutdown did not finish (${reason}); nothing was restarted.`;
    }
    value.phase = "ready";
    value.at = Date.now();
    this.save(value);
  }

  recover(deliver: (entry: RestartEntry) => void, notice: (entry: RestartEntry, reason: string) => void, now = Date.now()): void {
    const intent = this.read();
    if (!intent || recovering.has(intent.id)) return;
    recovering.add(intent.id);
    try {
      for (const entry of intent.entries) {
        if (entry.state === "dispatched" || entry.state === "blocked") continue;
        let reason = pauseReason(intent, entry, now);
        if (!reason) {
          this.saveState(intent, entry, "claimed");
          try {
            deliver(entry);
          } catch (cause) {
            logDeliveryFailure(cause, this.log);
            reason = entry.blocked = DELIVERY_STOPPED;
          }
          if (!reason) {
            // A terminal save failure leaves the durable claim uncertain, which recovery will never replay.
            this.saveState(intent, entry, "dispatched");
            continue;
          }
        }
        // Tell before marking it blocked, so a crash can repeat the notice without repeating delivery.
        notice(entry, reason);
        this.saveState(intent, entry, "blocked");
      }
    } finally {
      recovering.delete(intent.id);
    }
  }

  private saveState(intent: RestartIntent, entry: RestartEntry, state: RestartEntry["state"]): void {
    entry.state = state;
    this.save(intent);
  }
}
