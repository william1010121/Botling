// @vitest-environment jsdom
// Settings → Engine setup → Gemini app (GeminiConnectionSettings.tsx): the switch sends `htmlMcp`, the command to paste
// shows only while on (with a copy icon), and a folder is saved with its icon button. Rendered in jsdom, no window opens.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettingsSheet } from "../../src/renderer/Settings";
import { settingsView } from "../../src/core/settings";
import type { SettingsView } from "../../src/contract";
import type { Client } from "../../src/renderer/client";
import { loadSettingsShell, type SettingsShell } from "../settings-shell";

let settingsShell: SettingsShell;
beforeEach(async () => { settingsShell = await loadSettingsShell(); });
afterEach(async () => { await settingsShell.stop(); });

const command = "/Users/me/.local/bin/botling-html-mcp";
const view = (htmlMcp: Partial<NonNullable<SettingsView["htmlMcp"]>> = {}): SettingsView => ({
  ...settingsView({}),
  htmlMcp: { enabled: false, listening: false, command, outputDir: "/Users/me/.local/share/botling/html-out", readRoot: "/Users/me/.local/share/botling/html-out",
    savedOutputDir: null, savedReadRoot: null, problem: null, ...htmlMcp },
});

it("turns the connection on, then shows the command to paste with a copy icon, and saves a folder", async () => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const changes: unknown[] = [];
  let current = view();
  const client = { request: async (cmd: { type: string; change?: { key: string; value: unknown } }) => {
    if (cmd.type === "doctor.run") return { checks: [], isRunning: false, checkedAt: null, includedLatest: false, needsAttention: false };
    if (cmd.type === "agy.runtime.check") return { saved: null, override: null, effective: null, valid: true, message: "" };
    if (cmd.type === "settings.set") {
      changes.push(cmd.change);
      if (cmd.change!.key === "htmlMcp") current = view({ enabled: cmd.change!.value as boolean, listening: cmd.change!.value as boolean });
      if (cmd.change!.key === "htmlMcpOutputDir") current = view({ ...current.htmlMcp, savedOutputDir: cmd.change!.value as string });
      return current;
    }
    return { models: [] };
  }, onEvent: () => () => {} } as unknown as Client;
  try {
    await act(async () => root.render(createElement(SettingsSheet, { client, settings: current, bot: null, plugins: null, initialSection: "setup", onClose() {} })));
    const toggle = host.querySelector<HTMLInputElement>('input[role="switch"][aria-label="Gemini app connection (Local MCP)"]')!;
    expect(toggle).not.toBeNull();
    expect(toggle.checked).toBe(false);
    expect(host.textContent).not.toContain(command);
    await act(async () => toggle.click());
    expect(changes).toEqual([{ key: "htmlMcp", value: true }]);
    expect(host.querySelector(".satellite-command code")?.textContent).toBe(command);
    expect(host.textContent).toContain("Ready.");
    const copy = host.querySelector<HTMLButtonElement>('button[aria-label="Copy the command"]')!;
    expect(copy.querySelector("svg")).not.toBeNull();
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledWith(command);

    const input = host.querySelector<HTMLInputElement>('input[aria-label="Output folder"]')!;
    expect(input.placeholder).toBe("/Users/me/.local/share/botling/html-out");
    const save = host.querySelector<HTMLButtonElement>('button[aria-label="Save: Output folder"]')!;
    expect(save.disabled).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, " /Users/me/charts ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(save.disabled).toBe(false);
    await act(async () => save.click());
    expect(changes[changes.length - 1]).toEqual({ key: "htmlMcpOutputDir", value: "/Users/me/charts" });
  } finally {
    await act(async () => root.unmount()); host.remove();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  }
});

it("shows a start problem as an alert and nothing at all without the core's answer", async () => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const client = { request: async (cmd: { type: string }) => cmd.type === "doctor.run"
    ? { checks: [], isRunning: false, checkedAt: null, includedLatest: false, needsAttention: false } : { models: [] }, onEvent: () => () => {} } as unknown as Client;
  try {
    const failed = view({ enabled: true, problem: "The Gemini app connection could not start: EACCES" });
    await act(async () => root.render(createElement(SettingsSheet, { client, settings: failed, bot: null, plugins: null, initialSection: "setup", onClose() {} })));
    expect([...host.querySelectorAll('[role="alert"]')].map((node) => node.textContent)).toContain("The Gemini app connection could not start: EACCES");
    await act(async () => root.render(createElement(SettingsSheet, { client, settings: settingsView({}), bot: null, plugins: null, initialSection: "setup", onClose() {} })));
    expect(host.querySelector('[aria-label="Gemini app connection (Local MCP)"]')).toBeNull();
  } finally {
    await act(async () => root.unmount()); host.remove();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  }
});
