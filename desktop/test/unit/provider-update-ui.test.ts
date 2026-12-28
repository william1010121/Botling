// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { OLD_SERVER_COMMAND_MESSAGE } from "../../src/main-v3/adapter-types";
import { RequestFailed } from "../../src/renderer/client";
import { DoctorSection } from "../../src/renderer/Doctor";
import type { DoctorView, EventEnvelope } from "../../src/contract";
import type { DoctorCheck, ProviderUpdate } from "../../src/contract/doctor";
import { fakeClient, setReactActEnvironment } from "../helpers/typed-fakes";

const claude: DoctorCheck = { tool: "claude", name: "Claude Code", isRequired: true, minimum: "2.1.111", status: "ok", version: "2.1.304", path: "/u/bin/claude", auth: null, latest: "2.1.305", summary: "Signed in.", fix: "'/u/bin/claude' update", updateCommand: "'/u/bin/claude' update" };
const command = "npm i -g --prefix '/u/.npm-global' @openai/codex@latest";
const codex: DoctorCheck = { tool: "codex", name: "Codex", isRequired: false, minimum: "0.99.0", status: "ok", version: "0.177.3", path: "/u/bin/codex", auth: null, latest: "0.180.0", summary: "Signed in.", fix: command, updateCommand: command };
const view = (extra: Partial<DoctorView> = {}, check: Partial<DoctorCheck> = {}, more: DoctorCheck[] = []): DoctorView => ({
  checks: [{ ...claude, ...check }, ...more], isRunning: false, checkedAt: Date.now(), includedLatest: true, needsAttention: false, ...extra,
});
type ProviderUpdateTool = DoctorCheck["tool"];
const ending = (extra: Partial<ProviderUpdate>): ProviderUpdate => ({ state: "done", from: "2.1.304", to: "2.1.305", reason: null, detail: null, ...extra });

async function page(first: DoctorView, lang: "en" | "zh-Hant" = "en") {
  setReactActEnvironment(true);
  const host = document.createElement("div"), root = createRoot(host);
  let listener!: (event: EventEnvelope) => void;
  const request = vi.fn(async (cmd: { type: string; tool?: string; confirmed?: boolean }) => {
    if (cmd.type !== "doctor.update") return first;
    const { [cmd.tool as ProviderUpdateTool]: _, ...rest } = first.updates ?? {};
    return { ...first, updates: cmd.confirmed === false ? rest : { ...rest, [cmd.tool!]: { state: "running", from: null, to: null, reason: null, detail: null } } };
  });
  await act(async () => root.render(createElement(DoctorSection, { client: fakeClient(request, { onEvent: (fn) => { listener = fn; return () => {}; } }), lang })));
  const named = (text: string) => [...host.querySelectorAll("button")].find(button => (button.getAttribute("aria-label") ?? button.textContent) === text) ?? null;
  return {
    host, request, named,
    button: (name = "Claude Code") => host.querySelector<HTMLButtonElement>(`button.doctor-update[data-tool="${name === "Codex" ? "codex" : "claude"}"]`),
    emit: (doctor: DoctorView) => act(async () => listener({ event: { type: "doctor.updated", doctor } } as EventEnvelope)),
    press: (button: HTMLButtonElement) => act(async () => button.click()),
    close: async () => { await act(async () => root.unmount()); setReactActEnvironment(false); },
  };
}

it("shows the installed and newest version, offers the update only when one is newer, and runs it on a press only", async () => {
  const current = await page(view({}, { latest: "2.1.304", fix: null }));
  expect(current.button()).toBeNull();
  expect(current.host.textContent).toContain("2.1.304latest");
  await current.close();
  const offline = await page(view({}, { latest: null, fix: null }));
  expect(offline.button()).toBeNull();
  expect(offline.host.textContent).toContain("2.1.304");
  await offline.close();

  const ui = await page(view());
  expect(ui.host.textContent).toContain("2.1.304→ 2.1.305");
  expect(ui.request.mock.calls.map(call => call[0].type)).toEqual(["doctor.view"]);
  expect(ui.button()!.getAttribute("aria-label")).toBe("Update Claude Code to 2.1.305");
  // The command line it replaces stays one click away as a copy icon.
  expect(ui.host.querySelector("code")).toBeNull();
  expect(ui.host.querySelector('button[aria-label="Copy the update command"]')).not.toBeNull();
  // One program only: no "Update all".
  expect(ui.named("Update all")).toBeNull();
  await ui.press(ui.button()!);
  expect(ui.request).toHaveBeenCalledWith({ type: "doctor.update", tool: "claude" });
  expect(ui.button()!.disabled).toBe(true);
  expect(ui.host.textContent).toContain("Updating…");
  await ui.emit(view({ updates: { claude: ending({}) } }, { version: "2.1.305", fix: null }));
  expect(ui.button()).toBeNull();
  expect(ui.host.textContent).toContain("Updated from 2.1.304 to 2.1.305. Bots already open use it after they restart.");
  await ui.close();
});

it("updates every program that can be with one press of Update all", async () => {
  const ui = await page(view({}, {}, [codex]), "zh-Hant");
  // An icon with a tooltip, like the row buttons.
  expect(ui.named("全部更新")!.textContent).toBe("");
  expect(ui.named("全部更新")!.title).toBe("全部更新");
  expect(ui.named("全部更新")!.querySelector("svg")).not.toBeNull();
  await ui.press(ui.named("全部更新")!);
  expect(ui.request).toHaveBeenCalledWith({ type: "doctor.update", tool: "claude" });
  expect(ui.request).toHaveBeenCalledWith({ type: "doctor.update", tool: "codex" });
  await ui.close();
});

