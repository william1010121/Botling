// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DoctorSection } from "../../src/renderer/Doctor";
import type { DoctorView, EventEnvelope } from "../../src/contract";
import { fakeClient, setReactActEnvironment } from "../helpers/typed-fakes";

const view = (extra: Partial<DoctorView> = {}, check: Partial<DoctorView["checks"][number]> = {}): DoctorView => ({
  checks: [{ tool: "claude", name: "Claude Code", isRequired: true, minimum: "2.1.111", status: "ok", version: "2.1.304", path: "/u/bin/claude", auth: null, latest: "2.1.305", summary: "Signed in.", fix: "'/u/bin/claude' update", ...check }],
  isRunning: false, checkedAt: Date.now(), includedLatest: true, needsAttention: false, ...extra,
});

async function page(first: DoctorView, lang: "en" | "zh-Hant" = "en") {
  setReactActEnvironment(true);
  const host = document.createElement("div"), root = createRoot(host);
  let listener!: (event: EventEnvelope) => void;
  const request = vi.fn(async (cmd: { type: string }) => cmd.type === "doctor.updateClaude" ? { ...first, claudeUpdate: { state: "running", from: "2.1.304", to: null, reason: null, detail: null } } : first);
  await act(async () => root.render(createElement(DoctorSection, { client: fakeClient(request, { onEvent: (fn) => { listener = fn; return () => {}; } }), lang })));
  return {
    host, request,
    button: () => host.querySelector<HTMLButtonElement>("button.doctor-update"),
    emit: (doctor: DoctorView) => act(async () => listener({ event: { type: "doctor.updated", doctor } } as EventEnvelope)),
    close: async () => { await act(async () => root.unmount()); setReactActEnvironment(false); },
  };
}

it("offers the update only when a newer version is known, and runs it on click only", async () => {
  const current = await page(view({}, { latest: "2.1.304", fix: null }));
  expect(current.button()).toBeNull();
  await current.close();
  const offline = await page(view({}, { latest: null, fix: null }));
  expect(offline.button()).toBeNull();
  expect(offline.host.textContent).toContain("2.1.304");
  await offline.close();

  const ui = await page(view());
  expect(ui.request.mock.calls.map(call => call[0].type)).toEqual(["doctor.view"]);
  expect(ui.button()!.getAttribute("aria-label")).toBe("Update Claude Code to 2.1.305");
  // The command line it replaces stays one click away as a copy icon.
  expect(ui.host.querySelector("code")).toBeNull();
  expect(ui.host.querySelector('button[aria-label="Copy the update command"]')).not.toBeNull();
  await act(async () => ui.button()!.click());
  expect(ui.request).toHaveBeenCalledWith({ type: "doctor.updateClaude" });
  expect(ui.button()!.disabled).toBe(true);
  expect(ui.host.textContent).toContain("Updating…");
  await ui.emit(view({ claudeUpdate: { state: "done", from: "2.1.304", to: "2.1.305", reason: null, detail: null } }, { version: "2.1.305", fix: null }));
  expect(ui.button()).toBeNull();
  expect(ui.host.textContent).toContain("Updated to 2.1.305. Bots already open use it after they restart.");
  await ui.close();
});

it("shows why an update failed and lets it be tried again, also after coming back to the page", async () => {
  const ui = await page(view({ claudeUpdate: { state: "failed", from: "2.1.304", to: null, reason: "exit", detail: "Error: no permission" } }), "zh-Hant");
  expect(ui.host.querySelector('[role="alert"]')!.textContent).toBe("更新失敗：Error: no permission");
  expect(ui.button()!.disabled).toBe(false);
  expect(ui.button()!.getAttribute("aria-label")).toBe("把 Claude Code 更新到 2.1.305");
  await ui.close();
});

it("says calmly that there was nothing newer, and drops an ending that speaks of another version", async () => {
  const same = { state: "done", from: "2.1.304", to: "2.1.304", reason: null, detail: null } as const;
  const ui = await page(view({ claudeUpdate: same }, { latest: "2.1.304", fix: null }), "zh-Hant");
  expect(ui.host.textContent).toContain("已是最新版（2.1.304）。");
  expect(ui.host.querySelector('[role="alert"]')).toBeNull();
  await ui.emit(view({ claudeUpdate: same })); // npm has 2.1.305, the user's channel does not
  expect(ui.host.textContent).toContain("你的更新頻道目前沒有比 2.1.304 更新的版本。");
  expect(ui.host.querySelector('[role="alert"]')).toBeNull();
  await ui.emit(view({ claudeUpdate: { state: "failed", from: "2.1.304", to: null, reason: "exit", detail: "Error: no permission" } }, { version: "2.1.305", fix: null }));
  expect(ui.host.querySelector('[role="alert"]')).toBeNull();
  await ui.close();
});

it("says why an install cannot be updated here instead of offering the button", async () => {
  const ui = await page(view({}, { updateBlocked: "homebrew" }), "zh-Hant");
  expect(ui.button()).toBeNull();
  expect(ui.host.textContent).toContain("Homebrew");
  await ui.close();
});

it("asks for the latest version again when the kept answer is old", async () => {
  const ui = await page(view({ checkedAt: 1000 }));
  expect(ui.request).toHaveBeenCalledWith({ type: "doctor.run", includeLatest: true });
  await ui.close();
});
