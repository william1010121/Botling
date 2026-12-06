// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { pilotBots, type PilotBridge, type PilotApproval, type PilotEvent,
  type PilotInput, type PilotMachineEvent, type PilotResult } from "../../src/contract/pilot";
import { pilotFrameOrigin, pilotHtmlOrigin, pilotOrigin } from "../../src/contract/pilot-wire";
import type { SurfaceRoute } from "../../src/contract/pilot-surfaces";
import { PilotActions } from "../../src/renderer/pilot/actions";
import { EventCenterView } from "../../src/renderer/pilot/event-center";
import { MachinePool } from "../../src/renderer/pilot/index";
import { PilotUpdateControls } from "../../src/renderer/pilot/updates";
import { PilotRail } from "../../src/renderer/pilot/rail";
import { PilotModel, PilotWrites } from "../../src/renderer/pilot/model";
import { eventBadge, readRoute, routeHash } from "../../src/renderer/pilot/surface-data";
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
  return { post, host, render: async (child: ReturnType<typeof createElement>) => {
    await act(async () => root.render(createElement(PilotActions.Provider, { value: { post, writes, machineId: "local" } }, child)));
  } };
}

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.unstubAllGlobals();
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
        messages: [{ id: 1, role: "coordinator", text: "Plot", htmlRenders: [visual] }],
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
  expect(button("Claude").textContent).toBe("50%");
  expect(button("Codex").querySelector("[data-known]")?.getAttribute("data-known")).toBe("false");
  expect(button("AI Event Center").textContent).toContain("1");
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
  expect(button("AI Event Center").textContent).toContain("2");

  await click("AI Event Center");
  expect(host.querySelector(".cx-pins")?.textContent).toBe("alphabeta");
  expect(host.textContent).toContain("Allow the lab job?");
  const allow = [...host.querySelectorAll("button")].find((item) => item.textContent === "允許")!;
  await act(async () => allow.click());
  expect(post).toHaveBeenCalledWith({ type: "decide", id: "approval", decision: { kind: "approve", decision: "allow", version: 1 } }, lab);
  expect(button("AI Event Center").querySelector(".event-badge")?.textContent).toBe("1");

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


it("pins the system bots above project rows with distinct icons and keeps older roleless rows selectable", async () => {
  const { host, render } = mount(async () => { throw new Error("Unexpected action"); });
  const select = vi.fn();
  const bots = pilotBots.parse([
    { id: "legacy", name: "Existing project" },
    { id: "maintainer", name: "Maintainer", role: "maintainer" },
    { id: "project", name: "Another project", role: "project" },
    { id: "main", name: "Main bot", role: "main" },
  ]);
  await render(createElement(PilotRail, {
    bots, selected: "main", workers: [], route: { projectId: "main", surfaceId: "chat" },
    connection: { online: false, revision: 0 }, surfaces: false, select, openTarget: vi.fn(), footer: null,
  }));
  const rows = [...host.querySelectorAll<HTMLButtonElement>(".bot-row")];
  expect(rows.map((row) => row.textContent)).toEqual(["Main bot", "Maintainer", "Existing project", "Another project"]);
  const icons = rows.slice(0, 2).map((row) => row.querySelector(".bot-avatar svg path")?.getAttribute("d"));
  expect(icons.every(Boolean)).toBe(true);
  expect(icons[0]).not.toBe(icons[1]);
  expect(rows[0].getAttribute("aria-current")).toBe("page");
  expect(rows[2].querySelector("img")).toBeTruthy();
  await act(async () => { rows[1].click(); rows[2].click(); });
  expect(select.mock.calls).toEqual([["maintainer"], ["legacy"]]);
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
    await act(async () => root.render(createElement(PilotUpdateControls, { bridge, canRestartCore: false, children: null })));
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
