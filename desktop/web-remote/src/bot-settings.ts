// Remote v1 page: the settings of one bot, opened from its name at the top of its chat (docs/remote-v1.md "One bot's
// settings"). The page holds no setting of its own: it shows what the computer answers, one change at a time, and after
// each (also a refused or unclear one) reads again. Nothing is changed, or kept to be sent, while the computer is not
// live. The parts are the settings page's (settings.ts, remote.css `.set-*`); it closes with the system's back.
import type { PrefField, RemoteBotSettings, RemoteEffort, RemoteEngine, RemoteEngineSettings } from "../../src/remote/wire";
import type { CallResult } from "./client";
import { h, svg, sync } from "./dom";

const zh = typeof navigator !== "undefined" && /^zh/i.test(navigator.language);
export const BOT_WORDS = zh ? {
  title: "Bot 設定", back: "返回", models: "模型", later: "下次回覆起生效", list: "清單", primary: "主要",
  model: "Bot 模型", effort: "思考強度", workerModel: "Worker 模型", workerEffort: "Worker 思考強度", pin: "釘選", idle: "收進 Idle",
  auto: "預設", same: "同 Bot", routed: "依電腦的 worker 分派", noModels: "讀不到模型清單", loading: "讀取中",
  offline: "離線中，無法修改", changed: "電腦上剛改過，已顯示目前的值", failed: "沒有改成功",
  unconfirmed: "不確定有沒有改成功，以電腦上的值為準", unread: "讀不到設定", retry: "再讀一次",
} : {
  title: "Bot settings", back: "Back", models: "Model", later: "Applies from the next reply", list: "List", primary: "Primary",
  model: "Bot model", effort: "Thinking effort", workerModel: "Worker model", workerEffort: "Worker effort", pin: "Pin", idle: "Move to Idle",
  auto: "Default", same: "Same as bot", routed: "Set by the computer's worker routing", noModels: "Model list unavailable", loading: "Loading",
  offline: "Offline: nothing can be changed", changed: "Just changed on the computer; showing its value", failed: "Not changed",
  unconfirmed: "Not sure it changed; the computer's value is what counts", unread: "Could not read the settings", retry: "Read again",
};
const W = BOT_WORDS;
/** While an engine's list is still being read: how soon the page reads again, and how often at most (past 20 s of discovery). */
export const LIST_AGAIN_MS = 700;
const LIST_TRIES = 40;

const ICON = {
  back: "m14 6-6 6 6 6",
  down: "m7 10 5 5 5-5",
  model: "M12 3l8 4.500v9L12 21l-8-4.500v-9zM4 7.500l8 4.500 8-4.500M12 12v9",
  effort: "M5 19v-5M10 19v-8M15 19V8M20 19V5",
  worker: "M9 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM3 20c0-4 2.500-7 6-7s6 3 6 7M16 4a3 3 0 0 1 0 6M17 13c2.500.500 4 3 4 7",
  pin: "M9 4h6l-1 6 3 3v2H7v-2l3-3zM12 15v6",
  idle: "M19 14.500A8 8 0 0 1 9.500 5 8 8 0 1 0 19 14.500z",
  noNet: "M3 3l18 18M8.500 16a5 5 0 0 1 7 0M5 12.500a10 10 0 0 1 5-2.800M19 12.500a10 10 0 0 0-3-2.100M12 19.500v.100",
  info: "M12 3.500a8.500 8.500 0 1 0 0 17 8.500 8.500 0 0 0 0-17zM12 11v5M12 8v.100",
  retry: "M20 12a8 8 0 1 1-2.300-5.600M20 4v5h-5",
};

export interface BotTarget { hostId: string; botId: string }
const keyOf = (target: BotTarget) => `${target.hostId}\n${target.botId}`;
/** An engine whose list is still being read keeps the names the page already had. */
function withShownLists(next: RemoteBotSettings, shown: RemoteBotSettings | null): RemoteBotSettings {
  return { ...next, engines: next.engines.map((engine) => {
    const before = engine.loading ? shown?.engines.find((one) => one.engine === engine.engine) : undefined;
    return before?.models.length ? { ...engine, models: before.models, ...(before.routed && engine.routed ? { routed: before.routed } : {}) } : engine;
  }) };
}
/** What the page asks of the host the bot is on, as it is now. */
export interface BotSettingsHost {
  /** The connection is live and the agent offers these ops. */
  live: boolean;
  /** Live, and the agent offers no such thing (an older one took over): the page goes. */
  older: boolean;
  name: string;
  call<T>(op: string, args: unknown): Promise<CallResult<T>>;
}
export interface BotSettingsDeps {
  history: { overlayOpened(close: () => void): void; overlayClosed(levels?: number): void };
  /** Null: the computer or the bot is gone (removed, revoked, not in the list any more). */
  host(target: BotTarget): BotSettingsHost | null;
  engineIcon(engine: RemoteEngine): { name: string; icon: Node | null };
  /** A pin or Idle change was answered: the bot list is read again. */
  listChanged(hostId: string): void;
  /** The page is drawn again. */
  changed(): void;
}

