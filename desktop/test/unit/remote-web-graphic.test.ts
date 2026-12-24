// @vitest-environment jsdom
// The Remote v1 page's visual replies button (web-remote/src/graphic.ts): there only with an agent that says `graphic`,
// the Mac's words and icons, the computer's state, one change at a time from the value shown, and nothing while offline.
// Scripted host; no network, no window.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cards as en } from "../../../Web/src/locales/en/cards";
import { cards as zhHant } from "../../../Web/src/locales/zh-Hant/cards";
import { RemoteApp } from "../../web-remote/src/app";
import type { Nav } from "../../web-remote/src/back";
import type { CallResult, HostConnection, HostConnectionOptions, Pairing } from "../../web-remote/src/client";
import { MAC_ICONS, MAC_WORDS } from "../../web-remote/src/graphic";
import { MemoryKeyValue, PageStore } from "../../web-remote/src/store";
import type { RemoteGraphic } from "../../src/remote/wire";

const pairing: Pairing = { hostId: "H1", hostName: "Studio", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: Date.UTC(2027, 5, 20, 12) };
const bot = { id: "B1", name: "alpha", role: "bot", avatar: "", parent: null, phase: "awake", working: false, unread: 0, approvals: 0, problem: null, job: null, doing: null, workers: [] };

const apps: RemoteApp[] = [];
function mount(options: { graphic?: boolean; shown?: RemoteGraphic } = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const store = new PageStore(new MemoryKeyValue());
  store.savePairing(pairing);
  let pop: () => void = () => undefined;
  const nav: Nav = { push: () => undefined, back: () => { queueMicrotask(() => pop()); }, onPop: (run) => { pop = run; } };
  const host = { shown: options.shown ?? { on: false } as RemoteGraphic, calls: [] as Array<{ op: string; args: Record<string, unknown> }>,
    answer: null as null | (() => Promise<CallResult>), online: true, said: [] as Array<{ botId: unknown; text: unknown }> };
  let wire!: HostConnectionOptions;
  const app = new RemoteApp(root, {
    store, nav, url: "ws://relay.test/ws", pair: async () => pairing, takeFragment: () => "", listGapMs: 0, readGapMs: 0, viewport: null, visible: () => true, frame: (run) => run(), version: "v-test",
    connect: (_pairing, connOptions: HostConnectionOptions) => {
      wire = connOptions;
      return {
        features: 1,
        reads: true,
        get graphic() { return host.online && options.graphic !== false; },
        start() { connOptions.onState?.("live"); connOptions.onChanged?.(null); },
        stop() {}, resume() {},
        call(op: string, args: Record<string, unknown>): Promise<CallResult> {
          if (op === "bots.list") return Promise.resolve({ ok: true, result: { bots: [{ ...bot, graphic: { ...host.shown } }], waiting: [] } });
          if (op === "chat.read") return Promise.resolve({ ok: true, result: { botId: "B1", more: false, running: null, lines: [] } });
          if (op === "chat.send") { host.said.push({ botId: args.botId, text: args.text }); return Promise.resolve({ ok: true, result: { messageId: "m1" } }); }
          if (op === "bot.graphic") {
            host.calls.push({ op, args });
            if (host.answer) return host.answer();
            const field = args.field === "graphicMode" ? "on" : args.field === "polishedMode" ? "polished" : "slides";
            host.shown = { ...host.shown, [field]: args.value as boolean } as RemoteGraphic;
            return Promise.resolve({ ok: true, result: { botId: "B1" } });
          }
          return Promise.resolve({ ok: false, error: { code: "not_found", message: "" } });
        },
      } as unknown as HostConnection;
    },
  });
  apps.push(app);
  const el = <T extends Element = HTMLElement>(query: string) => root.querySelector<T & HTMLElement>(query)!;
  return {
    root, host, app, el,
    button: () => el<HTMLButtonElement>(".vis-btn"),
    rows: () => [...root.querySelectorAll<HTMLButtonElement>(".vis-row")],
    row: (field: string) => el<HTMLButtonElement>(`.vis-row[data-field="${field}"]`),
    state: (state: "live" | "offline") => { host.online = state === "live"; wire.onState?.(state); },
    notice: () => wire.onChanged?.(null),
  };
}

async function until(check: () => unknown, what = "condition"): Promise<void> {
  for (let i = 0; i < 400; i++) { if (check()) return; await new Promise((resolve) => setTimeout(resolve, 5)); }
  throw new Error(`timed out: ${what}`);
}

/** The app on B1's chat, its list read. */
async function open(options: Parameters<typeof mount>[0] = {}) {
  const world = mount(options);
  await until(() => world.el(".bot"), "the list");
  world.app.openChat("B1");
  await until(() => world.el(".composer-input"), "the chat");
  return world;
}

afterEach(() => { for (const app of apps.splice(0)) app.pause(); document.body.replaceChildren(); });

