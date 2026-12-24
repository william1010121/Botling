// Allowing a component's command from the phone (docs/remote-v1.md): the computer's "Allow and run" sheet, drawn as the
// page's tool approval card. It shows what the computer would run, whole, and answers with its hash; no command is sent.
// Nothing is queued: offline its button is off, and an answer with no reply is never sent again.
import type { RemoteAllow, RemoteAllowRun, RemoteAllowTarget } from "../../src/remote/wire";
import { visible } from "./approval";
import { actionKey, type CallResult } from "./client";
import { h, svg } from "./dom";

export interface AllowDeps {
  call<T>(hostId: string, op: "allow.read" | "allow.run", args: unknown): Promise<CallResult<T>>;
  live(hostId: string): boolean;
  botName(hostId: string, botId: string): string;
  /** The sheet opened over the page, and closed again (system back closes it first). */
  opened(close: () => void): void;
  closed(): void;
  /** How long Allow stays off after the command appears, so the tap that opened the sheet cannot press it. */
  armMs?: number;
}

const zh = typeof navigator !== "undefined" && /^zh/i.test(navigator.language);
export const ALLOW_WORDS = zh ? {
  allow: "允許", cancel: "取消", title: "允許執行這個指令嗎？", bot: "bot", line: "組件的資料來自執行這個指令，執行位置：", detail: "另外，打開詳細內容時會執行這個指令：",
  remembered: "這個資料夾會記住這個指令的允許，之後執行不再詢問。", waits: "指令要先允許才會執行", chip: "待允許", inWidgets: "打開組件看資料", loading: "讀取中…", sending: "送出中…",
  offline: "目前離線，連上後才能按", tooLarge: "指令太長或不完整，請在電腦上允許", gone: "這個組件已經不在了", changed: "指令剛剛改過，請再看一次",
  notDone: "電腦沒有完成", unsure: "沒收到回覆，可能已經允許", unread: "讀不到，稍後再試",
} : {
  allow: "Allow", cancel: "Cancel", title: "Allow this command to run?", bot: "bot", line: "This component gets its data by running this command in", detail: "and, for details when you open one, this command:",
  remembered: "Remembered for this command in this folder: it runs again without asking.", waits: "Its command has to be allowed before it runs", chip: "Allow?", inWidgets: "Its data is in the widgets", loading: "Loading…", sending: "Sending…",
  offline: "Offline: answer once connected", tooLarge: "The command is too long or incomplete here: allow it on the computer", gone: "This component is gone", changed: "The command just changed; read it again",
  notDone: "The computer did not do it", unsure: "No answer; it may be allowed", unread: "Could not load it; try again later",
};

export const ALLOW_ICON = "M12 3.5 5 6v6c0 4.2 3 7.3 7 8.5 4-1.2 7-4.3 7-8.5V6zM8.5 12l2.5 2.5 4.5-4.5";

/** The button where a component waits. */
export function allowButton(run: () => void, off: boolean): HTMLButtonElement {
  return h("button", { class: "allow-btn", disabled: off, onclick: run }, svg(ALLOW_ICON, ALLOW_WORDS.allow), h("span", {}, ALLOW_WORDS.allow));
}

interface Open {
  hostId: string;
  target: RemoteAllowTarget;
  /** Told once the computer has it allowed (by this answer, or already). */
  allowed: () => void;
  shown: RemoteAllow | null;
  /** Said under the card; with no `shown`, all there is to say. */
  said: string | null;
  armed: boolean;
  busy: boolean;
}

