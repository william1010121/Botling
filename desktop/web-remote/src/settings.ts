// The Remote v1 page's settings (docs/remote-v1.md): this phone only. The paired computers (each with a sub page: state,
// pairing expiry, removal), adding one, the look (theme, chat text size), the chats kept here and the page's version. No
// host is asked for anything and none is told: it works with no network and with no computer paired. It lies over the
// page (a phone) or over the chat area (a wide window), so the chat under it keeps its layout; the system's back closes
// one level (back.ts).
import type { ConnState } from "./client";
import { h, svg, sync } from "./dom";
import { sizeText } from "./files";
import { TEXT_SIZES, THEMES, type Prefs, type TextSize } from "./store";
import type { UpdateResult } from "./update";

/** The ground of each theme (remote.css `--ground`), for the browser's own bars. */
const GROUND = { dark: "#0A0A0A", light: "#FCFCFC" };
/** Chat text and the composer against the standard size (remote.css `--chat-scale`; fields never go under 16 px). */
export const CHAT_SCALE: Record<TextSize, number> = { small: 0.875, standard: 1, large: 1.1875 };

/** Puts the choices on the document: the theme (remote.css `data-theme`, the browser's bars and fields) and the chat text size. */
export function applyLook(prefs: Prefs, doc: Document = document): void {
  const system = typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  const shown = prefs.theme === "system" ? system : prefs.theme;
  doc.documentElement.dataset.theme = shown;
  doc.documentElement.style.setProperty("--chat-scale", String(CHAT_SCALE[prefs.textSize]));
  for (const meta of doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    const own = meta.getAttribute("media")?.includes("light") ? "light" : "dark";
    meta.content = GROUND[prefs.theme === "system" ? own : prefs.theme];
  }
  const scheme = doc.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (scheme) scheme.content = prefs.theme === "system" ? "dark light" : prefs.theme;
}

const zh = typeof navigator !== "undefined" && /^zh/i.test(navigator.language);
export const SETTINGS_WORDS = zh ? {
  title: "設定", back: "返回", computers: "電腦", add: "加入電腦", look: "外觀", theme: "深淺色", themes: { system: "跟系統", light: "淺", dark: "深" },
  textSize: "聊天文字大小", sizes: { small: "小", standard: "標準", large: "大" }, phone: "這支手機", chats: "存下的聊天", clear: "清除存下的聊天",
  clearAsk: "清除這支手機存下的聊天？配對、草稿和還沒送出的訊息會保留。", clearFailed: "沒有清除成功", version: "頁面版本", check: "檢查更新",
  update: { checking: "檢查中…", current: "已是最新版本", reloading: "有新版本，重新載入中…", later: "有新版本，下次開啟時套用", failed: "無法檢查更新（沒有網路？）" },
  state: "連線狀態", expires: "配對到期日", remove: "移除這台電腦",
} : {
  title: "Settings", back: "Back", computers: "Computers", add: "Add a computer", look: "Appearance", theme: "Theme", themes: { system: "System", light: "Light", dark: "Dark" },
  textSize: "Chat text size", sizes: { small: "Small", standard: "Standard", large: "Large" }, phone: "This phone", chats: "Saved chats", clear: "Clear saved chats",
  clearAsk: "Clear the chats saved on this phone? Pairings, drafts and messages not yet sent are kept.", clearFailed: "Could not clear them", version: "Page version", check: "Check for updates",
  update: { checking: "Checking…", current: "Up to date", reloading: "New version: reloading…", later: "New version: applies next time the page opens", failed: "Could not check (no network?)" },
  state: "Connection", expires: "Pairing expires", remove: "Remove this computer",
};
const W = SETTINGS_WORDS;

export const GEAR = "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM10.3 3h3.4l.5 2.4 1.6.9 2.3-.8 1.7 3-1.8 1.6v1.8l1.8 1.6-1.7 3-2.3-.8-1.6.9-.5 2.4h-3.4l-.5-2.4-1.6-.9-2.3.8-1.7-3L6 11.900v-1.800L4.200 8.500l1.700-3 2.3.8 1.6-.9z";
const ICON = {
  back: "m14 6-6 6 6 6",
  right: "m10 7 5 5-5 5",
  down: "m7 10 5 5 5-5",
  computer: "M5 4h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM8 20h8M12 16v4",
  add: "M12 5v14M5 12h14",
  theme: "M12 3.500a8.500 8.500 0 1 0 0 17 8.500 8.500 0 0 0 0-17zM12 3.500v17M12 8h5M12 12h7M12 16h5",
  text: "M3 18 8 6l5 12M5 14h6M15 18l3-7 3 7M16 16h4",
  chats: "M5 5h14v11H10l-5 4z",
  trash: "M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12",
  version: "M12 3.500a8.500 8.500 0 1 0 0 17 8.500 8.500 0 0 0 0-17zM12 11v5M12 8v.100",
  check: "M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5",
  state: "M4 12h4l2-6 4 12 2-6h4",
  date: "M5 6h14v14H5zM5 10h14M9 4v4M15 4v4",
};

