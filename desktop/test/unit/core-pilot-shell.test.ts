import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { PilotInput, PilotResult } from "../../src/contract/pilot";
import { pilotMenuTemplate } from "../../src/main-v3/pilot/menu";
import { pilotNotifications } from "../../src/main-v3/pilot/notifications";
import { pilotWindowState } from "../../src/main-v3/pilot/window-state";
import { deferred } from "../kernel-driver";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function profile() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "pilot-shell-")));
  dirs.push(dir);
  return dir;
}

it("uses native app, edit and window roles and delegates Cmd+R to Pilot's reload action", () => {
  const reloadUi = vi.fn();
  const [app, edit, view, window] = pilotMenuTemplate(reloadUi);
  expect([app.role, edit.role, view.label, window.role]).toEqual(["appMenu", "editMenu", "View", "windowMenu"]);
  const items = Array.isArray(view.submenu) ? view.submenu : [];
  const reload = items.find(({ label }) => label === "Reload UI");
  expect(reload?.accelerator).toBe("Command+R");
  expect(reload?.click).toBe(reloadUi);
});

const primary = { x: 0, y: 25, width: 1440, height: 875 };
const secondary = { x: -1280, y: -220, width: 1280, height: 800 };

it("restores normal bounds on the same display and moves them onto the primary when disconnected", () => {
  const dir = profile();
  const bounds = { x: -1240, y: -145, width: 900, height: 650 };
  pilotWindowState(dir).save(bounds);
  const restarted = pilotWindowState(dir);
  expect(restarted.restore(primary, [primary, secondary])).toMatchObject(bounds);
  expect(restarted.restore(primary, [primary])).toMatchObject({ x: 270, y: 137, width: 900, height: 650 });
});

it("fits partly visible and oversized bounds inside the display work area", () => {
  const state = pilotWindowState(profile());
  state.save({ x: 1300, y: -300, width: 2400, height: 1500 });
  expect(state.restore(primary, [primary])).toMatchObject(primary);
  const small = { x: 50, y: 30, width: 480, height: 360 };
  expect(state.restore(small, [small])).toEqual({ ...small, minWidth: 480, minHeight: 360 });
});

it("uses defaults for malformed bounds and refuses a symlinked state file", () => {
  const dir = profile();
  const statePath = join(dir, "window-state.json");
  writeFileSync(statePath, JSON.stringify({ x: 10, y: 25, width: -50, height: 450 }));
  const initial = { x: 230, y: 82, width: 980, height: 760 };
  expect(pilotWindowState(dir).restore(primary, [primary])).toMatchObject(initial);

  rmSync(statePath);
  const outside = join(profile(), "other.json");
  const other = JSON.stringify({ x: 30, y: 30, width: 1000, height: 700 });
  writeFileSync(outside, other);
  symlinkSync(outside, statePath);
  const state = pilotWindowState(dir);
  expect(state.restore(primary, [primary])).toMatchObject(initial);
  state.save({ ...initial, x: 400 });
  expect(readFileSync(outside, "utf8")).toBe(other);
});

const ok = (value: unknown): PilotResult => ({ ok: true, value });
const bot = { id: "project", name: "Project" };
const snapshotFor = (id: string, ...keys: string[]) => ok({
  project: { ...bot, id }, messages: [], nextBefore: null, workers: [], halted: false, permissions: { reply: true, approve: true },
  approvals: keys.map((id) => ({ id, version: 1, kind: "approve", prompt: "Private request" })),
});
const snapshot = (...keys: string[]) => snapshotFor(bot.id, ...keys);
const target = { projectId: bot.id, surfaceId: "research-os", entityId: "work" };
const decision = {
  ...target, id: "decision", gate: "review", version: 1, requestedAt: 1, dueAt: null, status: "pending",
  evidence: [], options: [{ id: "yes", label: "Yes", result: "approved" }, { id: "no", label: "No", result: "rejected" }],
};
const delivery = (seq: number, deliveryId: string, priority = 0) => ({
  ...target, seq, deliveryId, priority, count: 1, kind: "incident", recordedAt: seq, payload: {},
});
const ready = { type: "ready", machineId: "local", surfaces: true } as const;
const changed = { type: "changed" as const, machineId: "local", projectIds: [bot.id] };

function noticeHarness() {
  const setBadge = vi.fn();
  const show = vi.fn<(notice: string, activate: () => void) => void>();
  const activate = vi.fn();
  const isFocused = vi.fn(() => false);
  const list = vi.fn(async () => ok([bot]));
  const activity = vi.fn<(id: string) => Promise<PilotResult>>(async (id) => snapshotFor(id));
  const center = vi.fn(async () => ok({ projectId: bot.id, cursor: 0, nextBefore: null, entries: [], pending: [] }));
  const post = vi.fn((input: PilotInput) => {
    if (input.type === "bots") return list();
    if (input.type === "snapshot") return activity(input.id);
    if (input.type === "eventCenter") return center();
    throw new Error("Unexpected Pilot request");
  });
  const tracker = pilotNotifications({ setBadge, show, isFocused, activate, post });
  return { ...tracker, setBadge, show, isFocused, activate, activity, list, center, post };
}