it("says how much is at work before an update that would replace its files, and goes on only on a yes", async () => {
  const asked = view({ updates: { codex: ending({ state: "confirm", from: "0.177.3", to: null, workers: 2, turns: 1 }) } }, {}, [codex]);
  const ui = await page(asked, "zh-Hant");
  expect(ui.host.textContent).toContain("2 個執行中的 worker");
  expect(ui.host.textContent).toContain("1 個 bot 正在回合中");
  await ui.press(ui.named("取消")!);
  expect(ui.named("仍要更新")).toBeNull();
  // The no is kept by the app, so leaving the page and coming back does not ask again.
  expect(ui.request).toHaveBeenLastCalledWith({ type: "doctor.update", tool: "codex", confirmed: false });
  // Pressed again, the question comes back; yes sends it.
  await ui.press(ui.button("Codex")!);
  await ui.emit(asked);
  await ui.press(ui.named("仍要更新")!);
  expect(ui.request).toHaveBeenLastCalledWith({ type: "doctor.update", tool: "codex", confirmed: true });
  await ui.close();
});

it("shows why an update failed and lets it be tried again, also after coming back to the page", async () => {
  const ui = await page(view({ updates: { claude: ending({ state: "failed", to: null, reason: "exit", detail: "Error: no permission" }) } }), "zh-Hant");
  expect(ui.host.querySelector('[role="alert"]')!.textContent).toBe("更新失敗：Error: no permission");
  expect(ui.button()!.disabled).toBe(false);
  expect(ui.button()!.getAttribute("aria-label")).toBe("把 Claude Code 更新到 2.1.305");
  await ui.close();
});

it("shows an older background service's refusal in its own words, and Run again only for a failed request", async () => {
  const ui = await page(view());
  ui.request.mockRejectedValueOnce(new RequestFailed({ code: "conflict", message: OLD_SERVER_COMMAND_MESSAGE }));
  await ui.press(ui.button()!);
  expect(ui.host.querySelector('[role="alert"]')!.textContent).toBe(OLD_SERVER_COMMAND_MESSAGE);
  ui.request.mockRejectedValueOnce(new Error("connection lost"));
  await ui.press(ui.button()!);
  expect(ui.host.querySelector('[role="alert"]')!.textContent).toContain("Run again");
  await ui.close();
});

it("says calmly that there was nothing newer, and drops an ending that speaks of another version", async () => {
  const same = ending({ to: "2.1.304" });
  const ui = await page(view({ updates: { claude: same } }, { latest: "2.1.304", fix: null }), "zh-Hant");
  expect(ui.host.textContent).toContain("已是最新版（2.1.304）。");
  expect(ui.host.querySelector('[role="alert"]')).toBeNull();
  await ui.emit(view({ updates: { claude: same } })); // npm has 2.1.305, the user's channel does not
  expect(ui.host.textContent).toContain("你的更新頻道目前沒有比 2.1.304 更新的版本。");
  expect(ui.host.querySelector('[role="alert"]')).toBeNull();
  await ui.emit(view({ updates: { claude: ending({ state: "failed", to: null, reason: "exit", detail: "Error: no permission" }) } }, { version: "2.1.305", fix: null }));
  expect(ui.host.querySelector('[role="alert"]')).toBeNull();
  await ui.close();
});

it("keeps the button for a program that no longer starts when installing it again can repair it", async () => {
  const detail = "Error: Missing optional dependency @openai/codex-linux-x64.";
  const failedRow = view({ updates: { codex: ending({ state: "failed", from: "0.177.3", to: null, reason: "noVersion", detail }) } }, {}, [{ ...codex, status: "warning", version: null }]);
  const ui = await page(failedRow);
  expect(ui.host.querySelector('[role="alert"]')!.textContent).toContain("Update failed");
  expect(ui.button("Codex")).not.toBeNull();
  await ui.press(ui.button("Codex")!);
  expect(ui.request).toHaveBeenCalledWith({ type: "doctor.update", tool: "codex" });
  await ui.emit(view({ updates: { codex: ending({ from: null, to: "0.180.0" }) } }, {}, [{ ...codex, version: "0.180.0", fix: null }]));
  expect(ui.host.textContent).toContain("Installed 0.180.0. Bots already open use it after they restart.");
  await ui.close();
});

it("says why an install cannot be updated here instead of offering the button", async () => {
  const ui = await page(view({}, { updateBlocked: "homebrew" }), "zh-Hant");
  expect(ui.button()).toBeNull();
  expect(ui.host.textContent).toContain("Homebrew");
  await ui.close();
});

it("says in one sentence that the tested Antigravity runtime stays as it is", async () => {
  const agy: DoctorCheck = { tool: "antigravity", name: "Antigravity", isRequired: false, minimum: "1.4.3", status: "ok", version: "1.4.3", path: "/x/agy_acp_server.par", auth: null, latest: null, summary: "Verified.", fix: null, updateBlocked: "pinned" };
  const ui = await page(view({}, {}, [agy]), "zh-Hant");
  expect(ui.host.textContent).toContain("Botling 使用測試過的固定版本，這裡不提供更新。");
  expect(ui.host.querySelector('button.doctor-update[data-tool="antigravity"]')).toBeNull();
  await ui.close();
});

it("asks for the latest version again when the kept answer is old", async () => {
  const ui = await page(view({ checkedAt: 1000 }));
  expect(ui.request).toHaveBeenCalledWith({ type: "doctor.run", includeLatest: true });
  await ui.close();
});