describe("remote v1 page: visual replies", () => {
  it("uses the Mac's words and icons", () => {
    for (const [mine, theirs] of [[MAC_WORDS.en, en], [MAC_WORDS["zh-Hant"], zhHant]] as const) {
      for (const [key, words] of Object.entries(mine)) expect(words, key).toBe((theirs as Record<string, string>)[key]);
    }
    const mac = readFileSync(join(__dirname, "../../../Web/src/inline-card.ts"), "utf8");
    for (const [name, body] of Object.entries(MAC_ICONS)) expect(mac, name).toContain(`${name}: \`${body}\``);
  });

  it("has no button with an agent that does not say it can change the mode", async () => {
    const world = await open({ graphic: false });
    expect(world.el(".vis").hidden).toBe(true);
    expect(world.el(".pane-chat").classList.contains("with-graphic")).toBe(false);
  });

  it("opens the switch alone while off, the refinements once on, and sends each from the value shown", async () => {
    const world = await open();
    await until(() => !world.el(".vis").hidden, "the button");
    expect(world.button().getAttribute("aria-pressed")).toBe("false");
    world.button().click();
    expect(world.rows().map((row) => row.dataset.field)).toEqual(["graphicMode"]);
    world.row("graphicMode").click();
    await until(() => world.rows().length === 3 && world.row("polishedMode") && !world.row("polishedMode").disabled, "the refinements");
    expect(world.button().getAttribute("aria-pressed")).toBe("true");
    world.row("polishedMode").click();
    await until(() => world.row("polishedMode").getAttribute("aria-checked") === "true" && !world.row("polishedMode").disabled, "polished");
    expect(world.host.calls.map((call) => call.args)).toEqual([
      { botId: "B1", field: "graphicMode", value: true, was: false },
      { botId: "B1", field: "polishedMode", value: true, was: false },
    ]);
    expect(world.button().querySelectorAll(".vis-extra")).toHaveLength(1);
  });

  it("follows a change made on the computer", async () => {
    const world = await open();
    await until(() => !world.el(".vis").hidden);
    world.host.shown = { on: true, slides: true };
    world.notice();
    await until(() => world.button().getAttribute("aria-pressed") === "true", "on");
    expect(world.button().querySelector('.vis-extra[data-icon="slides"]')).not.toBeNull();
  });

  /** A change of the mode held unanswered, with `words` typed and Send tapped. */
  async function sendDuringChange(words = "hello") {
    const world = await open();
    await until(() => !world.el(".vis").hidden);
    let answer: (result: CallResult) => void = () => {};
    world.host.answer = () => new Promise((resolve) => { answer = resolve; });
    world.button().click();
    world.row("graphicMode").click();
    const field = () => world.el<HTMLTextAreaElement>(".composer-input");
    field().value = words;
    const send = () => world.el<HTMLButtonElement>(".composer .send").click();
    send();
    const settle = async (result: CallResult = { ok: true, result: { botId: "B1" } }) => {
      answer(result);
      await until(() => world.button()?.getAttribute("aria-busy") !== "true", "answered");
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    return { world, field, send, settle };
  }

  it("sends one change at a time, and what Send was tapped on goes by itself, once, after the answer", async () => {
    const { world, field, send, settle } = await sendDuringChange();
    world.row("graphicMode")?.click();
    send();
    expect(world.host.calls).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([world.host.said, field().value]).toEqual([[], "hello"]);
    await settle();
    await until(() => world.host.said.length === 1, "sent");
    expect([world.host.said, field().value]).toEqual([[{ botId: "B1", text: "hello" }], ""]);
  });

  it("sends it after a refused change too", async () => {
    const { world, settle } = await sendDuringChange();
    await settle({ ok: false, error: { code: "changed", message: "" } });
    await until(() => world.host.said.length === 1, "sent");
  });

  it("does not send by itself words changed since the tap", async () => {
    const { world, field, settle } = await sendDuringChange();
    field().value = "hello there";
    await settle();
    expect([world.host.said, field().value]).toEqual([[], "hello there"]);
  });

  it("does not send by itself once the chat was left, also when it is opened again", async () => {
    const { world, field, settle } = await sendDuringChange();
    world.app.closeChat();
    world.app.openChat("B1");
    await until(() => field(), "the chat again");
    expect(field().value).toBe("hello");
    await settle();
    expect(world.host.said).toEqual([]);
  });

  it("shows the computer's value again and the reason when a change is refused", async () => {
    const world = await open();
    await until(() => !world.el(".vis").hidden);
    world.host.answer = () => Promise.resolve({ ok: false, error: { code: "changed", message: "" } });
    world.button().click();
    world.row("graphicMode").click();
    await until(() => world.el(".vis-note"), "the reason");
    expect(world.button().getAttribute("aria-pressed")).toBe("false");
    expect(world.el(".vis-note").textContent).toContain("Just changed");
  });

  it("says the Mac's reason when blocked, and still turns an on mode off", async () => {
    const world = await open({ shown: { blocked: "unsupported" } });
    await until(() => !world.el(".vis").hidden);
    world.button().click();
    expect(world.row("graphicMode").disabled).toBe(true);
    expect(world.el(".vis-note").textContent).toBe(en["graphic.unavailable.unsupported"]);
    world.host.shown = { on: true, blocked: "unsupported" };
    world.notice();
    await until(() => !world.row("graphicMode").disabled, "may turn off");
    expect(world.rows()).toHaveLength(1);
    world.row("graphicMode").click();
    await until(() => world.host.calls.length === 1);
    expect(world.host.calls[0]!.args).toMatchObject({ value: false, was: true });
  });

  it("closes the menu on an outside tap, and on Escape with the focus outside it", async () => {
    const world = await open();
    await until(() => !world.el(".vis").hidden);
    world.button().click();
    world.el(".composer-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(world.el(".vis-menu").hidden).toBe(true);
    world.button().click();
    world.el(".lines").dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(world.el(".vis-menu").hidden).toBe(true);
  });

  it("shows but cannot be tapped while offline", async () => {
    const world = await open({ shown: { on: true } });
    await until(() => !world.el(".vis").hidden);
    world.button().click();
    world.state("offline");
    await until(() => world.button().disabled, "disabled");
    expect([world.el(".vis").hidden, world.button().getAttribute("aria-pressed"), world.el(".vis-menu").hidden]).toEqual([false, "true", true]);
    world.button().click();
    expect(world.el(".vis-menu").hidden).toBe(true);
  });
});
