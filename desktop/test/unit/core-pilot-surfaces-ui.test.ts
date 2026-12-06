// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { pilotBots, type PilotBridge, type PilotApproval, type PilotEvent,
  type PilotEngineModel, type PilotInput, type PilotMachineEvent, type PilotMessage, type PilotResult, type PilotWorkerDefaultsPatch } from "../../src/contract/pilot";
import { pilotFrameOrigin, pilotHtmlOrigin, pilotOrigin } from "../../src/contract/pilot-wire";
import { duelSurface, noteContribution, type SurfaceCatalog, type SurfaceRoute } from "../../src/contract/pilot-surfaces";
import { avatarURL } from "../../src/renderer/avatars";
import { PilotActions } from "../../src/renderer/pilot/actions";
import { pilotAvatar } from "../../src/renderer/pilot/avatars";
import { MessageActions, MessageText } from "../../src/renderer/pilot/chat";
import { EventCenterView } from "../../src/renderer/pilot/event-center";
import { MachinePool } from "../../src/renderer/pilot/index";
import { PilotUpdateMenu } from "../../src/renderer/pilot/updates";
import { PilotRail } from "../../src/renderer/pilot/rail";
import { SurfaceShell } from "../../src/renderer/pilot/shell";
import { PilotModel, PilotWrites } from "../../src/renderer/pilot/model";
import { defaultBotEngines, readBotEngines, saveBotEngines } from "../../src/renderer/pilot/preferences";
import { eventBadge, readRoute, routeHash, routinesSurface } from "../../src/renderer/pilot/surface-data";
import { ThreadDrawer } from "../../src/renderer/pilot/thread";
import { deferred } from "../kernel-driver";

const projectId = "project";
const surfaceId = "research-os";
const route = (entityId: string): SurfaceRoute => ({ projectId, surfaceId, entityId });
const good = (value: unknown): PilotResult => ({ ok: true, value });

function mount(respond: PilotBridge["post"]) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const post = vi.fn(respond);
  const writes = new PilotWrites({ post, refresh: () => {} });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanup = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return { post, host, render: async (child: ReturnType<typeof createElement>, machineId = "local") => {
    await act(async () => root.render(createElement(PilotActions.Provider, { value: { post, writes, machineId } }, child)));
  } };
}

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.unstubAllGlobals();
  localStorage.removeItem("pilot:pinned:local");
  localStorage.removeItem("pilot:pinned:lab");
  localStorage.removeItem("pilot:idle:local");
  localStorage.removeItem("pilot:idle:lab");
  for (const key of ["pilot:engines:local:project", "pilot:engines:lab:project", "pilot:engines:local:other", "pilot:defaults:local"]) {
    localStorage.removeItem(key);
  }
});

function threadPage(entityId: string, execution = "available") {
  return { route: route(entityId), execution, nextBefore: null, messages: [{
    sequence: 1, workerId: "worker", text: "Thread for " + entityId,
    reply: "Reply for " + entityId, entityId, status: "completed", exitPending: false,
  }] };
}

it("keys the actual thread drawer to its entity and discards a late response from the preceding drawer", async () => {
  const late = deferred<PilotResult>();
  const close = vi.fn();
  const { host, render, post } = mount(async (input) => {
    if (input.type !== "surfaceThread") throw new Error("Unexpected action");
    return input.target.entityId === "alpha" ? late.promise : good(threadPage("beta", "verified-engine-required"));
  });
  const drawer = (entityId: string) => createElement(ThreadDrawer, {
    key: routeHash(route(entityId)), route: route(entityId), title: "Research OS", connection: { online: true, revision: 1 }, close,
  });
  await render(drawer("alpha"));
  await render(drawer("beta"));
  await act(async () => late.resolve(good(threadPage("alpha"))));
  expect(post.mock.calls.map(([input]) => input)).toMatchObject([
    { type: "surfaceThread", target: { entityId: "alpha" } }, { type: "surfaceThread", target: { entityId: "beta" } },
  ]);
  expect(host.textContent).toContain("Reply for beta");
  expect(host.textContent).not.toContain("Reply for alpha");
  expect(host.querySelector("form")).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='關閉對話']")?.click());
  expect(close).toHaveBeenCalledOnce();
});

it("resolves the chosen event option once and retries an uncertain transport with the same request ID", async () => {
  const uncertain = deferred<PilotResult>();
  const pending = [{ ...route("alpha"), id: "gate", gate: "last-epoch", version: 1, requestedAt: 1000,
    dueAt: null, status: "pending", evidence: [], options: [
      { id: "yes", label: "Yes", result: "approved" }, { id: "no", label: "No", result: "rejected" },
    ] }] as const;
  const resolves: PilotInput[] = [];
  const { host, post, render } = mount(async (input) => {
    if (input.type === "eventResolve") {
      resolves.push(input);
      return resolves.length === 1 ? uncertain.promise : good({});
    }
    return good({ projectId, cursor: 0, nextBefore: null, entries: [], pending });
  });
  const open = vi.fn();
  await render(createElement(EventCenterView, { id: projectId, connection: { online: true, revision: 1 }, open,
    markSeen: () => {} }));
  const rejected = [...host.querySelectorAll("button")].find((button) => button.textContent === "No")!;
  await act(async () => host.querySelector<HTMLButtonElement>(".text-button")?.click());
  expect(open).toHaveBeenCalledWith({ surfaceId, entityId: "alpha" });
  await act(async () => { rejected.click(); rejected.click(); });
  expect(resolves).toHaveLength(1);
  expect(resolves[0]).toMatchObject({ expectedVersion: 1, decisionId: "gate", optionId: "no" });
  await act(async () => uncertain.resolve({ ok: false, status: 503 }));
  await act(async () => rejected.click());
  expect(resolves).toEqual([resolves[0], resolves[0]]);
  expect(post.mock.calls[0][0]).toMatchObject({ type: "eventCenter", id: projectId });
  expect(rejected.disabled).toBe(true);
});

it("refreshes surface readers only for the selected project's invalidations and reloads on reconnect", async () => {
  let emit: (event: PilotEvent) => void = () => {};
  const model = new PilotModel({
    post: async () => good([]),
    subscribe(fn) { emit = (event) => fn({ ...event, machineId: "local" }); return () => {}; },
    connect: async () => {},
  });
  const stop = model.connect();
  model.select(projectId);
  emit({ type: "ready", surfaces: true });
  expect(model.get()).toMatchObject({ online: true, surfaces: true, surfaceRevision: 1 });
  emit({ type: "changed", projectIds: ["other"] });
  expect(model.get().surfaceRevision).toBe(1);
  emit({ type: "changed", projectIds: [projectId] });
  expect(model.get().surfaceRevision).toBe(2);
  emit({ type: "offline" });
  expect(model.get().online).toBe(false);
  emit({ type: "ready", surfaces: true });
  expect(model.get().surfaceRevision).toBe(3);
  stop();
  expect(readRoute(routeHash(route("alpha")))).toEqual(route("alpha"));
  expect(readRoute("#project=..&surface=research-os")).toBeUndefined();
  expect(eventBadge(undefined, new Set())).toBe(0);
});

