// @vitest-environment jsdom
// Settings → Models & workers → Worker cache window: one folded line under the chosen engine's table; opened, a row per
// model of that engine with one dropdown (its default, No limit, a preset, or Custom… seconds). Each change saves that
// one model's entry; Default takes it out again.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SettingsSheet } from "../../src/renderer/Settings";
import { WorkerCacheWindowRows, cacheWindowModels, windowLabel } from "../../src/renderer/worker-cache-window-rows";
import { applySetting, settingsView } from "../../src/core/settings";
import { SettingsChange, type SettingsView } from "../../src/contract";
import type { ModelDiscovery } from "../../src/contract/model-discovery";
import { fakeClient, setReactActEnvironment } from "../helpers/typed-fakes";
import { loadSettingsShell, type SettingsShell } from "../settings-shell";

let settingsShell: SettingsShell;
beforeEach(async () => { settingsShell = await loadSettingsShell(); });
afterEach(async () => { await settingsShell.stop(); });

const click = (el: Element) => act(async () => (el as HTMLElement).click());
const pick = (el: HTMLSelectElement, value: string) => act(async () => { el.value = value; el.dispatchEvent(new Event("change", { bubbles: true })); });
const agyModels: ModelDiscovery = { status: "ready", source: "acp", message: "", models: [
  { id: "gemini-helium-high", name: "Gemini 4 Helium (High)", isDefault: true, efforts: null },
  { id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)", isDefault: false, efforts: null },
] };

it("labels windows compactly", () => {
  expect([30, 90, 120, 180, 150, 2_700, 3_600, 5_400].map(windowLabel)).toEqual(["30 s", "90 s", "2 min", "3 min", "2 min 30 s", "45 min", "1 h", "1 h 30 min"]);
});

it("lists the measured families, the engine's known models, what the runtime reports and what was saved, once each", () => {
  const ids = cacheWindowModels("agy", { "agy/gemini-x": 60, "claude/opus": 600 }, agyModels).map(m => m.id);
  expect(ids).toEqual(["gemini-helium", "gemini-4-hydrogen", "gemini-3.8-flash", "gemini-4-argon", "gemini-helium-high", "gemini-4-neon-low", "gemini-x"]);
  expect(cacheWindowModels("claude", {}, null, [{ id: "opus", label: "Opus" }]).map(m => m.id)).toEqual(["opus"]);
  expect(cacheWindowModels("codex", {}, null)).toEqual([]);
});

it("shows each model's default, saves one model's choice, and Default takes it out", async () => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  setReactActEnvironment(true);
  let raw: Record<string, unknown> = { workerCacheWindow: { "agy/gemini-helium": 300 } };
  const changes: SettingsChange[] = [];
  const render = () => root.render(createElement(WorkerCacheWindowRows, { engine: "agy", settings: settingsView(raw) as SettingsView, discovery: agyModels, change }));
  const change = async (next: SettingsChange) => { expect(SettingsChange.safeParse(next).success).toBe(true); changes.push(next); raw = applySetting(raw, next); await act(async () => render()); return true; };
  const select = (model: string) => host.querySelector(`select[aria-label="Cache window for ${model}"]`) as HTMLSelectElement;
  try {
    await act(async () => render());
    // Folded: one line that says what is set.
    expect(host.querySelector("select")).toBeNull();
    expect(host.textContent).toContain("Worker cache window");
    expect(host.textContent).toContain("measured defaults, else 50 min · 1 custom");
    await click(host.querySelector(".mw-cache-toggle")!);
    // The family's own saved choice; its efforts inherit it; Hydrogen shows its measured default; Neon has the 50 minutes.
    expect(select("gemini-helium").value).toBe("300");
    expect(select("gemini-helium-high").value).toBe("");
    expect(select("gemini-helium-high").options[0]!.textContent).toBe("Default · 5 min (family)");
    expect(select("gemini-4-hydrogen").options[0]!.textContent).toBe("Default · 2 min (measured)");
    expect(select("gemini-4-neon-low").options[0]!.textContent).toBe("Default · 50 min");
    // A preset, then No limit, then back to the default: each saves that one model's entry.
    await pick(select("gemini-4-neon-low"), "2700");
    await pick(select("gemini-helium-high"), "none");
    await pick(select("gemini-helium"), "");
    expect(changes.map(c => c.value)).toEqual([
      { model: "agy/gemini-4-neon-low", window: 2_700 }, { model: "agy/gemini-helium-high", window: "none" }, { model: "agy/gemini-helium", window: null },
    ]);
    expect(raw.workerCacheWindow).toEqual({ "agy/gemini-4-neon-low": 2_700, "agy/gemini-helium-high": "none" });
    expect(select("gemini-helium").options[0]!.textContent).toBe("Default · 90 s (measured)");
    // Custom…: whole seconds in bounds only.
    await pick(select("gemini-4-argon"), "__custom__");
    const input = host.querySelector('input[aria-label="Cache window for gemini-4-argon in seconds"]') as HTMLInputElement;
    const save = [...host.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === "Save") as HTMLButtonElement;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "5"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(([...host.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === "Save") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "240"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await click([...host.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === "Save")!);
    expect(save).toBeTruthy();
    expect(changes.at(-1)!.value).toEqual({ model: "agy/gemini-4-argon", window: 240 });
    expect(select("gemini-4-argon").value).toBe("240");
  } finally { await act(async () => root.unmount()); host.remove(); setReactActEnvironment(false); }
});

it("says Codex's 50 minutes, and a family's saved No limit as what an effort inherits", async () => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  setReactActEnvironment(true);
  const settings = settingsView({ workerCacheWindow: { "codex/gpt-x": "none" } }) as SettingsView;
  try {
    await act(async () => root.render(createElement(WorkerCacheWindowRows, { engine: "codex", settings, discovery: null, change: async () => true, known: [{ id: "gpt-y", label: "Y" }, { id: "gpt-x-high", label: "X" }] })));
    expect(host.textContent).toContain("· 50 min by default · 1 custom");
    await click(host.querySelector(".mw-cache-toggle")!);
    const blank = (model: string) => (host.querySelector(`select[aria-label="Cache window for ${model}"]`) as HTMLSelectElement).options[0]!.textContent;
    expect(blank("gpt-y")).toBe("Default · 50 min");
    expect(blank("gpt-x-high")).toBe("Default · no limit (family)");
  } finally { await act(async () => root.unmount()); host.remove(); setReactActEnvironment(false); }
});

it("sits under the chosen engine's table on the Models & workers page, folded", async () => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  setReactActEnvironment(true);
  const client = fakeClient(async (cmd) => (cmd.type === "agy.runtime.check" ? { valid: true } : { models: [], status: "error", source: "", message: "x" }));
  try {
    await act(async () => root.render(createElement(SettingsSheet, { client, settings: settingsView({}), bot: null, bots: [], plugins: null, initialSection: "models", onClose() {} })));
    const section = host.querySelector('section[aria-label="Worker cache window"]')!;
    expect(section).not.toBeNull();
    // Claude: no measured default, so 50 minutes unless the user sets another; its process note is shown.
    expect(section.textContent).toContain("· 50 min by default");
    expect(section.textContent).not.toContain("no limit by default");
    expect(section.textContent).toContain("with No limit, after 50 min");
    await click(section.querySelector(".mw-cache-toggle")!);
    expect((section.querySelector('select[aria-label="Cache window for opus"]') as HTMLSelectElement).options[0]!.textContent).toBe("Default · 50 min");
  } finally { await act(async () => root.unmount()); host.remove(); setReactActEnvironment(false); }
});