export class AllowSheet {
  readonly el: HTMLElement = h("div", { class: "allow-layer" });
  private at: Open | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: AllowDeps) {
    this.el.hidden = true;
    this.el.addEventListener("click", (event) => { if (event.target === this.el) this.close(); });
    window.addEventListener("keydown", (event) => { if (event.key === "Escape" && this.at) { event.stopPropagation(); this.close(); } }, true);
  }

  get open(): boolean { return this.at !== null; }

  /** Whether it asks about this bot of this host. */
  of(hostId: string | null, botId: string | null): boolean { return this.at?.hostId === hostId && this.at?.target.botId === botId; }

  show(hostId: string, target: RemoteAllowTarget, allowed: () => void): void {
    if (this.at) return;
    this.at = { hostId, target, allowed, shown: null, said: ALLOW_WORDS.loading, armed: false, busy: false };
    this.el.hidden = false;
    this.deps.opened(() => this.drop());
    this.paint();
    void this.read(this.at, null);
  }

  close(): void {
    if (!this.at) return;
    this.drop();
    this.deps.closed();
  }

  /** The host's connection may have changed. */
  update(): void { if (this.at) this.paint(); }

  private drop(): void {
    this.at = null;
    if (this.timer) clearTimeout(this.timer);
    this.el.hidden = true;
    this.el.replaceChildren();
  }

  /** `said`: why it is read again. */
  private async read(at: Open, said: string | null): Promise<void> {
    const answer = await this.deps.call<RemoteAllow>(at.hostId, "allow.read", at.target);
    if (this.at !== at) return;
    at.shown = null;
    at.armed = false;
    if (!answer.ok) {
      if (answer.error.code === "already_answered") { this.close(); at.allowed(); return; }
      at.said = answer.error.code === "too_large" ? ALLOW_WORDS.tooLarge : answer.error.code === "not_found" ? ALLOW_WORDS.gone
        : answer.error.code === "offline" || answer.error.code === "unavailable" ? ALLOW_WORDS.offline : ALLOW_WORDS.unread;
    } else {
      at.shown = answer.result;
      at.said = said;
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => { at.armed = true; if (this.at === at) this.paint(); }, this.deps.armMs ?? 500);
    }
    this.paint();
  }

  private async run(at: Open): Promise<void> {
    if (at.busy || !at.armed || !at.shown || !this.deps.live(at.hostId)) return;
    at.busy = true;
    at.said = null;
    this.paint();
    const answer = await this.deps.call<RemoteAllowRun>(at.hostId, "allow.run", { ...at.target, hash: at.shown.hash, key: actionKey() });
    const done = answer.ok ? answer.result.state === "allowed" : answer.error.code === "already_answered";
    // Allowed is told even when the sheet was closed while it was out: the component has news.
    if (done) { if (this.at === at) this.close(); at.allowed(); return; }
    if (this.at !== at) return;
    at.busy = false;
    if (!answer.ok && answer.error.code === "changed") { await this.read(at, ALLOW_WORDS.changed); return; }
    const unsure = answer.ok ? answer.result.state === "unconfirmed" : answer.error.code === "unconfirmed";
    at.said = unsure ? ALLOW_WORDS.unsure : !answer.ok && answer.error.code === "not_found" ? ALLOW_WORDS.gone
      : !answer.ok && answer.error.code === "too_large" ? ALLOW_WORDS.tooLarge : ALLOW_WORDS.notDone;
    // It may have run: not asked again from this sheet.
    if (unsure) at.shown = null;
    this.paint();
  }

  private paint(): void {
    const at = this.at;
    if (!at) return;
    const { shown } = at;
    const live = this.deps.live(at.hostId);
    const note = at.busy ? ALLOW_WORDS.sending : !live ? ALLOW_WORDS.offline : at.said;
    const body = shown ? [
      h("div", { class: "approval-who" }, h("b", {}, ...visible(shown.name)), ` · ${ALLOW_WORDS.bot} `, h("b", {}, ...visible(this.deps.botName(at.hostId, at.target.botId)))),
      h("div", { class: "approval-who" }, ALLOW_WORDS.line, " ", h("code", { class: "allow-folder" }, ...visible(shown.folder))),
      h("pre", { class: "approval-command" }, ...visible(shown.command)),
      ...(shown.detail === null ? [] : [h("div", { class: "approval-who" }, ALLOW_WORDS.detail), h("pre", { class: "approval-command allow-detail" }, ...visible(shown.detail))]),
      h("div", { class: "approval-state" }, ALLOW_WORDS.remembered),
    ] : [];
    const cancel = h("button", { class: "approval-btn allow-cancel", onclick: () => this.close() }, ALLOW_WORDS.cancel);
    const allow = shown ? [h("button", { class: "approval-btn main allow-run", disabled: !at.armed || at.busy || !live, onclick: () => { void this.run(at); } }, ALLOW_WORDS.allow)] : [];
    this.el.replaceChildren(h("div", { class: "ic approval open allow-card", role: "alertdialog", "aria-label": ALLOW_WORDS.title },
      h("div", { class: "ic-head" }, h("span", { class: "ico" }, svg(ALLOW_ICON, ALLOW_WORDS.title)), h("span", {}, ALLOW_WORDS.title)),
      h("div", { class: "ic-body allow-body" }, ...body, note ? h("div", { class: "approval-note", role: "status" }, note) : null),
      h("div", { class: "approval-row" }, cancel, ...allow)));
  }
}
