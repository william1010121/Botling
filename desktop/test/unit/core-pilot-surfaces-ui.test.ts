// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { PilotBridge, PilotEvent, PilotInput, PilotResult } from "../../src/contract/pilot";
import type { SurfaceRoute } from "../../src/contract/pilot-surfaces";
import { PilotActions } from "../../src/renderer/pilot/actions";
import { EventCenterView } from "../../src/renderer/pilot/event-center";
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
