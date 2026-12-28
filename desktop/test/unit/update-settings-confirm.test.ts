// @vitest-environment jsdom
// Settings → Updates "Restart to update" (renderer/Updates.tsx) over a fake client: it asks what the sidebar button asks
// (UpdateEntry.tsx) before a restart that would interrupt workers or turns. jsdom only: no window.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UpdateActions } from "../../src/renderer/Updates";
import type { DevInstallView } from "../../src/contract/dev-install";
import type { UpdateView } from "../../src/contract";

let running: DevInstallView;
let unreadable = false;
const sent: string[] = [];
const client = {
  request: async (cmd: { type: string }) => {
    sent.push(cmd.type);
    if (cmd.type === "updates.restart") return { restarting: true };
    if (cmd.type === "devInstall.view") { if (unreadable) throw new Error("no server"); return running; }
    throw new Error(cmd.type);
  },
} as never;
const state: UpdateView = { current: "4.0.0", enabled: true, newer: { version: "4.1.0", name: "n", url: "https://example.invalid", publishedAt: null, asset: "x.zip" }, checkedAt: 1, error: null, installError: null, readyVersion: "4.1.0", downloadPercent: null };
const idle: DevInstallView = { pending: null, installing: null, workers: 0, turns: 0 };

describe("Restart to update in Settings", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    sent.length = 0;
    running = idle;
    unreadable = false;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(createElement(UpdateActions, { client, state, onChange: () => {}, lang: "en" })));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });
  const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === label)!;
  const click = (label: string) => act(async () => button(label).click());
  const dialog = () => host.querySelector('[role="dialog"]');
  const restarts = () => sent.filter((type) => type === "updates.restart").length;

  it("restarts with one press when nothing runs", async () => {
    await click("Restart to update");
    expect(sent).toEqual(["devInstall.view", "updates.restart"]);
    expect(dialog()).toBeNull();
  });

  it("asks first with running workers; Close restarts nothing, the confirm restarts once", async () => {
    running = { ...idle, workers: 2 };
    await click("Restart to update");
    expect(dialog()!.textContent).toContain("Update to 4.1.0");
    expect(dialog()!.textContent).toContain("2 running workers will be interrupted");
    expect(restarts()).toBe(0);
    await click("Close");
    expect(dialog()).toBeNull();
    expect(restarts()).toBe(0);
    await click("Restart to update");
    await click("Update and restart");
    expect(restarts()).toBe(1);
    expect(dialog()).toBeNull();
  });

  it("asks first with a bot in a turn, and a second press of the button puts the question away", async () => {
    running = { ...idle, turns: 1 };
    await click("Restart to update");
    expect(dialog()!.textContent).toContain("1 bot is in a turn");
    await click("Restart to update");
    expect(dialog()).toBeNull();
    expect(restarts()).toBe(0);
  });

  it("asks first when what runs cannot be read", async () => {
    unreadable = true;
    await click("Restart to update");
    expect(dialog()!.textContent).toContain("Running work cannot be checked");
    expect(restarts()).toBe(0);
  });
});
