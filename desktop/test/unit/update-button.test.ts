// @vitest-environment jsdom
// The sidebar's Update button (renderer/UpdateEntry.tsx) over a fake client: one press installs when nothing runs, a popover
// first when a restart would interrupt something or the card warns, and it goes away with its card. jsdom only: no window.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RequestFailed } from "../../src/renderer/client";
import { UpdateButton, useUpdate } from "../../src/renderer/UpdateEntry";
import type { Command } from "../../src/contract";
import type { DevInstallView } from "../../src/contract/dev-install";

let dev: DevInstallView;
/** The release main reports, and failures to inject. */
let release: unknown = null;
let unreadable = false;
let failInstall = false;
let failOpen = false;
const sent: Command[] = [];
/** A failed request as the window's client rejects it: the internal code leads the message. */
const refused = (message: string) => new RequestFailed({ code: "bad_request", message });
const fakeClient = () => ({
  request: async (cmd: Command) => {
    sent.push(cmd);
    if (cmd.type === "updates.check") return release;
    if (cmd.type === "updates.stage") { const view = release as { newer: { version: string } }; return release = { ...view, readyVersion: view.newer.version }; }
    if (cmd.type === "updates.restart") return { restarting: true };
    if (cmd.type === "updates.open") { if (failOpen) throw refused("no browser"); return { opened: true }; }
    if (cmd.type === "devInstall.view") { if (unreadable) throw new Error("no server"); return dev; }
    if (cmd.type === "devInstall.install" && failInstall) throw refused("offline");
    if (cmd.type === "devInstall.install") { dev = { ...dev, pending: null, installing: { version: dev.pending!.version, until: Date.now() + 1_000_000 } }; return { accepted: true }; }
    throw new Error(cmd.type);
  },
}) as never;
let client: never;
let shown: { lang: string; compact: boolean } = { lang: "en", compact: false };
const Host = () => createElement(UpdateButton, { update: useUpdate(client), ...shown });
const pending = (over: Partial<NonNullable<DevInstallView["pending"]>> = {}) => ({ cardId: "C1", version: "4.0.0 (abc1234)", warnings: [], ...over });
const installs = () => sent.filter((cmd) => cmd.type === "devInstall.install");