export interface SettingsHost { id: string; name: string; state: ConnState; words: string; expiresAt: number }
export interface SettingsDeps {
  history: { overlayOpened(close: () => void): void; overlayClosed(levels?: number): void };
  hosts(): SettingsHost[];
  prefs(): Prefs;
  setPrefs(prefs: Prefs): void;
  /** Asks first, then forgets the computer on this phone. */
  remove(hostId: string): void;
  /** The pairing card is shown here; `toggleAdd` shows or hides it. */
  adding(): boolean;
  toggleAdd(): void;
  /** The chats kept on this phone. */
  chats: { size(): Promise<number | null>; clear(): Promise<boolean> };
  confirm(text: string): boolean;
  version: string;
  checkUpdate?: () => Promise<UpdateResult>;
  /** The page is drawn again (the pairing card and notices move with the settings page). */
  changed(): void;
}

export class SettingsPage {
  readonly el: HTMLElement;
  /** Where the page's notice and pairing card show while this page is open. */
  readonly notice = h("div", { class: "slot" });
  readonly pair = h("div", { class: "slot set-pair" });
  /** The computer whose sub page is open. */
  private hostId: string | null = null;
  private shown = false;
  private size: number | null = null;
  private clearFailed = false;
  private update: UpdateResult | "checking" | null = null;
  private readonly title = h("h1", { class: "set-title" });
  private readonly main: HTMLElement;
  private readonly sub = h("div", { class: "set-sub" });
  private readonly computers = h("div", { class: "set-group" });
  private readonly add: HTMLButtonElement;
  private readonly theme: HTMLSelectElement;
  private readonly textSize: HTMLSelectElement;
  private readonly chatsSize = h("span", { class: "set-value set-chats-size" });
  private readonly clear: HTMLButtonElement;
  private readonly status = h("p", { class: "set-status", role: "status" });
  private readonly body: HTMLElement;

  constructor(private readonly deps: SettingsDeps) {
    this.add = h("button", { class: "set-row set-add", onclick: () => deps.toggleAdd() }, svg(ICON.add, W.add), h("span", { class: "set-label" }, W.add));
    const select = <T extends string>(cls: string, label: string, values: readonly T[], words: Record<T, string>, pick: (value: T) => void) => {
      const el = h("select", { class: cls, "aria-label": label }, ...values.map((value) => h("option", { value }, words[value])));
      el.addEventListener("change", () => { const value = values.find((one) => one === el.value); if (value) pick(value); });
      return el;
    };
    this.theme = select("set-theme", W.theme, THEMES, W.themes, (theme) => deps.setPrefs({ ...deps.prefs(), theme }));
    this.textSize = select("set-text-size", W.textSize, TEXT_SIZES, W.sizes, (textSize) => deps.setPrefs({ ...deps.prefs(), textSize }));
    const choice = (icon: string, label: string, control: HTMLSelectElement) => h("label", { class: "set-row" }, svg(icon, label), h("span", { class: "set-label" }, label),
      h("span", { class: "set-select" }, control, svg(ICON.down, label)));
    this.clear = h("button", { class: "set-act set-clear", title: W.clear, "aria-label": W.clear, onclick: () => { void this.clearChats(); } }, svg(ICON.trash, W.clear));
    const check = h("button", { class: "set-act set-check", title: W.check, "aria-label": W.check, onclick: () => { void this.checkUpdate(); } }, svg(ICON.check, W.check));
    const section = (title: string, ...rows: Node[]) => [h("h2", { class: "set-sec" }, title), ...rows];
    this.main = h("div", { class: "set-main" },
      ...section(W.computers, this.computers, this.pair),
      ...section(W.look, h("div", { class: "set-group" }, choice(ICON.theme, W.theme, this.theme), choice(ICON.text, W.textSize, this.textSize))),
      ...section(W.phone, h("div", { class: "set-group" },
        h("div", { class: "set-row" }, svg(ICON.chats, W.chats), h("span", { class: "set-label" }, W.chats), this.chatsSize, this.clear),
        h("div", { class: "set-row" }, svg(ICON.version, W.version), h("span", { class: "set-label" }, W.version), h("span", { class: "set-value set-version" }, deps.version), check)),
      this.status));
    this.body = h("div", { class: "set-body" }, this.notice, this.main, this.sub);
    this.el = h("div", { class: "settings", role: "dialog", "aria-label": W.title, tabindex: "-1" },
      h("div", { class: "set-bar" }, h("button", { class: "set-back", title: W.back, "aria-label": W.back, onclick: () => this.back() }, svg(ICON.back, W.back)), this.title, h("span", { class: "set-balance" })),
      this.body);
    this.el.hidden = true;
    this.el.addEventListener("keydown", (event) => { if (event.key === "Escape") this.back(); });
  }