it("seeds the pending badge, announces new local background work once, and clears resolved items", async () => {
  const desk = noticeHarness();
  const center = (cursor: number, pending: unknown[], entries: unknown[]) =>
    ok({ projectId: bot.id, cursor, nextBefore: null, entries, pending });
  desk.activity.mockResolvedValue(snapshot("existing"));
  desk.center.mockResolvedValue(center(1, [], [delivery(1, "initial")]));
  await desk.event(ready);
  expect(desk.setBadge).toHaveBeenLastCalledWith("1");
  expect(desk.show).not.toHaveBeenCalled();

  const pending = [decision, { ...decision, id: "another-decision" }];
  desk.activity.mockResolvedValue(snapshot("existing", "new", "another"));
  desk.center.mockResolvedValue(center(4, pending, [
    delivery(4, "urgent"), delivery(3, "another-incident"), delivery(2, "p2", 2),
  ]));
  await desk.event({ ...changed, machineId: "remote" });
  expect(desk.activity).toHaveBeenCalledOnce();
  await desk.event(changed);
  expect(desk.setBadge).toHaveBeenLastCalledWith("5");
  expect(desk.show.mock.calls.map(([type]) => type)).toEqual(["approval", "decision", "incident"]);
  desk.show.mock.calls[0][1]();
  expect(desk.activate).toHaveBeenCalledOnce();

  desk.center.mockResolvedValue(center(5, pending, [delivery(5, "urgent")]));
  await desk.event(ready);
  expect(desk.show).toHaveBeenCalledTimes(3);
  desk.isFocused.mockReturnValue(true);
  desk.activity.mockResolvedValue(snapshot("foreground"));
  desk.center.mockResolvedValue(center(5, [], []));
  await desk.event(changed);
  expect(desk.setBadge).toHaveBeenLastCalledWith("1");
  expect(desk.show).toHaveBeenCalledTimes(3);
  desk.activity.mockResolvedValue(snapshot());
  await desk.event(changed);
  expect(desk.setBadge).toHaveBeenLastCalledWith("");
});

it("coalesces approval banners across projects and alerts again on a later refresh", async () => {
  const desk = noticeHarness();
  const second = { id: "second", name: "Second" };
  desk.list.mockResolvedValue(ok([bot, second]));
  await desk.event({ type: "ready", machineId: "local" });

  desk.activity.mockImplementation(async (id) => snapshotFor(id, id));
  await desk.event({ ...changed, projectIds: [bot.id, second.id] });
  expect(desk.show).toHaveBeenCalledExactlyOnceWith("approval", expect.any(Function));
  expect(desk.setBadge).toHaveBeenLastCalledWith("2");

  desk.activity.mockResolvedValue(snapshot(bot.id, "later"));
  await desk.event(changed);
  expect(desk.show).toHaveBeenCalledTimes(2);
  expect(desk.setBadge).toHaveBeenLastCalledWith("3");
});

it("re-reads changes queued during a refresh and discards a read from before an offline event", async () => {
  const desk = noticeHarness();
  await desk.event({ type: "ready", machineId: "local" });
  expect(desk.center).not.toHaveBeenCalled();
  const started = deferred();
  const old = deferred<PilotResult>();
  desk.activity.mockImplementationOnce(() => {
    started.resolve();
    return old.promise;
  }).mockResolvedValue(snapshot("current"));
  const running = desk.event(changed);
  await started.promise;
  desk.event({ type: "offline", machineId: "local" });
  expect(desk.event({ type: "ready", machineId: "local" })).toBe(running);
  old.resolve(snapshot("stale", "stale-too"));
  await running;
  expect(desk.setBadge.mock.calls).toEqual([["1"]]);
  expect(desk.show).toHaveBeenCalledExactlyOnceWith("approval", expect.any(Function));

  desk.activity.mockResolvedValue({ ok: false, status: 503 });
  await desk.event(changed);
  expect(desk.setBadge).toHaveBeenLastCalledWith("1");
  desk.list.mockResolvedValue(ok([]));
  await desk.event({ type: "refresh", machineId: "local" });
  expect(desk.setBadge).toHaveBeenLastCalledWith("");
  desk.close();
  desk.show.mock.calls[0][1]();
  expect(desk.activate).not.toHaveBeenCalled();
});
