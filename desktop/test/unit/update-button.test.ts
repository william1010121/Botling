// @vitest-environment jsdom
// The sidebar's Update button (renderer/UpdateEntry.tsx) over a fake client: one press installs when nothing runs, a popover
// first when a restart would interrupt something or the card warns, and it goes away with its card. jsdom only: no window.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UpdateButton, useUpdate } from "../../src/renderer/UpdateEntry";
import type { DevInstallView } from "../../src/contract/dev-install";

let dev: DevInstallView;
const sent: any[] = [];
const client = {
  request: async (cmd: any) => {
    sent.push(cmd);
    if (cmd.type === "updates.check") return null;
    if (cmd.type === "devInstall.view") return dev;
    if (cmd.type === "devInstall.install") { dev = { ...dev, pending: null, installing: { version: dev.pending!.version, until: Date.now() + 1_000_000 } }; return { accepted: true }; }
    throw new Error(cmd.type);
  },
} as never;
const Host = () => createElement(UpdateButton, { update: useUpdate(client), lang: "en" });
const pending = (over: Partial<NonNullable<DevInstallView["pending"]>> = {}) => ({ cardId: "C1", version: "4.0.0 (abc1234)", warnings: [], ...over });
const installs = () => sent.filter((cmd) => cmd.type === "devInstall.install");

describe("the Update button for a developer build", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    sent.length = 0;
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

  it("does not press a card that replaced the one the popover was about", async () => {
    dev = { pending: pending(), installing: null, workers: 1, turns: 0 };
    await mount();
    await click(button()!);
    dev = { pending: pending({ cardId: "C2", warnings: ["bots"] }), installing: null, workers: 1, turns: 0 };
    await click(host.querySelector("button.go")!);
    expect(installs()).toEqual([]);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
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
