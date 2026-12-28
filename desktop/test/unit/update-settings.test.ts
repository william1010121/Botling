// @vitest-environment jsdom
// Settings → Updates (renderer/Updates.tsx) over a fake client: a check says what it found, one press downloads and
// restarts, running work is asked about first, a .deb opens the download page, and the sidebar button shows the same state.
// jsdom only: no window.
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RequestFailed } from "../../src/renderer/client";
import { UpdateButton, useUpdate } from "../../src/renderer/UpdateEntry";
import { Updates } from "../../src/renderer/Updates";
import type { Command, UpdateView } from "../../src/contract";
import type { DevInstallView } from "../../src/contract/dev-install";

const found = { version: "4.1.0", name: "n", url: "https://example.invalid", publishedAt: null, asset: "Botling-3-4.1.0-mac-arm64.zip" };
const base: UpdateView = { current: "4.0.0", enabled: true, newer: null, checkedAt: 1, error: null, installError: null, readyVersion: null, downloadPercent: null, updateBy: "app", checkError: null, noRelease: false };
const deb: Partial<UpdateView> = { updateBy: "page", installError: "this Linux package (.deb) cannot update itself.", newer: found };

interface Gate<T> { promise: Promise<T>; resolve(value: T): void; reject(error: Error): void }
function gate<T>(): Gate<T> {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** What main holds, and the calls that wait or fail. */
let view: UpdateView;
let dev: DevInstallView;
let sent: Command[];
let checking: Gate<void> | null;
let checkThrows: string | null;
let staging: Gate<void> | null;
let stageThrows: string | null;
let restartThrows: string | null;
let openThrows: string | null;
let reading: Gate<void> | null;
/** Why the check the page asks for by itself gets no answer. */
let askThrows: string | null;
/** A failed request as the window's client rejects it: the internal code leads the message. */
const refused = (message: string) => new RequestFailed({ code: "bad_request", message });
let client: never;
const fake = () => ({
  request: async (cmd: Command) => {
    sent.push(cmd);
    switch (cmd.type) {
      case "updates.check": {
        if (cmd.manual) { await checking?.promise; if (checkThrows) throw refused(checkThrows); }
        else if (askThrows) throw refused(askThrows);
        return view;
      }
      case "updates.stage": {
        await staging?.promise;
        if (stageThrows) throw refused(stageThrows);
        view = { ...view, readyVersion: view.newer!.version, downloadPercent: null };
        return view;
      }
      case "updates.restart": if (restartThrows) throw refused(restartThrows); return { restarting: true };
      case "updates.open": if (openThrows) throw refused(openThrows); return { opened: true };
      case "devInstall.view": await reading?.promise; return dev;
      default: throw new Error(cmd.type);
    }
  },
}) as never;
const of = (type: string) => sent.filter((cmd) => cmd.type === type);

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  view = { ...base };
  dev = { pending: null, installing: null, workers: 0, turns: 0 };
  sent = [];
  checking = staging = reading = null;
  askThrows = checkThrows = stageThrows = restartThrows = openThrows = null;
  client = fake();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

const page = (lang: "en" | "zh-Hant") => createElement(Updates, { client, settings: { updateCheck: true, effectiveLanguage: lang } as never, change: () => {} });
const Rail = () => createElement("div", { className: "test-rail" }, createElement(UpdateButton, { update: useUpdate(client), lang: "zh-Hant" }));
/** The Settings page alone, beside the sidebar's button, or closed. */
const show = (what: { settings?: boolean; rail?: boolean; lang?: "en" | "zh-Hant" } = { settings: true }) => act(async () => root.render(
  createElement(Fragment, null, what.rail ? createElement(Rail, { key: "rail" }) : null, what.settings ? createElement(Fragment, { key: "settings" }, page(what.lang ?? "zh-Hant")) : null)));
const button = (text: string) => [...host.querySelectorAll("button")].find((one) => one.textContent === text && !one.closest(".test-rail")) as HTMLButtonElement | undefined;
const rail = () => host.querySelector<HTMLButtonElement>(".test-rail .rail-update-button");
const click = (element: Element | undefined) => act(async () => { expect(element).toBeDefined(); (element as HTMLButtonElement).click(); });
const settle = (work: () => void) => act(async () => { work(); });
const dialog = () => host.querySelector('[role="dialog"]');
const text = () => host.textContent ?? "";
const alert = () => host.querySelector('[role="alert"]')?.textContent;
/** An HTTP failure as electron-updater words it: the status, then the response's headers. */
const HTTP = `403 Forbidden\n"method: GET url: https://example.invalid"\nHeaders: {\n  "set-cookie": "abc"\n}`;

describe("checking by hand", () => {
  it("says it is looking, then that this is the newest; checking never downloads or installs", async () => {
    await show();
    checking = gate();
    await click(button("檢查更新"));
    expect(button("檢查中…")!.disabled).toBe(true);
    await settle(() => checking!.resolve());
    expect(text()).toContain("已是最新版本 4.0.0");
    expect(button("更新")).toBeUndefined();
    expect(of("updates.check").at(-1)).toEqual({ type: "updates.check", manual: true });
    expect(of("updates.stage")).toEqual([]);
    expect(of("updates.restart")).toEqual([]);
  });

  it("names a newer version and offers one Update button, without downloading it", async () => {
    await show();
    view = { ...base, newer: found };
    await click(button("檢查更新"));
    expect(text()).toContain("有新版本 4.1.0");
    expect(button("更新")).toBeDefined();
    expect(of("updates.stage")).toEqual([]);
  });

  it("a failed check says why and never that this is the newest", async () => {
    await show();
    view = { ...base, checkError: "net::ERR_INTERNET_DISCONNECTED", error: "Could not check for updates: net::ERR_INTERNET_DISCONNECTED" };
    await click(button("檢查更新"));
    expect(text()).toContain("無法檢查更新：net::ERR_INTERNET_DISCONNECTED");
    expect(text()).not.toContain("最新版本");
    view = { ...base };
    checkThrows = "main is gone";
    await click(button("檢查更新"));
    expect(text()).toContain("無法檢查更新：main is gone");
    expect(text()).not.toContain("最新版本");
    expect(text()).not.toContain("bad_request");
    checkThrows = HTTP;
    await click(button("檢查更新"));
    expect(text()).toContain("無法檢查更新：403 Forbidden");
    expect(text()).not.toContain("Headers");
  });

  it("says so when the first check gets no answer at all", async () => {
    askThrows = "main is gone";
    await show();
    expect(text()).toContain("無法檢查更新：main is gone");
  });

  it("a channel with no published release says that in plain words", async () => {
    view = { ...base, checkedAt: null, noRelease: true, checkError: "No published versions on GitHub", error: "Could not check for updates: No published versions on GitHub" };
    await show();
    expect(text()).toContain("目前還沒有發佈任何版本。");
    expect(text()).not.toContain("GitHub");
    expect(text()).not.toContain("最新版本");
  });

  it("shows what it found with the automatic check off too", async () => {
    view = { ...base, enabled: false, newer: found };
    await show();
    expect(text()).toContain("有新版本 4.1.0");
    expect(button("更新")).toBeDefined();
    expect(host.querySelector('input[role="switch"][aria-label="自動檢查更新"]')).not.toBeNull();
  });

  it("speaks English where the app does", async () => {
    view = { ...base, newer: found };
    await show({ settings: true, lang: "en" });
    expect(text()).toContain("Version 4.1.0 is available.");
    expect(button("Check for updates")).toBeDefined();
    expect(button("Update")).toBeDefined();
    expect(button("Open release page")).toBeDefined();
  });

  it("lays its buttons out in a row of their own class", async () => {
    view = { ...base, newer: found };
    await show();
    expect(button("檢查更新")!.parentElement!.classList.contains("update-actions")).toBe(true);
  });

  it("keeps the download state when a check comes back during the download", async () => {
    view = { ...base, newer: found };
    await show();
    checking = gate();
    await click(button("檢查更新"));
    staging = gate();
    await click(button("更新"));
    await settle(() => checking!.resolve());
    expect(button("下載中")!.disabled).toBe(true);
  });

  it("stops asking about progress once nothing shows it", async () => {
    view = { ...base, newer: found };
    await show();
    staging = gate();
    await click(button("更新"));
    await show({ settings: false });
    const asked = of("updates.check").length;
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    expect(of("updates.check")).toHaveLength(asked);
  });

  it("keeps the release page link, and says why when it does not open", async () => {
    view = { ...base, newer: found };
    await show();
    openThrows = "no browser";
    await click(button("開啟版本頁面"));
    expect(of("updates.open")).toHaveLength(1);
    expect(alert()).toBe("無法開啟版本頁面：no browser");
  });
});

describe("one press updates", () => {
  beforeEach(() => { view = { ...base, newer: found }; });

  it("downloads with the percent shown, then restarts by itself", async () => {
    await show();
    staging = gate();
    await click(button("更新"));
    view = { ...view, downloadPercent: 42 };
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(button("下載中 42%")!.disabled).toBe(true);
    expect(button("檢查更新")!.disabled).toBe(true);
    expect(of("updates.restart")).toEqual([]);
    await settle(() => staging!.resolve());
    expect(of("updates.stage")).toHaveLength(1);
    expect(of("updates.restart")).toHaveLength(1);
    expect(dialog()).toBeNull();
    expect(button("更新中…")!.disabled).toBe(true);
  });

  it("acts once on a double press", async () => {
    await show();
    staging = gate();
    await act(async () => { const update = button("更新")!; update.click(); update.click(); });
    await settle(() => staging!.resolve());
    expect(of("updates.stage")).toHaveLength(1);
    expect(of("updates.restart")).toHaveLength(1);
  });

  it("asks before restarting over work that started during the download; declining keeps the download", async () => {
    await show();
    staging = gate();
    await click(button("更新"));
    dev = { ...dev, workers: 2, turns: 1 };
    await settle(() => staging!.resolve());
    expect(dialog()!.textContent).toContain("2 個執行中的 worker 會被中斷");
    expect(dialog()!.textContent).toContain("1 個 bot 正在回合中");
    expect(of("updates.restart")).toEqual([]);
    await click([...dialog()!.querySelectorAll("button")].find((one) => one.textContent === "關閉"));
    expect(dialog()).toBeNull();
    expect(button("重啟更新")!.disabled).toBe(false);
    await click(button("重啟更新"));
    await click(dialog()!.querySelector("button.go")!);
    expect(of("updates.stage")).toHaveLength(1);
    expect(of("updates.restart")).toHaveLength(1);
  });

  it("asks in one place: the page that was pressed, with a developer build waiting too, and restarts the release", async () => {
    dev = { pending: { cardId: "C1", version: "4.0.0 (abc1234)", warnings: [] }, installing: null, workers: 1, turns: 0 };
    await show({ settings: true, rail: true });
    await click(button("更新"));
    expect(host.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    await click(dialog()!.querySelector("button.go")!);
    expect(of("updates.restart")).toHaveLength(1);
    expect(of("devInstall.install")).toEqual([]);
  });

  it("a download that fails says why and the retry downloads again", async () => {
    await show();
    stageThrows = HTTP;
    await click(button("更新"));
    expect(alert()).toBe("下載失敗：403 Forbidden");
    expect(text()).not.toContain("Headers");
    expect(of("updates.restart")).toEqual([]);
    stageThrows = null;
    await click(button("重試更新"));
    expect(of("updates.stage")).toHaveLength(2);
    expect(of("updates.restart")).toHaveLength(1);
  });

  it("a restart that fails says why and the retry restarts without downloading again", async () => {
    await show();
    restartThrows = "an install is running";
    await click(button("更新"));
    expect(alert()).toBe("無法重啟更新：an install is running");
    restartThrows = null;
    await click(button("重試更新"));
    expect(of("updates.stage")).toHaveLength(1);
    expect(of("updates.restart")).toHaveLength(2);
  });

  it("says why a download failed that this window did not see, without the headers", async () => {
    view = { ...view, error: `Download failed: ${HTTP}` };
    await show();
    expect(alert()).toBe("下載失敗：403 Forbidden");
    expect(text()).not.toContain("Headers");
  });

  it("closes its question when Settings is left", async () => {
    view = { ...view, readyVersion: "4.1.0" };
    dev = { ...dev, workers: 1 };
    await show({ settings: true, rail: true });
    await click(button("重啟更新"));
    expect(dialog()).not.toBeNull();
    await show({ rail: true });
    await show({ settings: true, rail: true });
    expect(dialog()).toBeNull();
  });

  it("does not restart when Settings was closed during the download; it is ready on the way back", async () => {
    await show();
    staging = gate();
    await click(button("更新"));
    await show({ settings: false });
    await settle(() => staging!.resolve());
    expect(of("updates.restart")).toEqual([]);
    await show();
    expect(button("重啟更新")).toBeDefined();
    expect(of("updates.restart")).toEqual([]);
  });

  it("does not restart when Settings closes while what runs is being read", async () => {
    await show();
    staging = gate();
    await click(button("更新"));
    reading = gate();
    await settle(() => staging!.resolve());
    await show({ settings: false });
    await settle(() => reading!.resolve());
    expect(of("updates.restart")).toEqual([]);
  });

  it("a reloaded window shows the finished download and waits for the press", async () => {
    view = { ...view, readyVersion: "4.1.0" };
    await show({ settings: true, rail: true });
    expect(button("重啟更新")).toBeDefined();
    expect(of("updates.restart")).toEqual([]);
  });

  it("shows the sidebar button the same state at the same time", async () => {
    await show({ settings: true, rail: true });
    expect(rail()!.textContent).toBe("更新");
    staging = gate();
    dev = { ...dev, workers: 1 };
    await click(button("更新"));
    view = { ...view, downloadPercent: 7 };
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(rail()!.textContent).toBe("7%");
    await settle(() => staging!.resolve());
    expect(rail()!.textContent).toBe("重啟更新");
    expect(button("重啟更新")).toBeDefined();
  });
});

describe("installs that do not update themselves", () => {
  it(".deb: Update opens the download page and nothing else, and says why when it does not open", async () => {
    view = { ...base, ...deb };
    dev = { ...dev, workers: 3 };
    await show();
    expect(text()).toContain(".deb");
    openThrows = "no browser";
    expect(button("開啟版本頁面")).toBeUndefined();
    await click(button("更新"));
    expect(alert()).toBe("無法開啟下載頁：no browser");
    openThrows = null;
    await click(button("重試更新"));
    expect(of("updates.open")).toHaveLength(2);
    expect(of("updates.stage")).toEqual([]);
    expect(of("updates.restart")).toEqual([]);
    expect(dialog()).toBeNull();
  });

  it("a development run checks, names the newer version and says to update the source", async () => {
    view = { ...base, updateBy: "source", installError: "this is a development run, which does not update itself." };
    await show();
    view = { ...view, newer: found };
    await click(button("檢查更新"));
    expect(text()).toContain("有新版本 4.1.0");
    expect(text()).toContain("這份是從原始碼執行的");
    expect(text()).not.toContain("development run");
    expect(button("更新")).toBeUndefined();
    expect(button("開啟版本頁面")).toBeDefined();
  });
});