type Message = "" | "changed" | "failed" | "unconfirmed" | "offline";

export class BotSettingsPage {
  readonly el: HTMLElement;
  private target: BotTarget | null = null;
  private data: RemoteBotSettings | null = null;
  /** `data` was read since the connection last dropped or a change was sent: only then can it be changed. */
  private fresh = false;
  private saving = false;
  private reading: Promise<void> | null = null;
  private again = false;
  private down = false;
  private unread = false;
  private message: Message = "";
  /** The choice being sent: it is what its row shows until the computer has answered. */
  private sent: { key: string; value: string | boolean | null } | null = null;
  /** What each bot's page last showed, in memory only: a page opens with it, locked until read again. */
  private readonly last = new Map<string, RemoteBotSettings>();
  private later: ReturnType<typeof setTimeout> | null = null;
  private tries = 0;
  private readonly title = h("h1", { class: "set-title" });
  private readonly status = h("div", { class: "bot-status" });
  private readonly content = h("div", { class: "bot-content" });
  private readonly body: HTMLElement;

  constructor(private readonly deps: BotSettingsDeps) {
    this.body = h("div", { class: "set-body" }, this.status, this.content);
    this.el = h("div", { class: "settings bot-settings", role: "dialog", "aria-label": W.title, tabindex: "-1" },
      h("div", { class: "set-bar" }, h("button", { class: "set-back", title: W.back, "aria-label": W.back, onclick: () => this.back() }, svg(ICON.back, W.back)), this.title, h("span", { class: "set-balance" })),
      this.body);
    this.el.hidden = true;
    this.el.addEventListener("keydown", (event) => { if (event.key === "Escape") this.back(); });
  }

  get open(): boolean { return this.target !== null; }

  show(target: BotTarget, name: string): void {
    if (this.target) return;
    this.reset();
    this.target = target;
    this.data = this.last.get(keyOf(target)) ?? null;
    this.title.textContent = name;
    this.el.hidden = false;
    this.deps.history.overlayOpened(() => this.closed());
    this.deps.changed();
    this.body.scrollTop = 0;
    this.el.focus({ preventScroll: true });
    void this.read();
  }

  back(): void {
    if (!this.target) return;
    this.deps.history.overlayClosed();
    this.closed();
  }

  /** Closed by the page (another chat, the list, the bot gone): no redraw is asked for. */
  dismiss(): void {
    if (!this.target) return;
    this.deps.history.overlayClosed();
    this.hide();
  }

  /** The computer was removed or this device revoked: nothing of it is kept. */
  forget(hostId: string): void {
    for (const key of [...this.last.keys()]) if (key.startsWith(`${hostId}\n`)) this.last.delete(key);
    if (this.target?.hostId === hostId) { this.data = null; this.fresh = false; }
  }

  /** The computer said something of this host changed (`bots` null: anything). */
  hostChanged(hostId: string): void {
    if (this.target?.hostId === hostId) void this.read();
  }

  render(): void {
    const target = this.target;
    if (!target) return;
    const host = this.deps.host(target);
    if (!host || host.older) { this.dismiss(); return; }
    if (!host.live) { this.down = true; this.fresh = false; }
    else if (this.down) { this.down = false; void this.read(); }
    this.draw(host);
  }

  private closed(): void {
    this.hide();
    this.deps.changed();
  }

  private hide(): void {
    this.target = null;
    this.el.hidden = true;
    this.reset();
  }

  private reset(): void {
    this.data = null;
    this.fresh = this.saving = this.again = this.down = this.unread = false;
    this.reading = null;
    this.message = "";
    this.sent = null;
    if (this.later) clearTimeout(this.later);
    this.later = null;
    this.tries = 0;
    this.content.replaceChildren();
    this.status.replaceChildren();
  }