it("uses the 8A machine selector, preserves one open pin across Surfaces and renders scoped Chat and Thread assets", async () => {
  const visual = { id: "a".repeat(64), title: "Plot" };
  const pluginId = "sample";
  const revision = "1";
  const pins = ["alpha", "beta"].map((id) => ({
    id, pluginId, revision, slot: "pinItems", contribution: "sample.pin", messageId: null, fallback: id, data: { text: id },
  }));
  const approvals = new Map<string, PilotApproval[]>([
    ["lab", [{ id: "approval", version: 1, kind: "approve", prompt: "Allow the lab job?" }]],
  ]);
  const [local, lab] = ["local", "lab"];
  const inventory = { defaultMachine: local, machines: [local, lab].map((id) => ({ id, label: id })) };
  const project = { id: projectId, name: "Shared project" };
  const post = vi.fn(async (input: PilotInput, machineId = local) => {
    switch (input.type) {
      case "bots": return good([project]);
      case "plugins": return good([{ pluginId, revision, ui: { tabs: [], chatCards: [],
        pinItems: [{ id: "sample.pin", title: "Pin", entry: "pin.html" }] } }]);
      case "snapshot": return good({ project, nextBefore: null, halted: false, workers: [], pins,
        approvals: approvals.get(machineId) ?? [], permissions: { reply: true, approve: true }, engineUsage: { claude: 0.5 },
        attachments: [{ messageId: 1, id: 0, name: "input.txt", sha256: visual.id }],
        messages: [
          { id: 1, role: "coordinator", text: "Plot", htmlRenders: [visual] },
          { id: 2, role: "user", text: "Show the results" },
          { id: 3, role: "coordinator", text: "Here are the results" },
          { id: 4, role: "worker", text: "Worker follow-up" },
        ],
      });
      case "surfaceCatalog": return good([{ surfaceId, schemaVersion: 1, granted: true, title: "Research OS" }]);
      case "surfaceView": return good({ route: { projectId, surfaceId: input.target.surfaceId }, state: [], links: [], nextBefore: null });
      case "surfaceThread": return good({ ...threadPage("ignored"), route: { projectId, surfaceId }, messages: [{
        ...threadPage("ignored").messages[0], entityId: null, reply: null, htmlRenders: [visual],
      }] });
      case "eventCenter": return good({ projectId, cursor: 0, nextBefore: null, entries: [], pending: [{
        ...route("alpha"), id: "gate", gate: "review", version: 1, requestedAt: 1000, dueAt: null, status: "pending",
        evidence: [], options: [{ id: "yes", label: "Yes", result: "approved" }, { id: "no", label: "No", result: "rejected" }],
      }] });
      case "routines": return good({ routines: [], nextBefore: null });
      case "decide":
        approvals.delete(machineId);
        return good({ version: input.decision.version + 1 });
      default: throw new Error("Unexpected action: " + input.type);
    }
  });
  const handlers = new Set<(event: PilotMachineEvent) => void>();
  const bridge = {
    machines: async () => inventory,
    pilotReloadUi: vi.fn(),
    pilotRestartCore: vi.fn(),
    pilotRestartApp: vi.fn(),
    post,
    async connect(machineId = local) {
      for (const handler of handlers) handler({ type: "ready", surfaces: true, machineId });
    },
    subscribe(handler) { handlers.add(handler); return () => { handlers.delete(handler); }; },
  } satisfies PilotBridge;
  const hash = window.location.hash;
  window.history.replaceState(null, "", "#");
  vi.stubGlobal("pilot", bridge);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const { host, render } = mount(post);
  const restore = cleanup!;
  cleanup = async () => {
    await restore();
    window.history.replaceState(null, "", hash || "#");
  };
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const click = (label: string) => act(async () => button(label).click());
  const visualURL = (machineId: string) => `${pilotHtmlOrigin}/${machineId}/${projectId}/${visual.id}`;
  await render(createElement(MachinePool, { inventory }));
  expect(host.querySelector(".messages iframe")?.getAttribute("src")).toBe(visualURL(local));
  const turn = host.querySelector('.chat-turn:has([data-message="2"])')!;
  expect(turn.querySelector(":scope > .user")?.textContent).toContain("Show the results");
  expect([...turn.querySelectorAll(".chat-board > article")].map((note) => note.getAttribute("data-message"))).toEqual(["3", "4"]);
  expect(button("Claude")).toBeNull();
  await click("引擎與模型");
  expect(button("Claude").querySelector(".cx-engine-usage")?.textContent).toBe("50%");
  expect(button("Codex").querySelector("[data-known]")?.getAttribute("data-known")).toBe("false");
  await click("引擎與模型");
  expect(host.querySelector(".cx-engine-menu")).toBeNull();
  expect(button("事件中心").textContent).toContain("1");
  expect(host.querySelector('.chat-board > [data-message="4"] .chat-byline img')?.getAttribute("src")).toBe(pilotAvatar("worker:" + projectId));
  expect(button("引用回覆")).toBeTruthy();
  expect(host.querySelector(".cx-sheet")).toBeNull();
  expect(host.querySelector(".cx-pins")?.textContent).toBe("alphabeta");
  expect(button("釘選卡片")).toBeTruthy();

  await click("Pin：alpha");
  await click("Pin：beta");
  expect(host.querySelectorAll(".cx-sheet")).toHaveLength(1);
  expect(button("Pin：alpha").getAttribute("aria-expanded")).toBe("false");
  expect(button("Pin：beta").getAttribute("aria-expanded")).toBe("true");
  await click("Research OS");
  expect(button("Pin：beta").getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector(".cx-sheet iframe")?.getAttribute("src")).toBe(`${pilotFrameOrigin}/local/sample/1/pin.html`);

  await act(async () => {
    const machine = host.querySelector<HTMLSelectElement>("select[aria-label='機器']")!;
    machine.value = lab;
    machine.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(window.location.hash).toContain("machine=lab");
  expect(host.querySelector(".messages iframe")?.getAttribute("src")).toBe(visualURL(lab));
  expect(host.querySelector("a[download]")?.getAttribute("href")).toBe(`${pilotOrigin}/attachments/lab/${projectId}/1/0`);
  expect(host.querySelector(".cx-sheet")).toBeNull();
  expect(button("事件中心").textContent).toContain("2");

  await click("事件中心");
  expect(host.querySelector(".cx-pins")?.textContent).toBe("alphabeta");
  expect(host.textContent).toContain("Allow the lab job?");
  const allow = [...host.querySelectorAll("button")].find((item) => item.textContent === "允許")!;
  await act(async () => allow.click());
  expect(post).toHaveBeenCalledWith({ type: "decide", id: "approval", decision: { kind: "approve", decision: "allow", version: 1 } }, lab);
  expect(button("事件中心").querySelector(".event-badge")?.textContent).toBe("1");

  await click("Research OS");
  await click("切換 Surface 對話");
  expect(host.querySelector(".thread-drawer iframe")?.getAttribute("src")).toBe(visualURL(lab));
  expect(host.querySelector(".thread-drawer form.cx")).toBeTruthy();
});

it("preserves engine reply drafts and retries the same denied choice with Surface OS unavailable", async () => {
  const uncertain = deferred<PilotResult>();
  const commands: PilotInput[] = [];
  const { host, render } = mount(async (input) => {
    if (input.type !== "decide") throw new Error("Unexpected action: " + input.type);
    commands.push(input);
    return commands.length === 1 ? uncertain.promise : good({});
  });
  const approvals: PilotApproval[] = [
    { id: "approve", kind: "approve", version: 3, prompt: "Pending approval" },
    { id: "reply", kind: "reply", version: 2, prompt: "Pending reply" },
  ];
  const view = (reply: boolean) => createElement(EventCenterView, {
    id: projectId, connection: { online: false, revision: 1 }, open: vi.fn(), markSeen: vi.fn(),
    approvals, approvalOnline: true, approvalPermissions: { approve: true, reply },
  });
  const button = (name: string) => [...host.querySelectorAll("button")].find((item) => item.textContent === name)!;
  await render(view(false));
  expect(host.querySelector("textarea")?.readOnly).toBe(true);
  expect(button("回覆").disabled).toBe(true);
  const deny = button("拒絕");
  await act(async () => { deny.click(); deny.click(); });
  expect(commands).toEqual([{ type: "decide", id: "approve", decision: { kind: "approve", version: 3, decision: "deny" } }]);
  await act(async () => uncertain.resolve({ ok: false, status: 503 }));
  expect(button("允許").disabled).toBe(true);
  await act(async () => button("重試拒絕").click());
  expect(commands).toEqual([commands[0], commands[0]]);

  await render(view(true));
  const reply = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(reply, "Continue");
    reply.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await render(createElement("div"));
  await render(view(true));
  expect(host.querySelector("textarea")?.value).toBe("Continue");
  await act(async () => button("回覆").click());
  expect(commands.at(-1)).toEqual({ type: "decide", id: "reply", decision: { kind: "reply", version: 2, text: "Continue" } });
});


it("shows only built-in tabs and granted project Surfaces, with a fallback for ungranted deep links", async () => {
  const notePlugin = "botling.note";
  const catalog: SurfaceCatalog = [
    { surfaceId: "chat", schemaVersion: 1, title: "Chat", granted: true },
    { surfaceId, schemaVersion: 1, title: "Research OS", granted: false },
    { surfaceId: duelSurface, schemaVersion: 1, title: "Design Duel", granted: false },
    { surfaceId: notePlugin, schemaVersion: 1, title: "Note", granted: false, view: {
      kind: "frame", pluginId: notePlugin, revision: "1", slot: "tabs", contribution: noteContribution, entry: "note.html",
    } },
    { surfaceId: "other-surface", schemaVersion: 1, title: "Other Surface", granted: false },
  ];
  const plugins = [notePlugin, "inventory-only"].map((pluginId) => ({
    pluginId, revision: "1", ui: { tabs: [pluginId === notePlugin
      ? { id: noteContribution, title: "Note", entry: "note.html" }
      : { id: "inventory-only.tab", title: "Inventory only", entry: "index.html" }], chatCards: [], pinItems: [] },
  }));
  const { host, post, render } = mount(async (input) => {
    if (input.type === "surfaceCatalog") return good(catalog);
    if (input.type === "eventCenter") return good({ projectId, cursor: 0, nextBefore: null, entries: [], pending: [] });
    throw new Error("Unexpected action: " + input.type);
  });
  const navigate = vi.fn();
  const view = (route: SurfaceRoute, revision: number) => createElement(SurfaceShell, {
    route, connection: { online: true, revision }, surfaces: true, plugins, navigate, approvals: [],
    permissions: { reply: true, approve: true }, children: () => "Project chat",
  });
  const tabs = () => [...host.querySelectorAll(".surface-switch button")].map((button) => button.getAttribute("aria-label"));
  const chat = { projectId, surfaceId: "chat" };
  await render(view(chat, 1));
  expect(tabs()).toEqual(["對話", "事件中心"]);
  const routines = host.querySelector<HTMLButtonElement>('.surface-bar-end button[aria-label="排程"]')!;
  expect(routines.getAttribute("aria-pressed")).toBe("false");
  await act(async () => routines.click());
  expect(navigate).toHaveBeenLastCalledWith({ projectId, surfaceId: routinesSurface });

  const deepLink = readRoute(routeHash({ projectId, surfaceId: notePlugin }))!;
  await render(view(deepLink, 1));
  expect(tabs()).toEqual(["對話", "事件中心"]);
  expect(host.querySelector(".empty-note")?.textContent).toBe("這個專案尚未授權此 Surface。");
  expect(host.querySelector("iframe")).toBeNull();
  expect(post.mock.calls.map(([input]) => input.type)).toEqual(["surfaceCatalog", "eventCenter"]);

  for (const entry of catalog) {
    if (entry.surfaceId !== duelSurface) entry.granted = true;
  }
  await render(view(chat, 2));
  expect(tabs()).toEqual(["對話", "Research OS", "Note", "Other Surface", "事件中心"]);
  await act(async () => host.querySelector<HTMLButtonElement>('.surface-switch button[aria-label="Note"]')?.click());
  expect(navigate).toHaveBeenCalledWith({ projectId, surfaceId: notePlugin });
});

it("opens the Note frame from the top bar when Surface OS is unavailable", async () => {
  const notePlugin = "botling.note";
  const { host, post, render } = mount(async (input) => {
    throw new Error("Unexpected action: " + input.type);
  });
  function Shell() {
    const [route, navigate] = useState<SurfaceRoute>({ projectId, surfaceId: "chat" });
    return createElement(SurfaceShell, {
      route, navigate, connection: { online: true, revision: 1 }, surfaces: false, approvals: [],
      plugins: [{
        pluginId: notePlugin, revision: "1",
        ui: { tabs: [{ id: noteContribution, title: "Note", entry: "note.html" }], chatCards: [], pinItems: [] },
      }],
      permissions: { reply: true, approve: true }, children: () => "Project chat",
    });
  }

  await render(createElement(Shell));
  const noteTab = host.querySelector<HTMLButtonElement>('.surface-switch button[aria-label="Note"]');
  expect(noteTab).not.toBeNull();
  expect(host.querySelector("iframe")).toBeNull();

  await act(async () => noteTab?.click());

  expect(noteTab?.getAttribute("aria-pressed")).toBe("true");
  expect(host.querySelector('iframe[title="Note"]')?.getAttribute("src"))
    .toBe(`${pilotFrameOrigin}/local/${notePlugin}/1/note.html`);
  expect(host.querySelector(".empty-note")).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

it("counts workers and workflows in the rail without fetching scheduled Routines", async () => {
  const bots = pilotBots.parse([{ id: projectId, name: "Project", role: "project" }]);
  const { host, render, post } = mount(async (input) => {
    if (input.type === "routines") return good({ nextBefore: null, routines: [{
      id: "schedule", kind: "recurring", task: "Scheduled task", status: "active",
      cron: "0 9 * * *", at: null, timezone: "Asia/Taipei",
    }] });
    if (input.type === "surfaceView") return good({
      route: { projectId, ...input.target }, links: [], nextBefore: null,
      state: input.target.surfaceId === duelSurface ? [{
        projectId, surfaceId: duelSurface, id: "design", version: 1, stale: false, refs: [], observations: [],
        data: { kind: "duel", title: "Design workflow", brief: "Compare approaches", status: "confirmed" },
        command: { workerId: "designer", status: "running", exitPending: false, report: null },
      }] : [],
    });
    throw new Error("Unexpected action: " + input.type);
  });
  await render(createElement(PilotRail, {
    bots, selected: projectId, route: { projectId, surfaceId: "chat" },
    snapshot: { workers: [{ id: "worker", task: "Real task", status: "running" }], approvals: [], messages: [] },
    connection: { online: true, revision: 0 }, surfaces: true, select: vi.fn(), openTarget: vi.fn(), footer: null,
  }));
  expect(host.querySelector(".rail-wk-pill .rail-wk-count")?.textContent).toBe("2");
  expect(host.querySelector('[title="Real task"]')).toBeTruthy();
  expect(host.querySelector('[aria-label="開啟 Design Duel"]')).toBeTruthy();
  expect(post.mock.calls.map(([input]) => input.type)).toEqual(["surfaceView", "surfaceView"]);
});

it("shows system, pinned, active and idle bots and promotes unread background replies", async () => {
  const bots = pilotBots.parse([
    { id: "legacy", name: "Existing project" },
    { id: "maintainer", name: "Maintainer", role: "maintainer" },
    { id: projectId, name: "Selected project", role: "project" },
    { id: "main", name: "Main bot", role: "main" },
    { id: "busy", name: "Working project" },
    { id: "waiting", name: "Approvals project" },
  ]);
  let background: PilotMessage[] = [{ id: 1, role: "coordinator", text: "prior" }];
  const { host, render } = mount(async (input) => {
    if (input.type !== "snapshot") throw new Error("Unexpected action");
    const project = bots.find(({ id }) => id === input.id);
    return good({ project, nextBefore: null, halted: false, permissions: { reply: true, approve: true },
      workers: input.id === "busy" ? [{ id: "worker", task: "Background task", status: "running" }] : [],
      approvals: input.id === "waiting" ? [{ id: "approval", kind: "approve", version: 1, prompt: "Approve?" }] : [],
      messages: input.id === "legacy" ? background : [],
    });
  });
  const select = vi.fn();
  const snapshot = { workers: [{ id: "worker", task: "Running task", status: "running" as const }], approvals: [], messages: [] as PilotMessage[] };
  const draw = (revision: number, selected = projectId, machineId = "local", selectedSnapshot = snapshot) =>
    render(createElement(PilotRail, {
      key: machineId, bots, selected, snapshot: selectedSnapshot, route: { projectId: selected, surfaceId: "chat" },
      connection: { online: true, revision }, surfaces: false, select, openTarget: vi.fn(), footer: null,
    }), machineId);
  const rows = () => [...host.querySelectorAll<HTMLButtonElement>(".bot-row")];
  const names = () => rows().map((row) => row.querySelector(".bot-name")?.textContent);
  const faceSrc = (row: Element) => row.querySelector("img")?.getAttribute("src");
  const drawer = () => host.querySelector<HTMLButtonElement>(".rail-idle-row")!;
  const press = (button: Element | null) => act(async () => (button as HTMLButtonElement).click());
  await draw(0);
  expect(names()).toEqual(["Main bot", "Maintainer", "Selected project", "Working project", "Approvals project"]);
  expect(faceSrc(rows()[0])).toBe(avatarURL("circle", "closed"));
  expect(faceSrc(rows()[1])).toBe(avatarURL("diamond", "closed"));
  expect(rows()[2].getAttribute("aria-current")).toBe("page");
  expect(host.querySelector('[title="Running task"]')?.textContent).toContain("執行中");
  expect(host.querySelector('[title="1 筆待確認"]')?.textContent).toBe("1");
  // Two heights: a bot with work or approvals is the tall row, a quiet one the short line.
  expect(rows().map((row) => row.classList.contains("busy"))).toEqual([false, false, true, true, true]);
  await press(host.querySelector('[aria-label="進行中"] .bot-entry:nth-child(2) .rail-wk-pill'));
  expect(host.querySelector('[title="Background task"]')).toBeTruthy();
  expect(drawer().textContent).toContain("1 個");
  expect(drawer().getAttribute("aria-expanded")).toBe("false");

  const search = host.querySelector<HTMLInputElement>('input[aria-label="搜尋專案"]')!;
  await act(async () => edit(search, " eXIstING "));
  expect(names()).toEqual(["Main bot", "Maintainer", "Existing project"]);
  expect(drawer().getAttribute("aria-expanded")).toBe("true");
  const asleep = faceSrc(rows()[2]);
  await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(select).toHaveBeenLastCalledWith("legacy");
  expect(drawer().getAttribute("aria-expanded")).toBe("false");

  await press(drawer());
  await press(host.querySelector('[aria-label="釘選 Existing project"]'));
  expect(names()).toEqual(["Main bot", "Maintainer", "Existing project", "Selected project", "Working project", "Approvals project"]);
  expect(faceSrc(rows()[2])).not.toBe(asleep);
  expect(host.querySelector('[aria-label="取消釘選 Existing project"]')?.getAttribute("aria-pressed")).toBe("true");

  await draw(0, projectId, "lab");
  expect(host.querySelector('section[aria-label="已釘選"]')).toBeNull();
  await draw(0);
  expect(host.querySelector('section[aria-label="已釘選"]')?.textContent).toContain("Existing project");
  await press(host.querySelector('[aria-label="取消釘選 Existing project"]'));
  expect(host.querySelector('section[aria-label="已釘選"]')).toBeNull();
  expect(names()).not.toContain("Existing project");

  background = [...background, { id: 2, role: "user", text: "outbound" }, { id: 3, role: "coordinator", text: "unread" }];
  await draw(1);
  expect(names()).toContain("Existing project");
  expect(host.querySelector('[title="1 則未讀回覆"]')?.textContent).toBe("1");
  await draw(1, "legacy", "local", { ...snapshot, workers: [], messages: background });
  expect(host.querySelector(".bot-unread")).toBeNull();
  expect(host.querySelector('.bot-row[aria-current="page"] .bot-name')?.textContent).toBe("Existing project");
  await draw(2);
  expect(names()).toContain("Existing project");
  expect(host.querySelector(".bot-unread")).toBeNull();
  await act(async () => edit(host.querySelector<HTMLInputElement>('input[aria-label="搜尋專案"]')!, "no match"));
  expect(host.querySelector(".rail-empty")?.textContent).toContain("找不到符合");
});

function mountManualIdleRail() {
  const bots = pilotBots.parse([
    { id: "main", name: "Main bot", role: "main" },
    { id: projectId, name: "Project bot", role: "project" },
  ]);
  const { host, render } = mount(async () => { throw new Error("Unexpected action"); });
  const select = vi.fn();
  return {
    host, select,
    draw: (selected = projectId, machineId = "local", approvals: PilotApproval[] = []) => render(createElement(PilotRail, {
      key: machineId, bots, selected, route: { projectId: selected, surfaceId: "chat" },
      snapshot: { workers: [], messages: [], approvals },
      connection: { online: false, revision: 0 }, surfaces: false, select, openTarget: vi.fn(), footer: null,
    }), machineId),
    press: async (selector: string) => {
      const button = host.querySelector<HTMLButtonElement>(selector);
      if (!button) throw new Error("Missing sidebar button " + selector);
      await act(async () => button.click());
    },
  };
}

const manualIdleButton = 'button[aria-label="移到閒置"]';
const activeProject = '[aria-label="進行中"] button[title="Project bot"]';
const idleProject = '.rail-idle button[title="Project bot"]';

it("moves the selected project into open Idle with closed eyes and wakes it on click", async () => {
  const { host, select, draw, press } = mountManualIdleRail();
  await draw();
  expect(host.querySelectorAll(manualIdleButton)).toHaveLength(1);
  expect(host.querySelector(manualIdleButton)?.getAttribute("title")).toBe("移到閒置");
  await press(manualIdleButton);

  expect(host.querySelector(activeProject)).toBeNull();
  expect(host.querySelector(idleProject)?.getAttribute("aria-current")).toBe("page");
  expect(host.querySelector(idleProject + " img")?.getAttribute("src")).toBe(pilotAvatar(projectId, "project", "closed"));
  expect(host.querySelector(manualIdleButton)).toBeNull();
  expect(select).not.toHaveBeenCalled();

  await press(idleProject);
  expect(select).toHaveBeenCalledExactlyOnceWith(projectId);
  expect(host.querySelector(activeProject + " img")?.getAttribute("src")).toBe(pilotAvatar(projectId, "project", "open"));
  expect(host.querySelector(idleProject)).toBeNull();
  await draw(projectId, "lab");
  await draw();
  expect(host.querySelector(activeProject)).toBeTruthy();
});

it("persists a recently opened project's manual Idle state per machine and clears it when pinned", async () => {
  const { host, draw, press } = mountManualIdleRail();
  await draw();
  await draw("main");
  expect(host.querySelector(activeProject)).toBeTruthy();
  await press(manualIdleButton);
  expect(host.querySelector(idleProject)).toBeTruthy();

  await draw(projectId, "lab");
  expect(host.querySelector(activeProject)).toBeTruthy();
  await draw();
  expect(host.querySelector(activeProject)).toBeNull();
  expect(host.querySelector(".rail-idle-row")?.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector(idleProject)).toBeTruthy();
  await press('.rail-idle button[aria-label="釘選 Project bot"]');
  const pinned = '[aria-label="已釘選"] button[title="Project bot"]';
  expect(host.querySelector(pinned + " img")?.getAttribute("src")).toBe(pilotAvatar(projectId, "project", "open"));
  expect(host.querySelector(manualIdleButton)).toBeNull();
  await press('button[aria-label="取消釘選 Project bot"]');
  expect(host.querySelector(activeProject)).toBeTruthy();

  await draw(projectId, "lab");
  await draw();
  expect(host.querySelector(activeProject)).toBeTruthy();
});

it("keeps the previous project in Idle when switching to another bot", async () => {
  const { host, select, draw, press } = mountManualIdleRail();
  await draw();
  await press(manualIdleButton);
  expect(host.querySelector(idleProject)).toBeTruthy();

  await press('button[title="Main bot"]');
  expect(select).toHaveBeenCalledExactlyOnceWith("main");
  await draw("main");
  expect(host.querySelector(activeProject)).toBeNull();
  expect(host.querySelector(idleProject)).toBeTruthy();

  await draw(projectId, "lab");
  await draw("main");
  expect(host.querySelector(activeProject)).toBeNull();
  await press(".rail-idle-row");
  await press(idleProject);
  expect(select).toHaveBeenLastCalledWith(projectId);
  await draw();
  expect(host.querySelector(activeProject)).toBeTruthy();
  expect(host.querySelector(idleProject)).toBeNull();
});

it("keeps pending approvals visible in Active until they are resolved", async () => {
  const { host, draw, press } = mountManualIdleRail();
  await draw();
  await press(manualIdleButton);
  expect(host.querySelector(idleProject)).toBeTruthy();

  await draw(projectId, "local", [{ id: "approval", kind: "approve", version: 1, prompt: "Approve?" }]);
  expect(host.querySelector(activeProject + ' [title="1 筆待確認"]')?.textContent).toBe("1");
  expect(host.querySelector(idleProject)).toBeNull();
  expect(host.querySelector(manualIdleButton)).toBeNull();
  await press(activeProject);

  await draw();
  expect(host.querySelector(activeProject)).toBeNull();
  expect(host.querySelector(idleProject)).toBeTruthy();
});

it.each(['["project",42]', "{"])("ignores invalid saved Idle preferences (%s)", async (invalid) => {
  localStorage.setItem("pilot:idle:local", invalid);
  const { host, draw } = mountManualIdleRail();
  await draw();
  expect(host.querySelector(activeProject)).toBeTruthy();
});

it("renders safe Markdown links and copies exact fenced code with feedback", async () => {
  const { host, render } = mount(async () => { throw new Error("Unexpected action"); });
  const openExternal = vi.fn(async (_href: string) => {});
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal("pilot", { openExternal });
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  await render(createElement(MessageText, { row: { id: 1, role: "coordinator", text: [
    "[browser](https://example.com/path?a=1&b=2) [file](file:///tmp/a%20file.md)",
    "http://example.net [bad](javascript:alert(1)) [data](data:text/plain,text) [vb](vbscript:msgbox(1))",
    '<img src="https://example.com/photo" onerror="alert(1)">',
    "", "```ts", '  const value = "<";', "", "```",
  ].join("\n") } }));
  const links = [...host.querySelectorAll<HTMLAnchorElement>("a")];
  expect(links.map((link) => link.dataset.href)).toEqual([
    "https://example.com/path?a=1&b=2", "file:///tmp/a%20file.md", "http://example.net", "https://example.com/photo",
  ]);
  expect(host.textContent).toContain('onerror="alert(1)">');
  expect(host.querySelector("img")).toBeNull();
  await act(async () => links[0].click());
  await act(async () => links[1].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(openExternal.mock.calls).toEqual([["https://example.com/path?a=1&b=2"], ["file:///tmp/a%20file.md"]]);
  const copy = host.querySelector<HTMLButtonElement>('[aria-label="複製程式碼"]')!;
  expect(host.querySelector(".code-head span")?.textContent).toBe("ts");
  await act(async () => copy.click());
  expect(writeText).toHaveBeenCalledExactlyOnceWith('  const value = "<";\n\n');
  expect(copy.hasAttribute("data-copied")).toBe(true);
  expect(host.querySelector('[aria-live="polite"]')?.textContent).toBe("已複製");
});

it("shows a Markdown picture as a chip that opens outside, wraps tables, and copies or quotes a whole message", async () => {
  const { host, render } = mount(async () => { throw new Error("Unexpected action"); });
  const openExternal = vi.fn(async (_href: string) => {});
  const writeText = vi.fn(async (_text: string) => {});
  const quote = vi.fn();
  vi.stubGlobal("pilot", { openExternal });
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const text = ["![chart](https://example.com/chart.png) ![](https://example.com/a/plot.svg)", "", "| a | b |", "|---|---|", "| 1 | 2 |"].join("\n");
  await render(createElement("div", null, createElement(MessageText, { row: { id: 1, role: "coordinator", text } }),
    createElement(MessageActions, { text, quote })));
  const chips = [...host.querySelectorAll<HTMLAnchorElement>("a.md-image")];
  expect(chips.map((chip) => chip.textContent)).toEqual(["chart", "plot.svg"]);
  expect(host.querySelector("img")).toBeNull();
  await act(async () => chips[0].click());
  expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://example.com/chart.png");
  expect(host.querySelector(".table-scroll > table td")?.textContent).toBe("1");
  const toolbar = host.querySelector('[role="toolbar"][aria-label="訊息操作"]')!;
  const copy = toolbar.querySelector<HTMLButtonElement>('[aria-label="複製訊息"]')!;
  await act(async () => copy.click());
  expect(writeText).toHaveBeenCalledExactlyOnceWith(text);
  expect(copy.hasAttribute("data-copied")).toBe(true);
  expect(toolbar.querySelector('[aria-live="polite"]')?.textContent).toBe("已複製");
  await act(async () => toolbar.querySelector<HTMLButtonElement>('[aria-label="引用回覆"]')!.click());
  expect(quote).toHaveBeenCalledOnce();
});

it("shows a streaming turn as dots and a tool pill with its state in the top bar, and quotes a reply into the draft", async () => {
  const inventory = { defaultMachine: "local", machines: [{ id: "local", label: "本機" }] };
  const project = { id: projectId, name: "Live project" };
  const post = vi.fn(async (input: PilotInput) => {
    switch (input.type) {
      case "bots": return good([project]);
      case "plugins": return good([]);
      case "snapshot": return good({ project, nextBefore: null, halted: false, workers: [], approvals: [],
        permissions: { reply: true, approve: true },
        messages: [{ id: 1, role: "user", text: "Run it" }, { id: 2, role: "coordinator", text: "First line\nSecond line" }],
        coordinator: { halted: false, recent: [], live: { messageId: 3, text: "", tool: "Bash", cancelling: false } } });
      default: return { ok: false, status: 404 } as const;
    }
  });
  const { host, render } = mount(post);
  let emit: (event: PilotMachineEvent) => void = () => {};
  vi.stubGlobal("pilot", {
    post, async connect(machineId = "local") { emit({ type: "ready", machineId }); },
    subscribe(fn: typeof emit) { emit = fn; return () => {}; },
  });
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const draftKey = "pilot:draft:local:send:" + projectId;
  sessionStorage.removeItem(draftKey);
  const restore = cleanup!;
  cleanup = async () => { await restore(); sessionStorage.removeItem(draftKey); };
  await render(createElement(MachinePool, { inventory }));
  const live = host.querySelector('article.live[aria-label="進行中的回合"]')!;
  expect(live.querySelector('.dots[role="status"]')?.getAttribute("aria-label")).toBe("回覆中…");
  expect(live.querySelector(".tool-step")?.textContent).toBe("Bash");
  expect(live.querySelector('.note-actions [aria-label="取消回合"]')).toBeTruthy();
  expect(host.querySelector('.surface-bar .strip-status[data-status="working"]')?.textContent).toBe("回覆中");
  expect(host.querySelector(".surface-bar .strip-name")?.textContent).toBe("Live project");
  expect(host.querySelector(".chat-empty")).toBeNull();
  const reply = host.querySelector('[data-message="2"]')!;
  await act(async () => reply.querySelector<HTMLButtonElement>('[aria-label="引用回覆"]')!.click());
  const textarea = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="訊息"]')!;
  expect(textarea.value).toBe("> First line\n> Second line\n\n");
  expect(document.activeElement).toBe(textarea);
  expect(host.querySelector('[data-message="1"] [aria-label="引用回覆"]')).toBeNull();
});

it("shows the Main bot confirmation before invoking app restart and allows a retry after failure", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const attempted = deferred<void>();
  const retry = deferred<void>();
  const bridge = {
    pilotReloadUi: vi.fn(), pilotRestartCore: vi.fn(),
    pilotRestartApp: vi.fn().mockReturnValueOnce(attempted.promise).mockReturnValueOnce(retry.promise),
  };
  const host = document.createElement("div");
  const root = createRoot(host);
  const click = (label: string) => act(async () => {
    const button = [...host.querySelectorAll("button")].find((el) => (el.getAttribute("aria-label") ?? el.textContent) === label);
    if (!button) throw new Error("Missing update action " + label);
    button.click();
  });
  try {
    await act(async () => root.render(createElement(PilotUpdateMenu, { bridge, canRestartCore: false })));
    await click("Pilot 更新");
    await click("重啟 App…");
    expect(bridge.pilotRestartApp).not.toHaveBeenCalled();
    await click("取消");
    expect(bridge.pilotRestartApp).not.toHaveBeenCalled();
    await click("Pilot 更新");
    await click("重啟 App…");
    await click("確認重啟");
    await click("正在重啟…");
    expect(bridge.pilotRestartApp).toHaveBeenCalledOnce();
    await act(async () => { attempted.reject(new Error("shutdown failed")); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("無法重啟 App");
    await click("確認重啟");
    expect(bridge.pilotRestartApp).toHaveBeenCalledTimes(2);
    await act(async () => retry.resolve());
  } finally {
    await act(async () => root.unmount());
  }
});

it("opens the two-column Settings sheet, searches settings, and updates the top Surface tabs", async () => {
  let granted = false;
  let pluginVersion = "2.4.0";
  const revision = "1.0.0";
  const inventory = { defaultMachine: "local", canRestartCore: true, shellNotice: "boot-failed" as const,
    machines: [{ id: "local", label: "本機" }, { id: "lab", label: "實驗室" }] };
  const project = { id: projectId, name: "Pilot project", role: "project" };
  let workerDefaults: PilotWorkerDefaultsPatch = {
    defaultWorkerEngine: "claude", defaultWorkerModel: "sonnet", defaultWorkerEffort: "medium",
  };
  let rejectWorkerSave = false;
  let permissionMode: "ask" | "workspace-write" | "full" = "workspace-write";
  let rejectPermission = false;
  const post = vi.fn(async (input: PilotInput) => {
    switch (input.type) {
      case "bots": return good([project]);
      case "plugins": return good([{ pluginId: "inventory-plugin", revision, version: pluginVersion },
        { pluginId: "other-plugin", revision }]);
      case "reloadPlugins": { pluginVersion = "2.5.0"; return good({ rejected: [] }); }
      case "engineModels": return good([{ id: "pilot-model", name: "Pilot model", efforts: ["high"] }]);
      case "workerDefaults": {
        if (rejectWorkerSave) return { ok: false, status: 503 } as const;
        workerDefaults = { ...workerDefaults, ...input.patch };
        return good(null);
      }
      case "projectSettings": {
        if (rejectPermission) return { ok: false, status: 503 } as const;
        permissionMode = input.permissionMode ?? permissionMode;
        return good({ ...project, ...workerDefaults, permissionMode });
      }
      case "snapshot": return good({ project: { ...project, ...workerDefaults, permissionMode }, nextBefore: null, halted: false, workers: [], messages: [],
        approvals: [], permissions: { reply: true, approve: true } });
      case "surfaceCatalog": return good([{ surfaceId, revision, schemaVersion: 1, granted, title: "Research OS" }]);
      case "surfaceGrant": { granted = input.surfaceGranted; return good(null); }
      default: return { ok: false, status: 404 } as const;
    }
  });
  const { host, render } = mount(post);
  let emit: (event: PilotMachineEvent) => void = () => {};
  const bridge: PilotBridge = {
    machines: async () => inventory, post, pilotReloadUi: vi.fn(), pilotRestartCore: vi.fn(), pilotRestartApp: vi.fn(),
    async connect(machineId = "local") { emit({ type: "ready", machineId, surfaces: true }); },
    subscribe(fn) { emit = fn; return () => {}; },
  };
  vi.stubGlobal("pilot", bridge);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  // jsdom does not implement the dialog top layer.
  const proto = HTMLDialogElement.prototype;
  const showModal = Object.getOwnPropertyDescriptor(proto, "showModal");
  const close = Object.getOwnPropertyDescriptor(proto, "close");
  Object.defineProperty(proto, "showModal", { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(proto, "close", { configurable: true, value(this: HTMLDialogElement) { this.open = false; } });
  const stored = localStorage.getItem("pilot-theme");
  const originalTheme = document.documentElement.dataset.theme;
  const unmount = cleanup!;
  cleanup = async () => {
    await unmount();
    if (showModal) Object.defineProperty(proto, "showModal", showModal);
    else Reflect.deleteProperty(proto, "showModal");
    if (close) Object.defineProperty(proto, "close", close);
    else Reflect.deleteProperty(proto, "close");
    if (stored === null) localStorage.removeItem("pilot-theme");
    else localStorage.setItem("pilot-theme", stored);
    if (originalTheme) document.documentElement.dataset.theme = originalTheme;
    else delete document.documentElement.dataset.theme;
  };
  const storedDefaults = localStorage.getItem("pilot:defaults:local");
  const enginesKey = "pilot:engines:local:" + projectId;
  const draftStorageKey = "pilot:draft:local:send:" + projectId;
  const storedDraft = sessionStorage.getItem(draftStorageKey);
  const restore = cleanup;
  cleanup = async () => {
    await restore?.();
    if (storedDefaults === null) localStorage.removeItem("pilot:defaults:local");
    else localStorage.setItem("pilot:defaults:local", storedDefaults);
    if (storedDraft === null) sessionStorage.removeItem(draftStorageKey);
    else sessionStorage.setItem(draftStorageKey, storedDraft);
  };
  localStorage.removeItem("pilot:defaults:local");
  localStorage.removeItem(enginesKey);
  sessionStorage.removeItem(draftStorageKey);
  localStorage.removeItem("pilot-theme");
  const tab = () => host.querySelector('.surface-switch button[aria-label="Research OS"]');
  await render(createElement(MachinePool, { inventory }));
  expect(tab()).toBeNull();
  expect(host.querySelector(".notice.warn")?.textContent).toContain("已載入隨附畫面");
  await act(async () => edit(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="訊息"]')!, "還沒送出的文字"));
  const footer = host.querySelector(".rail-foot")!;
  const gear = footer.querySelector<HTMLButtonElement>('[title="設定"]')!;
  expect(footer.querySelector('[aria-label="外掛"]')).toBeNull();
  expect(footer.querySelector('[aria-label="新增專案"]')).not.toBeNull();
  expect(footer.querySelector('[aria-label="快速設定"]')).not.toBeNull();

  const composerEngine = (name: string) => host.querySelector<HTMLButtonElement>(`.cx-engine[aria-label="${name}"]`)!;
  const trigger = () => host.querySelector<HTMLButtonElement>('.cx-engine-trigger[aria-label="引擎與模型"]')!;
  expect(trigger().textContent).toContain("預設引擎");
  await act(async () => trigger().click());
  await act(async () => composerEngine("Claude").click());
  expect(composerEngine("Claude").getAttribute("aria-pressed")).toBe("true");
  expect(trigger().title).toContain("Claude");
  await act(async () => gear.click());
  const dialog = host.querySelector<HTMLDialogElement>("dialog[open]")!;
  const nav = dialog.querySelector("nav")!;
  const content = dialog.querySelector(".settings-main")!;
  const heading = () => content.querySelector("h2")?.textContent;
  const sections = () => [...nav.querySelectorAll("button")].map((button) => button.textContent);
  const click = async (name: string, within: Element = dialog) => act(async () => {
    const button = Array.from(within.querySelectorAll("button"))
      .find((node) => node.getAttribute("aria-label") === name || node.textContent === name);
    expect(button, name).toBeTruthy();
    button!.click();
  });
  const search = dialog.querySelector<HTMLInputElement>('input[aria-label="搜尋設定"]')!;
  const input = async (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, value);
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });

  expect([...nav.querySelectorAll('[role="group"]')].map((group) => group.getAttribute("aria-label")))
    .toEqual(["應用程式", "Bot", "連線", "進階"]);
  expect(sections()).toEqual(["一般", "外觀", "模型與 Worker", "權限", "機器", "外掛", "更新與開發者"]);
  expect(heading()).toBe("一般");
  expect(content.textContent).toContain("完成");
  expect(content.querySelector('[aria-label="專案狀態"]')?.textContent).toContain("執行中的 Worker");

  await input(" INVENTORY-plugin ");
  expect(sections()).toEqual(["外掛"]);
  expect(heading()).toBe("外掛");
  expect(content.textContent).toContain("2.4.0");
  expect(content.textContent).not.toContain("other-plugin");
  await input("unmatched term");
  expect(sections()).toEqual([]);
  expect(heading()).toBe("沒有符合的設定");
  await input("");
  expect(heading()).toBe("一般");

  await input("antigravity");
  expect(sections()).toEqual(["模型與 Worker"]);
  expect(content.querySelector(".mw-explain")).toBeNull();
  await input("");
  await click("模型與 Worker", nav);
  // v3 Models & workers: the two role cards, then one row per engine with its mark, model, level and switch, all on by default.
  expect([...content.querySelectorAll(".mw-explain-card strong")].map((node) => node.textContent)).toEqual(["主 Bot", "Worker"]);
  const enginesCard = content.querySelector('[aria-label="這個 Bot 的引擎"]')!;
  const engineSwitch = (name: string) => enginesCard.querySelector<HTMLInputElement>(`input[role="switch"][aria-label="在這個 Bot 啟用 ${name}"]`)!;
  expect([...enginesCard.querySelectorAll(".mw-engine-name")].map((node) => [node.textContent, !!node.querySelector("svg.engine-mark")]))
    .toEqual([["Claude", true], ["Codex", true], ["Antigravity", true]]);
  expect(["Claude", "Codex", "Antigravity"].map((name) => engineSwitch(name).checked)).toEqual([true, true, true]);
  const engine = enginesCard.querySelector<HTMLSelectElement>('select[aria-label="主要引擎"]')!;
  expect(engine.value).toBe("");
  await act(async () => selectOption(engine, "codex"));
  expect(enginesCard.querySelector('.mw-engine-name[data-on="true"] .settings-tag')?.closest(".mw-engine-name")?.textContent).toBe("Codex主要");
  const codexEffort = () => enginesCard.querySelector<HTMLSelectElement>('select[aria-label="Codex 推理強度"]')!;
  expect(codexEffort().disabled).toBe(true);
  await act(async () => selectOption(enginesCard.querySelector<HTMLSelectElement>('select[aria-label="Codex 模型"]')!, "pilot-model"));
  expect([...codexEffort().options].map((item) => item.textContent)).toEqual(["預設", "高"]);
  await act(async () => selectOption(codexEffort(), "high"));
  expect(JSON.parse(localStorage.getItem(enginesKey)!)).toEqual({ enabled: ["claude", "codex", "agy"], primary: "codex",
    choices: { codex: { model: { id: "pilot-model", name: "Pilot model", efforts: ["high"] }, effort: "high" } } });
  // A new primary engine resets the composer's own choice and closes its menu; the chip now shows that engine's model.
  expect(host.querySelector(".cx-engine-menu")).toBeNull();
  expect(trigger().title).toContain("Codex");
  expect(trigger().textContent).toContain("Pilot model · 高");
  // Turning engines off: the last one stays on, and the primary goes back to Core when its engine is turned off.
  await act(async () => engineSwitch("Antigravity").click());
  await act(async () => engineSwitch("Claude").click());
  expect(engineSwitch("Codex").disabled).toBe(true);
  expect(enginesCard.querySelector<HTMLSelectElement>('select[aria-label="Antigravity 模型"]')!.disabled).toBe(true);
  expect([...engine.options].map((item) => item.value)).toEqual(["", "codex"]);
  await act(async () => engineSwitch("Claude").click());
  expect(engineSwitch("Codex").disabled).toBe(false);
  expect(JSON.parse(localStorage.getItem(enginesKey)!)).toMatchObject({ enabled: ["claude", "codex"], primary: "codex" });

  const workerSection = content.querySelector('[aria-label="Worker 預設值"]')!;
  const worker = (label: string) => workerSection.querySelector<HTMLSelectElement>(`select[aria-label="Worker ${label}"]`)!;
  expect([worker("引擎").value, worker("模型").value, worker("推理強度").value]).toEqual(["claude", "sonnet", "medium"]);
  rejectWorkerSave = true;
  expect([...worker("推理強度").options].map((option) => option.textContent)).toContain("中");
  await act(async () => selectOption(worker("引擎"), "codex"));
  expect(worker("引擎").value).toBe("claude");
  expect(workerSection.querySelector('[role="alert"]')).toBeTruthy();
  rejectWorkerSave = false;
  await click("重試 Worker 預設值", workerSection);
  expect([worker("引擎").value, worker("模型").value, worker("推理強度").value]).toEqual(["codex", "", ""]);
  await act(async () => selectOption(worker("模型"), "pilot-model"));
  await act(async () => selectOption(worker("推理強度"), "high"));
  expect([worker("引擎").value, worker("模型").value, worker("推理強度").value]).toEqual(["codex", "pilot-model", "high"]);
  const enginePatch = { defaultWorkerEngine: "codex", defaultWorkerModel: null, defaultWorkerEffort: null };
  expect(post.mock.calls.filter(([request]) => request.type === "workerDefaults")).toEqual(
    [enginePatch, enginePatch, { defaultWorkerModel: "pilot-model" }, { defaultWorkerEffort: "high" }]
      .map((patch) => [{ type: "workerDefaults", id: projectId, patch }, "local"]),
  );
  await click("機器", nav);
  expect(content.textContent).toMatch(/本機已連線/);
  expect(content.textContent).toMatch(/實驗室未連線/);
  await click("外觀", nav);
  await act(async () => selectOption(content.querySelector<HTMLSelectElement>('select[aria-label="色彩主題"]')!, "light"));
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(localStorage.getItem("pilot-theme")).toBe("light");

  await click("外掛", nav);
  expect(content.textContent).toContain("inventory-plugin");
  expect(content.textContent).toContain("other-plugin");
  const reload = content.querySelector<HTMLButtonElement>('[aria-label="重新載入外掛"]')!;
  await act(async () => { reload.click(); reload.click(); });
  expect(post.mock.calls.filter(([request]) => request.type === "reloadPlugins")).toEqual([[{ type: "reloadPlugins" }, "local"]]);
  expect(content.textContent).toContain("2.5.0");
  // The grants live on one page only (權限), not repeated under 外掛.
  expect(content.querySelector('button[role="switch"]')).toBeNull();
  await click("權限", nav);
  // The project's permission mode: the core's saved value, one PATCH per change, a retry of the same request after a failure.
  const mode = () => content.querySelector<HTMLSelectElement>('select[aria-label="專案權限模式"]')!;
  const modeCard = () => content.querySelector('[aria-label="專案權限模式"]')!;
  expect(mode().value).toBe("workspace-write");
  expect([...mode().options].map((item) => item.textContent)).toEqual(["每次詢問", "可寫入工作區", "完全存取"]);
  rejectPermission = true;
  await act(async () => selectOption(mode(), "full"));
  expect(mode().value).toBe("workspace-write");
  expect(mode().disabled).toBe(true);
  expect(modeCard().querySelector('[role="alert"]')).toBeTruthy();
  rejectPermission = false;
  await click("重試權限模式", content);
  expect(mode().value).toBe("full");
  expect(mode().disabled).toBe(false);
  expect(modeCard().querySelector(".permission-full")?.textContent).toContain("完全存取");
  await act(async () => selectOption(mode(), "ask"));
  expect(mode().value).toBe("ask");
  const modePatch = (value: string) => [{ type: "projectSettings", id: projectId, permissionMode: value }, "local"];
  expect(post.mock.calls.filter(([request]) => request.type === "projectSettings"))
    .toEqual([modePatch("full"), modePatch("full"), modePatch("ask")]);
  const toggle = content.querySelector<HTMLButtonElement>('button[role="switch"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await act(async () => { toggle.click(); toggle.click(); });
  expect(post.mock.calls.filter(([request]) => request.type === "surfaceGrant")).toEqual([[
    { type: "surfaceGrant", id: projectId, pluginId: surfaceId, revision, surfaceGranted: true }, "local",
  ]]);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(tab()).toBeTruthy();
  await act(async () => toggle.click());
  expect(tab()).toBeNull();
  expect(toggle.getAttribute("aria-checked")).toBe("false");

  await click("更新與開發者", nav);
  await click("重啟本機 Core", content);
  expect(bridge.pilotRestartCore).toHaveBeenCalledOnce();
  await click("重新載入畫面", content);
  expect(bridge.pilotReloadUi).toHaveBeenCalledOnce();
  await click("重啟 App", content);
  expect(bridge.pilotRestartApp).not.toHaveBeenCalled();
  await click("確認重啟", content);
  expect(bridge.pilotRestartApp).toHaveBeenCalledOnce();
  await click("完成", content);
  expect(host.querySelector("dialog")).toBeNull();

  await act(async () => gear.click());
  const reopenedSearch = host.querySelector<HTMLInputElement>('dialog input[type="search"]')!;
  await act(async () => reopenedSearch.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(host.querySelector("dialog")).toBeNull();
  await act(async () => footer.querySelector<HTMLButtonElement>('[aria-label="快速設定"]')!.click());
  await act(async () => selectOption(footer.querySelector<HTMLSelectElement>('.quick-settings select[aria-label="主題"]')!, "dark"));
  expect(localStorage.getItem("pilot-theme")).toBe("dark");
  await act(async () => footer.querySelector<HTMLButtonElement>(".quick-settings .all-settings")!.click());
  expect(host.querySelector("dialog[open]")).toBeTruthy();
  await act(async () => host.querySelector<HTMLButtonElement>(".settings-done")!.click());
  await render(createElement(MachinePool, { inventory, key: "reloaded" }));
  expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="訊息"]')?.value).toBe("還沒送出的文字");
  expect(trigger().title).toContain("Codex");
  expect(trigger().textContent).toContain("Pilot model");
  // The composer offers only this bot's enabled engines; its gear opens Settings on 模型與 Worker.
  await act(async () => trigger().click());
  expect([...host.querySelectorAll(".cx-engine")].map((node) => node.getAttribute("aria-label"))).toEqual(["Claude", "Codex"]);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="管理這個 Bot 的引擎"]')!.click());
  expect(host.querySelector(".cx-engine-menu")).toBeNull();
  expect(host.querySelector("dialog[open] h2")?.textContent).toBe("模型與 Worker");
  expect(host.querySelector<HTMLInputElement>('dialog [aria-label="在這個 Bot 啟用 Antigravity"]')?.checked).toBe(false);
});

function edit(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function selectOption(select: HTMLSelectElement, value: string) {
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

it("retains usage and engine selection while dismissing the picker, and sends the chosen model and effort", async () => {
  const inventory = { defaultMachine: "local", machines: [{ id: "local", label: "本機" }] };
  let catalogRequests = 0;
  const project = { id: projectId, name: "Pilot project" };
  const post = vi.fn(async (input: PilotInput) => {
    switch (input.type) {
      case "bots": return good([project]);
      case "plugins": return good([]);
      case "snapshot": return good({ project, nextBefore: null, halted: false, workers: [], messages: [],
        approvals: [], permissions: { reply: true, approve: true }, engineUsage: { claude: 0.53 } });
      case "engineModels": {
        if (++catalogRequests === 1) return { ok: false, status: 503 } as const;
        return good(input.engine === "codex" ?
          [{ id: "gpt-example", name: "GPT Example", efforts: ["high"] }] :
          [{ id: "sonnet", name: "Sonnet Example", efforts: ["medium", "high"] }]);
      }
      case "send": case "dispatch": return good(null);
      default: return { ok: false, status: 404 } as const;
    }
  });
  const { host, render } = mount(post);
  let emit: (event: PilotMachineEvent) => void = () => {};
  vi.stubGlobal("pilot", {
    post, async connect(machineId = "local") { emit({ type: "ready", machineId }); },
    subscribe(fn: typeof emit) { emit = fn; return () => {}; },
  });
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  await render(createElement(MachinePool, { inventory }));
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const model = () => host.querySelector('[role="radiogroup"][aria-label="模型"]');
  const option = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button[role="radio"]')]
    .find((candidate) => candidate.textContent === name)!;
  const submit = async (value: string, label: string) => {
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(label).click());
  };
  // No pins and no pin kinds: no empty dock row, only the pin tool in the toolbar; an empty chat says how to start.
  expect(host.querySelector(".cx-dock")).toBeNull();
  expect(button("釘選卡片")).toBeTruthy();
  expect(host.querySelector(".chat-empty")?.textContent).toContain("Pilot project");
  expect(host.querySelector(".cx-send")?.hasAttribute("disabled")).toBe(true);
  expect(host.querySelector(".cx-engine")).toBeNull();
  await act(async () => button("引擎與模型").click());
  expect([...host.querySelectorAll(".cx-engine")].map((node) => node.getAttribute("aria-label")))
    .toEqual(["Claude", "Codex", "Antigravity"]);
  expect(button("Claude").title).toContain("53%");
  expect(button("Claude").querySelector(".arc")).toBeTruthy();
  expect(button("Codex").querySelector('[data-known="false"]')).toBeTruthy();
  await act(async () => button("Claude").click());
  expect(button("Claude").getAttribute("aria-pressed")).toBe("true");
  expect(host.textContent).toContain("無法取得可選模型");
  await act(async () => button("重試載入模型").click());
  await act(async () => option("Sonnet Example").click());
  expect(option("Sonnet Example").getAttribute("aria-checked")).toBe("true");
  expect(option("Sonnet Example").querySelector("svg")).toBeTruthy();
  const effort = () => host.querySelector<HTMLSelectElement>('select[aria-label="推理強度"]')!;
  expect([...effort().options].map((item) => item.textContent)).toEqual(["預設", "中", "高"]);
  await act(async () => selectOption(effort(), "medium"));
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(model()).toBeNull();
  expect(host.querySelector(".cx-engine-trigger")?.textContent).toContain("Sonnet Example · 中");
  const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => edit(textarea, "Send this"));
  const enter = (options?: KeyboardEventInit) => new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options });
  const shift = enter({ shiftKey: true });
  const ime = enter({ isComposing: true });
  await act(async () => {
    textarea.dispatchEvent(shift);
    textarea.dispatchEvent(ime);
  });
  expect(shift.defaultPrevented).toBe(false);
  expect(ime.defaultPrevented).toBe(false);
  expect(post.mock.calls.some(([input]) => input.type === "send")).toBe(false);
  const send = enter();
  await act(async () => textarea.dispatchEvent(send));
  expect(send.defaultPrevented).toBe(true);
  expect(post).toHaveBeenCalledWith(expect.objectContaining({
    type: "send", engine: "claude", model: "sonnet", effort: "medium", text: "Send this",
  }), "local");
  expect(JSON.parse(localStorage.getItem("pilot:engines:local:" + projectId)!).choices).toEqual({
    claude: { model: { id: "sonnet", name: "Sonnet Example", efforts: ["medium", "high"] }, effort: "medium" } });
  // Quick dispatch: one press on an engine's side icon hands the next task to a worker on that engine.
  await act(async () => button("引擎與模型").click());
  expect(button("改用 Claude 派工")).toBeTruthy();
  await act(async () => button("改用 Codex 派工").click());
  expect(host.querySelector("form.cx")?.classList.contains("dispatch")).toBe(true);
  expect(host.querySelector(".cx-engine-menu")).toBeNull();
  expect(host.querySelector(".cx-engine-trigger")?.getAttribute("title")).toContain("Codex");
  expect(host.querySelector(".cx-hint")?.textContent).toBe("⌥1–⌥3 切換引擎");
  await act(async () => button("引擎與模型").click());
  expect(host.querySelector('[aria-label="改用 Claude 派工"]')).toBeNull();
  expect(button("Claude").getAttribute("aria-pressed")).toBe("false");
  expect(button("Codex").getAttribute("aria-pressed")).toBe("true");
  await act(async () => option("GPT Example").click());
  await act(async () => selectOption(effort(), "high"));
  await act(async () => host.querySelector("textarea")!.dispatchEvent(new Event("pointerdown", { bubbles: true })));
  expect(model()).toBeNull();
  await submit("Delegate this", "派工");
  expect(post).toHaveBeenCalledWith(expect.objectContaining({
    type: "dispatch", engine: "codex", model: "gpt-example", effort: "high", task: "Delegate this",
  }), "local");
  // Each engine keeps its own model and level: ⌥1 back to Claude brings Sonnet · 中 again, ⌥2 Codex's GPT · 高.
  const alt = (code: string) => act(async () => host.querySelector("textarea")!.dispatchEvent(
    new KeyboardEvent("keydown", { code, altKey: true, bubbles: true, cancelable: true })));
  await alt("Digit1");
  expect(host.querySelector(".cx-engine-trigger")?.textContent).toContain("Sonnet Example · 中");
  await alt("Digit2");
  expect(host.querySelector(".cx-engine-trigger")?.textContent).toContain("GPT Example · 高");
  await render(createElement(MachinePool, { inventory, key: "reloaded" }));
  await act(async () => button("引擎與模型").click());
  await act(async () => button("Codex").click());
  expect(host.querySelector(".cx-engine-trigger")?.textContent).toContain("GPT Example · 高");
});

it("keeps each bot's engines per machine, validates every stored field and seeds from the old machine default", () => {
  const model: PilotEngineModel = { id: "gpt-example", name: "GPT Example", efforts: ["high", "max"] };
  expect(readBotEngines("local", "project")).toBe(defaultBotEngines);
  expect(defaultBotEngines.enabled).toEqual(["claude", "codex", "agy"]);
  // A bot without its own settings starts from the first builds' machine-wide composer default.
  localStorage.setItem("pilot:defaults:local", JSON.stringify({ engine: "codex", model: { ...model, efforts: ["high"] }, effort: "high" }));
  expect(readBotEngines("local", "project")).toEqual({ enabled: ["claude", "codex", "agy"], primary: "codex",
    choices: { codex: { model: { ...model, efforts: ["high"] }, effort: "high" } } });
  localStorage.removeItem("pilot:defaults:local");
  // One bad field never takes the others with it: Codex has no "max", duplicates and an empty list fall back to all three.
  localStorage.setItem("pilot:engines:local:project", JSON.stringify({ enabled: ["agy", "claude"], primary: "codex",
    choices: { claude: { model: { ...model, id: "sonnet" }, effort: "max" }, codex: { model, effort: "max" }, constructor: { model } } }));
  const parsed = readBotEngines("local", "project");
  expect(parsed).toEqual({ enabled: ["claude", "agy"],
    choices: { claude: { model: { ...model, id: "sonnet" }, effort: "max" } } });
  expect(readBotEngines("local", "project")).toBe(parsed);
  for (const enabled of [[], ["claude", "claude"], ["mock"]]) {
    localStorage.setItem("pilot:engines:local:project", JSON.stringify({ enabled, choices: {} }));
    expect(readBotEngines("local", "project").enabled).toEqual(["claude", "codex", "agy"]);
  }
  localStorage.setItem("pilot:engines:local:project", "{not json");
  expect(readBotEngines("local", "project")).toBe(defaultBotEngines);
  // Keyed by machine and bot.
  expect(saveBotEngines("local", "project", { enabled: ["codex"], primary: "codex", choices: { codex: { model, effort: "high" } } })).toBe(true);
  expect(readBotEngines("local", "other")).toBe(defaultBotEngines);
  expect(readBotEngines("lab", "project").enabled).toEqual(["claude", "codex", "agy"]);
  expect(readBotEngines("local", "project")).toEqual({ enabled: ["codex"], primary: "codex", choices: { codex: { model, effort: "high" } } });
  // A refused write answers false, and the page keeps the choice until the stored value changes.
  const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
  try {
    expect(saveBotEngines("local", "project", { enabled: ["claude", "agy"], choices: {} })).toBe(false);
    expect(readBotEngines("local", "project")).toEqual({ enabled: ["claude", "agy"], choices: {} });
  } finally {
    setItem.mockRestore();
  }
  localStorage.removeItem("pilot:engines:local:project");
  expect(readBotEngines("local", "project")).toBe(defaultBotEngines);
});

it("restores drafts across a UI reload per machine, project and composer surface, with the original retry request", async () => {
  const store = new Map<string, string>();
  const storage = () => ({
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  });
  const post = vi.fn<PilotBridge["post"]>()
    .mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValueOnce(good(null));
  const model = { post, refresh: vi.fn() };
  const before = new PilotWrites(model, "local", storage);
  const alternate = new PilotWrites(model, "lab", storage);
  before.setDraft("send:project", "draft", "");
  before.setDraft("dispatch:project", "task draft", "");
  before.setDraft("send:another", "other project draft", "");
  alternate.setDraft("send:project", "remote draft", "");
  const send = { type: "send", id: "project", text: "draft", requestId: "original" } as const;
  await before.run("send:project", () => send);
  const after = new PilotWrites(model, "local", storage);
  expect(after.draft("send:project")).toBe("draft");
  expect(after.draft("dispatch:project")).toBe("task draft");
  expect(after.draft("send:another")).toBe("other project draft");
  expect(alternate.draft("send:project")).toBe("remote draft");
  expect(after.pending("send:project")).toEqual(send);
  await after.run("send:project", () => { throw new Error("Reuse the original request"); });
  expect(post.mock.calls).toEqual([[send], [send]]);
  const again = new PilotWrites(model, "local", storage);
  expect(again.draft("send:project")).toBeUndefined();
  expect(again.pending("send:project")).toBeUndefined();
  expect(again.draft("dispatch:project")).toBe("task draft");
});
