// @vitest-environment jsdom
// The 4A worker wall (WorkerOverview.tsx) in the chat's place, without any Workflow: the guards of the overview flow that moved from
// App.tsx into app/use-worker-overview.ts (CS-20). Opening it shows Chat; a tab pick and a rail pick of another bot close it for good;
// a watched worker, a tab, Storage or Resource dispatch only cover it.
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { BotView, ResultOf } from "../../src/contract";
import { settingsView } from "../../src/core/settings";
import { App } from "../../src/renderer/App";
import { useWorkerOverview } from "../../src/renderer/app/use-worker-overview";
import { DISPATCH_TAB, STORAGE_TAB } from "../../src/renderer/main-tabs";
import { WorkspaceStore } from "../../src/renderer/store";
import { fake, fakeClient } from "../helpers/typed-fakes";

const base: BotView = { id: "project", name: "Project", role: "manager", avatar: "square", folder: "/work",
  phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const group = { id: "batch", title: "Batch" };
const project: BotView = { ...base, subagentRows: ["a", "b", "c", "d"].map(id => ({ id, title: id, prompt: id, status: "running", head: "claude", group,
  startedAt: 1, settled: false, endedAt: null, unsettledAt: null })) };
const other: BotView = { ...base, id: "other", name: "Other", folder: "/other" };

it("opens the wall from a big job's row; a tab pick (Chat, Resource dispatch) and a rail pick of another bot close it, and it does not come back", async () => {
  const store = new WorkspaceStore(async (id = project.id): Promise<ResultOf<"chat.snapshot">> => ({
    epoch: "fixture", seq: 0, bots: [project, other], imported: null, settings: settingsView({ railCollapsed: false }),
    components: {}, plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
    chat: { botId: id, messages: [], running: null, live: [], runs: [], heads: null },
  }));
  await store.select(project.id);
  const request = vi.fn(async (cmd: { type: string } & Record<string, unknown>) => cmd.type === "subagent.view"
    ? { subagent: { id: cmd.subagentId, steps: [], messages: [] } } : { specs: [] });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // The desktop shell's resources bridge: Resource dispatch is offered as a tab.
  vi.stubGlobal("botling", { dispatchResources: async () => null });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const click = async (selector: string) => {
    const button = host.querySelector<HTMLButtonElement>(selector);
    expect(button, selector).toBeTruthy();
    await act(async () => button!.click());
  };
  const wall = () => host.querySelector(".wkov-main");
  const openWall = async () => {
    await click(`.rail-wk[data-bot="${project.id}"] .rail-wk-job.many .rail-wk-open`);
    expect(wall()).toBeTruthy();
    expect(store.selected).toBe(project.id);
    // The wall is no tab: nothing in the switch is pressed while it shows.
    expect(host.querySelector('.board-switch [aria-pressed="true"]')).toBeNull();
  };
  try {
    await act(async () => root.render(createElement(App, { client: fakeClient(request), store })));
    await openWall();
    expect(wall()!.querySelectorAll(".wkov-detail.pane")).toHaveLength(4);
    // A tab pick in the switch (Chat) goes through overview.choose: the wall closes, and Chat is pressed again.
    await click(".board-switch .tab-track > button:not([data-tab])");
    expect(wall()).toBeNull();
    expect(host.querySelector(".board-switch .tab-track > button:not([data-tab])")?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
    expect(wall()).toBeNull();
    // The wall and the Resource dispatch tab exclude each other: picking the tab closes the wall, opening the wall leaves the tab.
    const dispatchButton = `.board-switch button[data-tab="${DISPATCH_TAB}"]`;
    await openWall();
    await click(dispatchButton);
    expect(wall()).toBeNull();
    expect(host.querySelector(".dispatch-tab")).toBeTruthy();
    expect(host.querySelector(dispatchButton)?.getAttribute("aria-pressed")).toBe("true");
    await openWall();
    expect(host.querySelector(".dispatch-tab")).toBeNull();
    expect(host.querySelector(dispatchButton)?.getAttribute("aria-pressed")).toBe("false");
    // A rail pick of another bot (not a workflow sub bot of the wall's project) closes it; coming back shows the chat, not the wall.
    await openWall();
    await click(`.bot-row[data-bot="${other.id}"]`);
    await act(async () => { await store.select(other.id); });
    expect(wall()).toBeNull();
    await click(`.bot-row[data-bot="${project.id}"]`);
    await act(async () => { await store.select(project.id); });
    expect(wall()).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});

type Overview = ReturnType<typeof useWorkerOverview>;

it("keeps every guard of the moved overview flow: open's side effects, covered hides without closing, choose and keepFor close", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const workflowChild: BotView = { ...base, id: "wf", parent: project.id, workflow: { startedAt: 1 } };
  const plainChild: BotView = { ...base, id: "sub", parent: project.id };
  let chatBot = other.id;
  const store = fake<WorkspaceStore>({ watch: vi.fn(), select: vi.fn(async (id: string) => { chatBot = id; }), getView: () => ({ chat: { botId: chatBot } }) as never });
  const chooseTab = vi.fn();
  const setWhiteboardOn = vi.fn();
  const setError = vi.fn();
  let hook!: Overview;
  let setCovered!: (covered: boolean) => void;
  function Harness() {
    const [covered, cover] = useState(false);
    setCovered = cover;
    hook = useWorkerOverview({ client: fakeClient(async () => ({})), store, bot: project, covered, chooseTab, setWhiteboardOn, setError });
    return null;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(Harness)));
    expect(hook.on).toBe(false);
    await act(async () => hook.open(project.id, "batch"));
    expect(hook.on).toBe(true);
    expect(hook.current).toEqual({ botId: project.id, job: "batch" });
    expect(setError).toHaveBeenCalledWith(null);
    expect(setWhiteboardOn).toHaveBeenCalledWith(false);
    expect(store.watch).toHaveBeenCalledWith(null);
    expect(store.select).toHaveBeenCalledWith(project.id);
    // Opening shows Chat underneath (no tab, no Storage, no dispatch): through the raw tab pick, which does not close the wall.
    expect(chooseTab).toHaveBeenLastCalledWith(project.id, null);
    // A watched worker, a tab, Storage or Resource dispatch covers it; when that goes, the wall is back.
    await act(async () => setCovered(true));
    expect(hook.on).toBe(false);
    expect(hook.current).not.toBeNull();
    await act(async () => setCovered(false));
    expect(hook.on).toBe(true);
    // Opening for the bot already in the chat does not select it again.
    (store.select as ReturnType<typeof vi.fn>).mockClear();
    await act(async () => hook.open(project.id, null));
    expect(store.select).not.toHaveBeenCalled();
    // Every tab pick through choose closes it and still picks the tab (Storage here; runBuiltin and the switch use this choose).
    chooseTab.mockClear();
    await act(async () => hook.choose(project.id, STORAGE_TAB));
    expect(hook.current).toBeNull();
    expect(chooseTab).toHaveBeenCalledExactlyOnceWith(project.id, STORAGE_TAB);
    // Rail picks: a workflow sub bot of the wall's project keeps it; a plain sub bot, another bot, an unknown bot or the web close it.
    for (const [target, web, kept] of [[workflowChild, false, true], [plainChild, false, false], [other, false, false], [undefined, false, false],
      [workflowChild, true, false]] as const) {
      await act(async () => hook.open(project.id, null));
      await act(async () => hook.keepFor(target, web));
      expect(hook.current !== null, `${target?.id ?? "unknown"} web=${web}`).toBe(kept);
    }
    await act(async () => hook.open(project.id, null));
    await act(async () => hook.close());
    expect(hook.current).toBeNull();
    expect(hook.on).toBe(false);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
