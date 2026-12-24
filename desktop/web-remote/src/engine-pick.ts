// Remote v1 page: which engine the open bot's messages go to (docs/remote-v1.md "Choosing the engine"). The current
// engine's mark sits at the composer's left; a tap opens the bot's engines. As the Mac composer's pick: it changes the
// bot's recipient from now on (`bot.answer`), and every message written carries the one shown (`chat.send`'s `to`). After
// a change the page shows its value until a chat asked for since has come. Nothing is changed while the computer is away.
import type { RemoteChat, RemoteEngine } from "../../src/remote/wire";
import type { CallResult } from "./client";
import { h, sync } from "./dom";

const zh = typeof navigator !== "undefined" && /^zh/i.test(navigator.language);
const W = zh
  ? { title: "回答者", changed: "電腦上剛改過，已顯示目前的值", unconfirmed: "不確定有沒有改成功，以電腦上的值為準", offline: "離線中，無法修改", off: "這個 bot 已經沒有開這個引擎", refused: "回答者未切換：電腦沒有接受" }
  : { title: "Answer with", changed: "Just changed on the computer; showing its value", unconfirmed: "Not sure it changed; the computer's value is what counts", offline: "Offline: nothing can be changed", off: "That engine is no longer on for this bot", refused: "Not changed: the computer did not take it" };

export interface EnginePickTarget {
  hostId: string; botId: string;
  answer: NonNullable<RemoteChat["answer"]>;
  /** Live, and what shows is this connection's: only then can it be changed. */
  live: boolean;
  /** When the chat shown was asked for. */
  chatAsked: number;
}
export interface EnginePickDeps {
  call(hostId: string, args: { botId: string; engine: RemoteEngine; was: RemoteEngine }): Promise<CallResult>;
  icon(engine: RemoteEngine): { name: string; icon: SVGSVGElement | null };
  /** A change was answered: the chat is read again. */
  chatAgain(hostId: string, botId: string): void;
  say(words: string, hostId: string): void;
  now(): number;
}

function tick(): HTMLElement {
  const box = h("span", { class: "pick-tick", "aria-hidden": "true" });
  // Our own fixed markup only.
  box.innerHTML = `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>`;
  return box;
}

export class EnginePick {
  readonly el: HTMLElement;
  private readonly button: HTMLButtonElement;
  private readonly menu: HTMLElement;
  private target: EnginePickTarget | null = null;
  private open = false;
  /** By chat: the pick on its way (`at` null) or answered and not yet brought by a chat. */
  private readonly held = new Map<string, { value: RemoteEngine; at: number | null }>();
  private shown: RemoteEngine | null = null;

  constructor(private readonly deps: EnginePickDeps) {
    this.button = h("button", { class: "pick-btn", "aria-haspopup": "menu", onclick: () => { if (this.target?.live) { this.open = !this.open; this.draw(); } } });
    this.menu = h("div", { class: "pick-menu", role: "menu", "aria-label": W.title });
    this.menu.hidden = true;
    this.el = h("div", { class: "pick-engine" }, this.menu, this.button);
    this.el.hidden = true;
    // A tap takes no focus: the keyboard stays up and a composition is not cut.
    this.el.addEventListener("pointerdown", (event) => event.preventDefault());
    document.addEventListener("keydown", (event) => { if (event.key === "Escape") this.close(); });
    document.addEventListener("pointerdown", (event) => { if (this.open && !this.el.contains(event.target as Node)) this.close(); }, true);
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.draw();
  }

  /** The open chat as the page holds it now (null: no choice to show). */
  show(target: EnginePickTarget | null): void {
    const before = this.target;
    this.target = target;
    if (!target || !target.live || before?.hostId !== target.hostId || before.botId !== target.botId) this.open = false;
    if (target) {
      const key = `${target.hostId}/${target.botId}`;
      const held = this.held.get(key);
      if (held && held.at !== null && (target.answer.to === held.value || target.chatAsked >= held.at || !target.answer.engines.includes(held.value))) this.held.delete(key);
    }
    this.draw();
  }

  /** The engine a message written now in that chat is for; undefined: no choice is shown there. */
  value(hostId: string, botId: string): RemoteEngine | undefined {
    const target = this.target;
    if (!target || target.hostId !== hostId || target.botId !== botId) return undefined;
    return this.held.get(`${hostId}/${botId}`)?.value ?? target.answer.to;
  }

  private async pick(engine: RemoteEngine): Promise<void> {
    const target = this.target;
    if (!target?.live) return;
    const { hostId, botId } = target;
    const key = `${hostId}/${botId}`;
    const was = this.value(hostId, botId)!;
    this.open = false;
    if (engine === was || this.held.get(key)?.at === null) { this.draw(); return; }
    const mine = { value: engine, at: null as number | null };
    this.held.set(key, mine);
    this.draw();
    const answer = await this.deps.call(hostId, { botId, engine, was });
    if (answer.ok) mine.at = this.deps.now();
    else {
      this.held.delete(key);
      const { code } = answer.error;
      this.deps.say(code === "changed" ? W.changed : code === "unconfirmed" || code === "timeout" ? W.unconfirmed
        : code === "offline" ? W.offline : code === "engine_off" ? W.off : W.refused, hostId);
    }
    this.draw();
    this.deps.chatAgain(hostId, botId);
  }

  private draw(): void {
    const target = this.target;
    this.el.hidden = !target;
    if (!target) { this.menu.hidden = true; this.shown = null; return; }
    const current = this.value(target.hostId, target.botId)!;
    const busy = this.held.get(`${target.hostId}/${target.botId}`)?.at === null;
    const label = `${W.title} · ${this.deps.icon(current).name}`;
    this.button.title = label;
    this.button.setAttribute("aria-label", label);
    this.button.setAttribute("aria-expanded", String(this.open));
    this.button.setAttribute("aria-busy", String(busy));
    this.button.disabled = !target.live;
    // Only on a change: a redraw between a finger's press and lift must not take what is pressed away.
    if (this.shown !== current) { this.shown = current; const { icon } = this.deps.icon(current); this.button.replaceChildren(...(icon ? [icon] : [])); }
    this.menu.hidden = !this.open;
    if (!this.open) return;
    sync(this.menu, target.answer.engines.map((engine) => {
      const { name, icon } = this.deps.icon(engine);
      return h("button", {
        class: "pick-row", role: "menuitemradio", "aria-checked": String(engine === current), "data-key": engine,
        ...(busy ? { disabled: true } : {}), onclick: () => { void this.pick(engine); },
      }, icon, h("span", { class: "pick-name" }, name), engine === current ? tick() : null);
    }));
  }
}