  /** One read at a time; a change told during it reads once more. Answers for a page since closed are dropped. */
  private read(): Promise<void> {
    if (this.reading) { this.again = true; return this.reading; }
    const target = this.target;
    const host = target && this.deps.host(target);
    if (!target || !host?.live) return Promise.resolve();
    const reading: Promise<void> = (async () => {
      do {
        this.again = false;
        const answer = await host.call<RemoteBotSettings>("bot.settings", { botId: target.botId });
        if (this.target !== target) return;
        const live = this.deps.host(target)?.live === true;
        this.unread = !answer.ok;
        // An answer from before a drop is not what is so now.
        if (answer.ok) {
          this.data = withShownLists(answer.result, this.data);
          this.last.set(keyOf(target), this.data);
          this.fresh = live && !this.down;
          this.readLater(target);
        } else {
          this.fresh = false;
          // Not this device's to see any more: it keeps nothing of it.
          if (["revoked", "not_found", "forbidden"].includes(answer.error.code)) { this.last.delete(keyOf(target)); this.data = null; }
        }
        this.deps.changed();
      } while (this.again);
    })().finally(() => { if (this.reading === reading) this.reading = null; });
    this.reading = reading;
    return reading;
  }

  /** A list the computer is still reading: read again shortly. */
  private readLater(target: BotTarget): void {
    if (!this.data?.engines.some((engine) => engine.loading)) { this.tries = 0; return; }
    if (this.later || this.tries >= LIST_TRIES) return;
    this.tries++;
    this.later = setTimeout(() => {
      this.later = null;
      if (this.target === target) void this.read();
    }, LIST_AGAIN_MS);
  }

  /** One change. Ignored while another is out or what shows is not fresh (repeated taps). */
  private async change(op: "bot.configure" | "bot.pin" | "bot.idle", args: Record<string, unknown>): Promise<void> {
    const target = this.target;
    const host = target && this.deps.host(target);
    if (!target || !host?.live || !this.fresh || this.saving) { this.deps.changed(); return; }
    this.saving = true;
    this.message = "";
    this.sent = { key: op === "bot.configure" ? `${String(args.engine)}:${String(args.field)}` : op.slice(4), value: args.value as string | boolean | null };
    this.deps.changed();
    const answer = await host.call(op, { botId: target.botId, ...args });
    if (this.target !== target) return;
    if (!answer.ok) {
      const code = answer.error.code;
      this.message = code === "changed" ? "changed" : code === "unconfirmed" || code === "timeout" ? "unconfirmed" : code === "offline" ? "offline" : "failed";
    }
    if (op !== "bot.configure") this.deps.listChanged(target.hostId);
    this.fresh = false;
    // A read already out may hold the value from before this change.
    await this.reading;
    if (this.target !== target) return;
    await this.read();
    if (this.target !== target) return;
    this.saving = false;
    this.sent = null;
    this.deps.changed();
  }

