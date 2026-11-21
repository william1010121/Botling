// @vitest-environment jsdom
// The bot card (compact chrome, part A): the right panel's contents (the bot, what it is doing, results, what waits on you) in a popover
// opened by "botling ▾" in the title bar, with "Pin as right panel" to bring the column back. jsdom only: no window, no focus taken.
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotCard, BotCardButton, openBotSettingsIn, resultSplit, type BotCardProps } from "../../src/renderer/BotCard";
import type { BotView, ResultView } from "../../src/contract";

const bot: BotView = { id: "p", name: "botling", role: "manager", avatar: "square", folder: "/w", phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude", "codex"], job: null, subagentRows: [] };
const result = (n: number): ResultView => ({ label: `Report ${n}`, url: `https://example.test/${n}` });

function props(over: Partial<BotCardProps> = {}): BotCardProps {
  return {
    bot, bots: [bot], waiting: { items: [], doing: { p: "Merging the chrome branch" } }, look: "original", status: { key: "idle", text: "Awake" }, results: [result(1), result(2), result(3)],
    watching: null, lang: "zh-Hant", open: true, onOpenChange() {}, onSelect() {}, onIgnore() {}, onOpenResult() {}, onOpenSubagent() {}, onUnsettle() {},
    onSettings() {}, showingSettings: false, onCloseSettings() {}, onPin() {}, ...over,
  };
}

describe("resultSplit", () => {
  it("shows the newest result straight and keeps the next eleven behind '+N'", () => {
    expect(resultSplit([])).toEqual({ first: null, more: [] });
    const many = Array.from({ length: 20 }, (_, i) => result(i));
    const split = resultSplit(many);
    expect(split.first).toBe(many[0]);
    expect(split.more).toEqual(many.slice(1, 12));
  });
});

describe("where the bot's settings open", () => {
  const run = (pinned: boolean, collapsed: boolean) => {
    const calls: string[] = [];
    openBotSettingsIn(pinned, collapsed, { unfold: () => calls.push("unfold"), openCard: () => calls.push("card"), showSettings: () => calls.push("settings") });
    return calls;
  };
  it("in the bot card (opened for them) when no column is pinned; in the pinned column, unfolded first when it is folded", () => {
    expect(run(false, false)).toEqual(["card", "settings"]);
    expect(run(false, true)).toEqual(["card", "settings"]);
    expect(run(true, true)).toEqual(["unfold", "settings"]);
    expect(run(true, false)).toEqual(["settings"]);
  });
});

describe("the bot card", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });
  const draw = (card: BotCardProps) => act(async () => root.render(createElement(BotCard, card)));
  const text = () => host.textContent ?? "";

  it("holds the bot, what it is doing and its results, with the engines and the status", async () => {
    await draw(props());
    expect(host.querySelector(".bc-name")?.textContent).toBe("botling");
    expect(host.querySelector(".bc-status")?.textContent).toBe("Awake");
    expect(host.querySelectorAll(".engine-dot")).toHaveLength(2);
    expect(host.querySelector(".bc-now .bc-value")?.textContent).toBe("Merging the chrome branch");
    expect(host.querySelectorAll(".result-row")).toHaveLength(1);
    expect(host.querySelector(".result-row")?.textContent).toContain("Report 1");
  });

  it("says nothing is under way when the bot has no 'doing' line and is not working", async () => {
    await draw(props({ waiting: { items: [], doing: {} } }));
    expect(host.querySelector(".bc-now .bc-value")?.textContent).toBe("目前沒有進行中的事");
    await draw(props({ waiting: { items: [], doing: {} }, bot: { ...bot, working: true }, status: { key: "working", text: "Writing…" } }));
    expect(host.querySelector(".bc-now .bc-value")?.textContent).toBe("Writing…");
  });

  it("opens the rest of the results behind '+N'", async () => {
    await draw(props());
    const more = host.querySelector<HTMLButtonElement>(".bc-more")!;
    expect(more.textContent).toContain("+2");
    await act(async () => more.click());
    expect(host.querySelectorAll(".result-row")).toHaveLength(3);
  });

  it("opens a result and closes the card", async () => {
    const onOpenResult = vi.fn(), onOpenChange = vi.fn();
    await draw(props({ onOpenResult, onOpenChange }));
    await act(async () => host.querySelector<HTMLButtonElement>(".result-row")!.click());
    expect(onOpenResult).toHaveBeenCalledWith(result(1));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("keeps the pin button: 'Pin as right panel' calls onPin", async () => {
    const onPin = vi.fn();
    await draw(props({ onPin }));
    const pin = host.querySelector<HTMLButtonElement>(".bc-pin")!;
    expect(pin.textContent).toBe("釘成右側欄");
    await act(async () => pin.click());
    expect(onPin).toHaveBeenCalledTimes(1);
  });

  it("has no pin button where there is no column to pin (Botling Web: no onPin)", async () => {
    await draw(props({ onPin: undefined }));
    expect(host.querySelector(".bc-pin")).toBeNull();
    expect(host.querySelector(".bc-foot .bc-link")).not.toBeNull();
  });

  it("opens the bot's settings from the head icon and from the foot link (nothing from the old panel is lost)", async () => {
    const onSettings = vi.fn();
    await draw(props({ onSettings }));
    await act(async () => host.querySelector<HTMLButtonElement>(".detail-settings")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>(".bc-foot .bc-link:not(.bc-pin)")!.click());
    expect(onSettings).toHaveBeenCalledTimes(2);
    expect(text()).toContain("完整 bot 設定…");
  });

  it("replaces its body with the settings page while it is showing, and Back returns", async () => {
    const onCloseSettings = vi.fn();
    await draw(props({ showingSettings: true, settingsPage: createElement("p", { className: "the-page" }, "page"), onCloseSettings }));
    expect(host.querySelector(".bc-settings .the-page")).not.toBeNull();
    expect(host.querySelector(".bc-now")).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>(".panel-back")!.click());
    expect(onCloseSettings).toHaveBeenCalledTimes(1);
  });

  it("opens a waiting item's chat and closes the card", async () => {
    const main: BotView = { ...bot, id: "m", name: "Main bot", role: "main" };
    const waiting = { items: [{ botId: "m", text: "Pick a name", messageId: null }], doing: {} };
    const onSelect = vi.fn(), onOpenChange = vi.fn();
    await draw(props({ bot: main, bots: [main], waiting, onSelect, onOpenChange }));
    await act(async () => host.querySelector<HTMLButtonElement>(".bc-waiting .waiting-open")!.click());
    expect(onSelect).toHaveBeenCalledWith("m");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("lists what waits on you for the main bot, and not for a project bot", async () => {
    const main: BotView = { ...bot, id: "m", name: "Main bot", role: "main" };
    const waiting = { items: [{ botId: "m", text: "Pick a name", messageId: null }], doing: {} };
    await draw(props({ bot: main, bots: [main], waiting }));
    expect(host.querySelector(".bc-waiting")?.textContent).toContain("Pick a name");
    await draw(props({ waiting }));
    expect(host.querySelector(".bc-waiting")).toBeNull();
  });
});

describe("the trigger", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });
  function Harness() {
    const [open, setOpen] = useState(false);
    return createElement("div", null, createElement("p", { id: "outside" }, "outside"), createElement(BotCardButton, { ...props(), open, onOpenChange: setOpen }));
  }

  it("opens the card on click, says so with aria-expanded, and closes on Esc and on a click outside", async () => {
    await act(async () => root.render(createElement(Harness)));
    const trigger = host.querySelector<HTMLButtonElement>(".botcard-trigger")!;
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector(".botcard")).toBeNull();
    await act(async () => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector(".botcard")).not.toBeNull();
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })));
    expect(host.querySelector(".botcard")).toBeNull();
    await act(async () => trigger.click());
    await act(async () => host.querySelector("#outside")!.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(host.querySelector(".botcard")).toBeNull();
  });

  it("gives the keyboard focus back to the trigger after Esc", async () => {
    await act(async () => root.render(createElement(Harness)));
    const trigger = host.querySelector<HTMLButtonElement>(".botcard-trigger")!;
    await act(async () => trigger.click());
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })));
    expect(document.activeElement).toBe(trigger);
  });

  it("with children (after a sub bot's title) shows only them and the ▾, and is named by its label; without, the face and the name", async () => {
    await act(async () => root.render(createElement(BotCardButton, { ...props(), open: false }, createElement("i", { className: "bare" }))));
    const trigger = host.querySelector<HTMLButtonElement>(".botcard-trigger")!;
    expect(trigger.querySelector(".botcard-name")).toBeNull();
    expect(trigger.querySelector(".bare")).not.toBeNull();
    expect(trigger.getAttribute("aria-label")).toBe("botling Bot 卡");
    await act(async () => root.render(createElement(BotCardButton, { ...props(), open: false })));
    expect(host.querySelector(".botcard-trigger .botcard-name")?.textContent).toBe("botling");
    expect(host.querySelector(".botcard-trigger")!.hasAttribute("aria-label")).toBe(false);
  });

  it("closes when the chat frame takes the focus (its clicks never reach this page), and not on another blur of the window", async () => {
    await act(async () => root.render(createElement(Harness)));
    await act(async () => host.querySelector<HTMLButtonElement>(".botcard-trigger")!.click());
    await act(async () => { window.dispatchEvent(new Event("blur")); });
    expect(host.querySelector(".botcard")).not.toBeNull();
    const frame = document.createElement("iframe");
    host.append(frame);
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => frame });
    try {
      await act(async () => { window.dispatchEvent(new Event("blur")); });
    } finally { delete (document as { activeElement?: unknown }).activeElement; }
    expect(host.querySelector(".botcard")).toBeNull();
  });

  it("stays open for a click inside the card", async () => {
    await act(async () => root.render(createElement(Harness)));
    await act(async () => host.querySelector<HTMLButtonElement>(".botcard-trigger")!.click());
    await act(async () => host.querySelector(".botcard")!.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(host.querySelector(".botcard")).not.toBeNull();
  });
});