  get open(): boolean { return this.shown; }

  /** Opens at its first level (from a sub page: back to it). */
  show(): void {
    if (this.shown) { if (this.hostId !== null) this.back(); return; }
    this.shown = true;
    this.update = null;
    this.clearFailed = false;
    this.el.hidden = false;
    this.deps.history.overlayOpened(() => this.closed());
    this.deps.changed();
    this.body.scrollTop = 0;
    this.el.focus({ preventScroll: true });
    void this.readSize();
  }

  /** One level back: the sub page, then the page. */
  back(): void {
    if (!this.shown) return;
    this.deps.history.overlayClosed();
    if (this.hostId !== null) this.closeHost();
    else this.closed();
  }

  /** Every level at once (a chat was picked beside it). */
  dismiss(): void {
    if (!this.shown) return;
    this.deps.history.overlayClosed(this.hostId !== null ? 2 : 1);
    this.hostId = null;
    this.closed();
  }

  private closed(): void {
    this.shown = false;
    this.hostId = null;
    this.el.hidden = true;
    // A pairing card opened here goes with the page: it must not turn up over the bot list.
    if (this.deps.adding()) this.deps.toggleAdd();
    this.deps.changed();
  }

  private openHost(hostId: string): void {
    this.hostId = hostId;
    this.deps.history.overlayOpened(() => this.closeHost());
    this.deps.changed();
    this.body.scrollTop = 0;
    this.el.focus({ preventScroll: true });
  }

  private closeHost(): void {
    this.hostId = null;
    this.deps.changed();
  }

  /** Draws what shows from what is so now (the page calls it with each of its own redraws while this is open). */
  render(): void {
    if (!this.shown) return;
    const hosts = this.deps.hosts();
    const host = hosts.find((item) => item.id === this.hostId);
    // Removed (here or in another way): its sub page goes.
    if (this.hostId !== null && !host) { this.deps.history.overlayClosed(); this.hostId = null; }
    this.title.textContent = host ? host.name : W.title;
    this.main.hidden = host !== undefined;
    this.sub.hidden = host === undefined;
    const dot = (item: SettingsHost) => h("span", { class: `dot ${item.state}`, "aria-hidden": "true" });
    sync(this.computers, [...hosts.map((item) => h("button", { class: "set-row set-host", "data-host": item.id, onclick: () => this.openHost(item.id) },
      svg(ICON.computer, W.computers), h("span", { class: "set-label" }, item.name), h("span", { class: "set-value" }, dot(item), item.words), svg(ICON.right, item.name))), this.add]);
    this.add.setAttribute("aria-expanded", String(this.deps.adding()));
    const info = (icon: string, label: string, ...value: Array<Node | string>) => h("div", { class: "set-row" }, svg(icon, label), h("span", { class: "set-label" }, label), h("span", { class: "set-value" }, ...value));
    sync(this.sub, !host ? [] : [
      h("div", { class: "set-group", "data-wrap": "info" },
        info(ICON.state, W.state, dot(host), host.words),
        info(ICON.date, W.expires, host.expiresAt > 0 ? new Date(host.expiresAt).toLocaleDateString(zh ? "zh-TW" : "en", { year: "numeric", month: "short", day: "numeric" }) : "—")),
      h("div", { class: "set-group", "data-wrap": "remove" },
        h("button", { class: "set-row set-remove", "data-host": host.id, onclick: () => this.deps.remove(host.id) }, svg(ICON.trash, W.remove), h("span", { class: "set-label" }, W.remove))),
    ]);
    const prefs = this.deps.prefs();
    this.theme.value = prefs.theme;
    this.textSize.value = prefs.textSize;
    this.chatsSize.textContent = this.size === null ? "—" : sizeText(this.size);
    this.clear.disabled = this.size === 0;
    this.status.textContent = this.clearFailed ? W.clearFailed : this.update ? W.update[this.update] : "";
  }

  private async readSize(): Promise<void> {
    this.size = await this.deps.chats.size();
    this.render();
  }

  private async clearChats(): Promise<void> {
    if (!this.deps.confirm(W.clearAsk)) return;
    this.clearFailed = !(await this.deps.chats.clear());
    this.size = await this.deps.chats.size();
    this.update = null;
    this.render();
  }

  private async checkUpdate(): Promise<void> {
    if (this.update === "checking" || !this.deps.checkUpdate) return;
    this.update = "checking";
    this.clearFailed = false;
    this.render();
    this.update = await this.deps.checkUpdate();
    this.render();
  }
}