  private draw(host: BotSettingsHost): void {
    const data = this.data;
    const can = host.live && this.fresh && !this.saving;
    const line = (cls: string, icon: string, text: string) => h("p", { class: `bot-note ${cls}`, role: "status" }, svg(icon, text), h("span", {}, text));
    const status: Node[] = [];
    if (!host.live) status.push(line("offline", ICON.noNet, W.offline));
    else if (this.message && this.message !== "offline") status.push(line(this.message, ICON.info, W[this.message]));
    if (host.live && this.unread && !this.reading) {
      status.push(h("p", { class: "bot-note unread", role: "status" }, svg(ICON.info, W.unread), h("span", {}, W.unread),
        h("button", { class: "set-act bot-retry", title: W.retry, "aria-label": W.retry, onclick: () => { void this.read().then(() => this.deps.changed()); this.deps.changed(); } }, svg(ICON.retry, W.retry))));
    } else if (host.live && !data) status.push(h("p", { class: "bot-note loading", role: "status" }, h("span", {}, W.loading)));
    sync(this.status, status);
    this.el.setAttribute("aria-busy", String(this.saving || this.reading !== null));
    if (!data) { sync(this.content, []); return; }

    // The rows are made anew and put in place by key, so a redraw leaves a focused or open menu where it is.
    const nodes: Node[] = [h("h2", { class: "set-sec" }, W.models, h("span", { class: "bot-later" }, W.later))];
    const many = data.engines.length > 1;
    data.engines.forEach((engine, index) => nodes.push(this.engineGroup(engine, many, index === 0, can)));
    if (data.list) {
      const { pinned, idle } = data.list;
      const toggle = (key: "pin" | "idle", on: boolean, enabled: boolean) => h("button", {
        class: `set-row bot-switch bot-${key}`, role: "switch", "aria-checked": String(on), "data-key": key,
        ...(enabled ? {} : { disabled: true }),
      }, svg(ICON[key], W[key]), h("span", { class: "set-label" }, W[key]), h("span", { class: "switch", "aria-hidden": "true" }));
      const shown = (key: string, value: boolean) => this.sent?.key === key ? this.sent.value === true : value;
      const pin = toggle("pin", shown("pin", pinned), can && idle !== true);
      nodes.push(h("h2", { class: "set-sec" }, W.list), h("div", { class: "set-group bot-list", "data-wrap": "list" },
        pin, ...(idle === undefined ? [] : [toggle("idle", shown("idle", idle), can)])));
    }
    sync(this.content, nodes);
    // Listeners are put on the nodes that stayed, reading what shows now.
    for (const button of this.content.querySelectorAll<HTMLButtonElement>(".bot-switch")) {
      button.onclick = () => {
        const was = button.getAttribute("aria-checked") === "true";
        void this.change(button.dataset.key === "pin" ? "bot.pin" : "bot.idle", { value: !was, was });
      };
    }
    for (const select of this.content.querySelectorAll<HTMLSelectElement>("select")) {
      // What was read, also after a choice that was not taken.
      select.value = select.dataset.value ?? "";
      select.onchange = () => {
        const { engine, field, value } = select.dataset;
        void this.change("bot.configure", { engine, field, value: select.value || null, was: value || null });
      };
    }
  }

  private engineGroup(engine: RemoteEngineSettings, many: boolean, primary: boolean, can: boolean): HTMLElement {
    const look = this.deps.engineIcon(engine.engine);
    const row = (field: PrefField, icon: string, control: Node, sub?: string) => h("label", { class: "set-row", "data-wrap": `${engine.engine}-${field}` },
      svg(icon, W[field]), h("span", { class: "set-label" }, W[field], sub ? h("span", { class: "bot-sub" }, sub) : null), control);
    const menu = (field: PrefField, held: string | null, empty: string, options: Array<{ id: string; name: string }>, enabled: boolean) => {
      const value = this.sent?.key === `${engine.engine}:${field}` ? this.sent.value as string | null : held;
      const all = [{ id: "", name: empty }, ...options, ...(value && !options.some((one) => one.id === value) ? [{ id: value, name: value }] : [])];
      return h("span", { class: "set-select", "data-wrap": "select" },
        h("select", { "aria-label": `${look.name} ${W[field]}`, "data-engine": engine.engine, "data-field": field, "data-value": value ?? "", ...(enabled ? {} : { disabled: true }) },
          ...all.map((one) => h("option", { value: one.id }, one.name))),
        svg(ICON.down, W[field]));
    };
    const effort = (field: "effort" | "workerEffort", value: RemoteEffort, empty: string) => value.fixed
      ? h("span", { class: "set-value bot-fixed" }, value.value ?? empty)
      : menu(field, value.value, empty, value.levels.map((level) => ({ id: level, name: level })), can && !engine.loading);
    const models = engine.loading ? W.loading : engine.noModels ? W.noModels : undefined;
    // With its list still out, this engine's menus wait: the levels depend on the model's entry.
    const ready = can && !engine.loading;
    return h("div", { class: "set-group bot-engine", "data-wrap": `engine-${engine.engine}`, "data-engine": engine.engine },
      many ? h("div", { class: "set-row bot-engine-head" }, look.icon ?? "", h("span", { class: "set-label" }, look.name), primary ? h("span", { class: "bot-primary" }, W.primary) : null) : null,
      row("model", ICON.model, menu("model", engine.model, W.auto, engine.models, ready && !engine.noModels), models),
      row("effort", ICON.effort, effort("effort", engine.effort, W.auto)),
      engine.routed
        ? row("workerModel", ICON.worker, h("span", { class: "set-value bot-routed" }, this.deps.engineIcon(engine.routed.engine).icon ?? "", h("span", {}, engine.routed.name ?? W.auto)), W.routed)
        : row("workerModel", ICON.worker, menu("workerModel", engine.workerModel ?? null, W.same, engine.models, ready && !engine.noModels)),
      engine.workerEffort ? row("workerEffort", ICON.effort, effort("workerEffort", engine.workerEffort, W.same)) : null);
  }
}