describe("the Update button for a developer build", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    sent.length = 0;
    release = null;
    unreadable = false;
    failInstall = false;
    failOpen = false;
    client = fakeClient();
    shown = { lang: "en", compact: false };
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
  const mount = () => act(async () => root.render(createElement(Host)));
  const button = () => host.querySelector<HTMLButtonElement>(".rail-update-button");
  const click = (element: Element) => act(async () => (element as HTMLButtonElement).click());

  it("is not there without a waiting build", async () => {
    dev = { pending: null, installing: null, workers: 2, turns: 1 };
    await mount();
    expect(button()).toBeNull();
  });

  it("installs with one press when nothing runs and the card has no warning, then says it is updating", async () => {
    dev = { pending: pending(), installing: null, workers: 0, turns: 0 };
    await mount();
    await click(button()!);
    expect(installs()).toEqual([{ type: "devInstall.install", cardId: "C1" }]);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(button()!.textContent).toBe("Updating…");
    expect(button()!.disabled).toBe(true);
    // The install did not go ahead (the plugin said so in chat): the button goes back to what the core says.
    dev = { pending: null, installing: null, workers: 0, turns: 0 };
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(button()).toBeNull();
  });

  it("sends one install for a double press", async () => {
    dev = { pending: pending(), installing: null, workers: 0, turns: 0 };
    await mount();
    await act(async () => { button()!.click(); button()!.click(); });
    expect(installs()).toHaveLength(1);
  });

  it("asks first with running workers and a warning, and Close presses nothing", async () => {
    dev = { pending: pending({ warnings: ["bots"] }), installing: null, workers: 2, turns: 0 };
    await mount();
    await click(button()!);
    const dialog = () => host.querySelector('[role="dialog"]');
    expect(dialog()!.textContent).toContain("2 running workers will be interrupted");
    expect(dialog()!.textContent).toContain("It changes what bots are told or allowed to do");
    expect(installs()).toEqual([]);
    await click(dialog()!.querySelectorAll("button")[1]!);
    expect(dialog()).toBeNull();
    await click(button()!);
    await click(dialog()!.querySelector("button.go")!);
    expect(installs()).toEqual([{ type: "devInstall.install", cardId: "C1" }]);
  });

  it("an engine update under way is asked about by its own name, not as a worker", async () => {
    dev = { pending: pending(), installing: null, workers: 0, turns: 0, updates: 1 };
    await mount();
    await click(button()!);
    const dialog = host.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("1 engine update is under way and will be cut off");
    expect(dialog.textContent).not.toContain("worker");
    expect(installs()).toEqual([]);
  });

  it("does not press a card that replaced the one the popover was about", async () => {
    dev = { pending: pending(), installing: null, workers: 1, turns: 0 };
    await mount();
    await click(button()!);
    dev = { pending: pending({ cardId: "C2", warnings: ["bots"] }), installing: null, workers: 1, turns: 0 };
    await click(host.querySelector("button.go")!);
    expect(installs()).toEqual([]);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it("does not press a card that replaced the one the button was drawn for", async () => {
    dev = { pending: pending(), installing: null, workers: 0, turns: 0 };
    await mount();
    dev = { pending: pending({ cardId: "C2" }), installing: null, workers: 0, turns: 0 };
    await click(button()!);
    expect(installs()).toEqual([]);
  });

  it("after a failed press: the popover presses only its own card, and a newer card does not inherit the error", async () => {
    dev = { pending: pending(), installing: null, workers: 0, turns: 0 };
    failInstall = true;
    await mount();
    await click(button()!);
    expect(button()!.textContent).toBe("Retry");
    expect(button()!.title).toBe("Could not install the build: offline");
    failInstall = false;
    dev = { ...dev, workers: 1 };
    await click(button()!);
    sent.length = 0;
    dev = { ...dev, pending: pending({ cardId: "C2" }) };
    await click(host.querySelector("button.go")!);
    expect(installs()).toEqual([]);
    expect(button()!.textContent).toBe("Update");
  });

  it("takes two presses for a release: the first only downloads, the second restarts", async () => {
    release = { current: "4.0.0", enabled: true, newer: { version: "4.1.0", name: "n", url: "https://example.invalid", publishedAt: null, asset: "x.zip" }, checkedAt: 1, error: null, installError: null, readyVersion: null, downloadPercent: null, updateBy: "app" };
    dev = { pending: null, installing: null, workers: 0, turns: 0 };
    await mount();
    const of = (type: string) => sent.filter((cmd) => cmd.type === type);
    await click(button()!);
    expect(of("updates.stage")).toHaveLength(1);
    expect(of("updates.restart")).toEqual([]);
    expect(button()!.textContent).toBe("Restart");
    await click(button()!);
    expect(of("updates.stage")).toHaveLength(1);
    expect(of("updates.restart")).toHaveLength(1);
  });

  it("asks before a release restart when what runs cannot be read", async () => {
    release = { current: "4.0.0", enabled: true, newer: { version: "4.1.0", name: "n", url: "https://example.invalid", publishedAt: null, asset: "x.zip" }, checkedAt: 1, error: null, installError: null, readyVersion: "4.1.0", downloadPercent: null };
    dev = { pending: null, installing: null, workers: 0, turns: 0 };
    unreadable = true;
    await mount();
    await click(button()!);
    const restarts = () => sent.filter((cmd) => cmd.type === "updates.restart");
    expect(restarts()).toEqual([]);
    expect(host.querySelector('[role="dialog"]')!.textContent).toContain("Running work cannot be checked");
    await click(host.querySelector("button.go")!);
    expect(restarts()).toHaveLength(1);
  });

  const debRelease = () => ({ current: "4.0.0", enabled: true, newer: { version: "4.1.0", name: "n", url: "https://example.invalid", publishedAt: null, asset: "x.AppImage" }, checkedAt: 1, error: null, installError: "this Linux package (.deb) cannot update itself.", readyVersion: null, downloadPercent: null, updateBy: "page" });

  it(".deb: one press opens the download page, asks nothing and downloads or restarts nothing", async () => {
    release = debRelease();
    dev = { pending: null, installing: null, workers: 2, turns: 1 };
    await mount();
    expect(button()!.textContent).toBe("Update");
    await click(button()!);
    expect(sent.filter((cmd) => cmd.type === "updates.open")).toEqual([{ type: "updates.open" }]);
    expect(sent.filter((cmd) => cmd.type === "updates.stage" || cmd.type === "updates.restart")).toEqual([]);
    expect(host.querySelector('[role="dialog"], [role="alert"]')).toBeNull();
  });

  it.each([["en", false, "Open the download page for 4.1.0"], ["en", true, "Open the download page for 4.1.0"],
    ["zh-Hant", false, "開啟 4.1.0 的下載頁"], ["zh-Hant", true, "開啟 4.1.0 的下載頁"]])(".deb: the tooltip and aria-label say it opens the download page (%s, folded %s)", async (lang, compact, words) => {
    release = debRelease();
    dev = { pending: null, installing: null, workers: 0, turns: 0 };
    shown = { lang, compact };
    await mount();
    expect(button()!.title).toBe(words);
    expect(button()!.getAttribute("aria-label")).toBe(words);
  });

  it(".deb: a page that does not open shows the reason, and the next press tries again", async () => {
    release = debRelease();
    dev = { pending: null, installing: null, workers: 0, turns: 0 };
    failOpen = true;
    await mount();
    await click(button()!);
    expect(button()!.textContent).toBe("Retry");
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Could not open the download page: no browser");
    expect(button()!.title).toBe("Could not open the download page: no browser");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    failOpen = false;
    await click(button()!);
    expect(sent.filter((cmd) => cmd.type === "updates.open")).toHaveLength(2);
    expect(button()!.textContent).toBe("Update");
  });

  it("goes away when the card is answered in chat", async () => {
    dev = { pending: pending(), installing: null, workers: 0, turns: 0 };
    await mount();
    expect(button()!.textContent).toBe("Update");
    dev = { pending: null, installing: null, workers: 0, turns: 0 };
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(button()).toBeNull();
  });
});
