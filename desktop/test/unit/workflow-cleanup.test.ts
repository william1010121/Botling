import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Command } from "../../src/contract";
import type { WorkflowRun } from "../../src/contract/workflow";
import { registerWorkflowWorkers } from "../../src/core/bot/workflow";
import { saveProjectRow } from "../../src/core/projects";
import { Core } from "../../src/core/server";
import { toSwiftDate } from "../../src/core/store/records";
import { Layout, loadProjects } from "../../src/core/store/workspace";
import type { WorkerCore } from "../../src/core/worker-core";

const NOW = Date.UTC(2026, 11, 2);
const SCAN = 6 * 60 * 60 * 1000;
const RETENTION = 28 * SCAN;
const OLD = NOW - RETENTION - 1;
const temp: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const folder of temp.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "workflow-cleanup-"));
  temp.push(root);
  const dataDir = join(root, "data");
  const folder = join(root, "project");
  const parentId = randomUUID();
  mkdirSync(folder);
  saveProjectRow(dataDir, { id: parentId, name: "Project", folder, avatar: "circle" });
  function add(workflow?: WorkflowRun) {
    const id = randomUUID();
    saveProjectRow(dataDir, { id, name: "Sub bot", folder, avatar: "circle", parent: parentId, job: "Test", workflow });
    for (const path of paths(id)) write(path);
    return id;
  }
  function paths(id: string) {
    return [Layout.bot(dataDir, id), join(folder, ".bot", "sub-bots", id), join(folder, ".bot", "subagents", id)];
  }
  function open() {
    const core = new Core({ dataDir, headConfig() { throw new Error("No engine in cleanup tests"); }, emit() {},
      deferStartup: true, routineTickMs: 0, watchMs: 0, componentScanMs: 0, waitingScanMs: 0, quitTidyMs: 0 });
    const send = (input: unknown) => core.handle(Command.parse(input), new AbortController().signal);
    const parent = core.bot(parentId);
    function card(id: string) {
      parent.add({ id: randomUUID(), role: "notice", text: "Goal", date: toSwiftDate(), workflow: { subBotId: id, name: "Workflow" } });
    }
    return {
      core, card, parent,
      close: (botId: string) => send({ type: "subbot.close", botId }),
      boot: () => send({ type: "boot.commit" }),
      remove: (subBotId: string) => send({ type: "workflow.control", botId: parentId, subBotId, action: "remove" }),
    };
  }
  return { dataDir, folder, parentId, root, add, paths, open };
}

function write(folder: string) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "sentinel"), "keep");
}

function ended(endedAt = OLD): WorkflowRun {
  return { startedAt: endedAt - 1_000, endedAt, outcome: "completed" };
}

function redirect(path: string, target: string) {
  const saved = `${path}-saved`;
  renameSync(path, saved);
  symlinkSync(target, path, "dir");
  return () => {
    unlinkSync(path);
    renameSync(saved, path);
  };
}

it("scans at startup and keeps younger, recently active, running and ordinary sub bots", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const h = fixture();
  const expired = h.add(ended());
  const kept = [
    h.add(ended(NOW - RETENTION)),
    h.add({ ...ended(), lastActivityAt: NOW - SCAN }),
    h.add({ startedAt: OLD }),
    h.add(),
  ];
  const recentChat = h.add(ended());
  const racingChat = h.add(ended());
  const artifact = join(h.folder, ".bot", "artifacts", `workflow-${expired}`);
  write(artifact);
  const { core, boot, card } = h.open();
  try {
    card(expired);
    core.bot(recentChat).add({ id: randomUUID(), role: "user", text: "A follow-up", date: toSwiftDate(NOW - 1_000) });
    const booting = boot();
    // The scan is already draining workers and must recheck for activity before closing.
    core.bot(racingChat).add({ id: randomUUID(), role: "user", text: "A concurrent follow-up", date: toSwiftDate() });
    await booting;
  } finally {
    // Shutdown joins any in-flight startup sweep before taking its shutdown snapshot.
    await core.shutdown();
  }
  expect(core.bots.has(expired)).toBe(false);
  expect(loadProjects(h.dataDir).projects.some(row => row.id === expired)).toBe(false);
  expect(h.paths(expired).map(existsSync)).toEqual([false, false, false]);
  for (const id of [...kept, recentChat, racingChat]) {
    expect(core.bots.has(id)).toBe(true);
    expect(h.paths(id).map(existsSync)).toEqual([true, true, true]);
  }
  expect(readFileSync(join(artifact, "sentinel"), "utf8")).toBe("keep");
  const reopened = h.open();
  try {
    const parent = [...reopened.core.bots.values()].find(bot => bot.lines().some(line => line.workflow?.subBotId === expired));
    expect(parent?.lines().find(line => line.workflow?.subBotId === expired)?.workflow?.snapshot?.outcome).toBe("completed");
  } finally { await reopened.core.shutdown(); }
});

it("rescans every six hours and cancels the clock on shutdown", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(NOW);
  const h = fixture();
  const id = h.add(ended(NOW - RETENTION + SCAN - 1));
  const next = h.add(ended(NOW - RETENTION + 2 * SCAN - 1));
  const pending = h.add(ended(NOW - RETENTION + 3 * SCAN - 1));
  const setInterval = vi.spyOn(globalThis, "setInterval");
  const clearInterval = vi.spyOn(globalThis, "clearInterval");
  const { core, boot } = h.open();
  try {
    await boot();
    await vi.advanceTimersByTimeAsync(SCAN - 1);
    expect(h.paths(id).map(existsSync)).toEqual([true, true, true]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.paths(id).map(existsSync)).toEqual([false, false, false]);
    expect(h.paths(next).map(existsSync)).toEqual([true, true, true]);
    await vi.advanceTimersByTimeAsync(SCAN);
    expect(h.paths(next).map(existsSync)).toEqual([false, false, false]);
  } finally { await core.shutdown(); }
  const clockIndex = setInterval.mock.calls.findIndex(([, ms]) => ms === SCAN);
  expect(clockIndex).toBeGreaterThanOrEqual(0);
  expect(clearInterval).toHaveBeenCalledWith(setInterval.mock.results[clockIndex]?.value);
  setInterval.mockRestore();
  clearInterval.mockRestore();
  await vi.advanceTimersByTimeAsync(SCAN);
  expect(h.paths(pending).map(existsSync)).toEqual([true, true, true]);
});

it("refuses automatic cleanup and preserves an outside store already redirected before startup", async () => {
  const h = fixture();
  const id = h.add(ended(Date.now() - RETENTION - 1));
  const outside = join(h.root, "outside");
  write(outside);
  const restore = redirect(h.paths(id)[0]!, outside);
  try {
    const { core, boot } = h.open();
    try { await boot(); } finally { await core.shutdown(); }
    expect(loadProjects(h.dataDir).projects.some(row => row.id === id)).toBe(true);
    expect(h.paths(id).map(existsSync)).toEqual([true, true, true]);
    expect(readdirSync(outside)).toEqual(["sentinel"]);
    expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("keep");
  } finally { restore(); }
});

it("removes a young workflow from its card, after closing, without following links inside it", async () => {
  const h = fixture();
  const id = h.add(ended(Date.now()));
  const retire = vi.fn(() => {
    expect(core.bots.has(id)).toBe(false);
    expect(existsSync(h.paths(id)[0]!)).toBe(true);
  });
  const { core, boot, card, remove } = h.open();
  core.bot(id).store.retireExports = retire;
  const outside = join(h.root, "outside");
  write(outside);
  symlinkSync(outside, join(h.paths(id)[0]!, "inside-link"), "dir");
  const close = core.closeSubBot.bind(core);
  const closing = vi.spyOn(core, "closeSubBot").mockImplementation(async (...args) => {
    expect(h.paths(id).map(existsSync)).toEqual([true, true, true]);
    return close(...args);
  });
  try {
    card(id);
    await boot();
    await expect(remove(id)).resolves.toEqual({ ok: true });
    expect(closing).toHaveBeenCalledOnce();
    expect(retire).toHaveBeenCalledOnce();
    expect(core.bots.has(id)).toBe(false);
    expect(h.paths(id).map(existsSync)).toEqual([false, false, false]);
    expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("keep");
  } finally { await core.shutdown(); }
});

it.each([
  ["store symlink", 0, false, false],
  ["scratch symlink", 1, false, false],
  ["handoff symlink", 2, false, false],
  ["ancestor symlink", 1, true, true],
  ["ancestor symlink with a missing leaf", 0, true, false],
] as const)("refuses a %s before closing and leaves every directory intact", async (_label, index, ancestor, populate) => {
  const h = fixture();
  const id = h.add(ended(Date.now()));
  const outside = join(h.root, "outside");
  write(outside);
  if (populate) write(join(outside, id));
  const { core, card, boot, remove } = h.open();
  const path = h.paths(id)[index]!;
  const target = ancestor ? dirname(path) : path;
  const close = vi.spyOn(core, "closeSubBot");
  try {
    card(id);
    await boot();
    const restore = redirect(target, outside);
    try {
      await expect(remove(id)).rejects.toMatchObject({ code: "conflict", message: "A workflow directory is unsafe to delete." });
      expect(close).not.toHaveBeenCalled();
      expect(lstatSync(target).isSymbolicLink()).toBe(true);
      expect(core.bots.has(id)).toBe(true);
      expect(readdirSync(outside).sort()).toEqual(populate ? [id, "sentinel"].sort() : ["sentinel"]);
      expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("keep");
      if (populate) expect(readFileSync(join(outside, id, "sentinel"), "utf8")).toBe("keep");
    } finally { restore(); }
    expect(h.paths(id).map(existsSync)).toEqual([true, true, true]);
  } finally { await core.shutdown(); }
});

it("refuses a regular file in place of a cleanup directory", async () => {
  const h = fixture();
  const id = h.add(ended(Date.now()));
  const { core, card, boot, remove } = h.open();
  try {
    card(id);
    await boot();
    const scratch = h.paths(id)[1]!;
    rmSync(scratch, { recursive: true });
    writeFileSync(scratch, "keep");
    await expect(remove(id)).rejects.toMatchObject({ code: "conflict", message: "A workflow directory is unsafe to delete." });
    expect(readFileSync(scratch, "utf8")).toBe("keep");
    expect(core.bots.has(id)).toBe(true);
  } finally { await core.shutdown(); }
});

it("refuses to clean project folders beneath the app data directory", async () => {
  const h = fixture();
  const id = h.add(ended(Date.now()));
  const { core, card, boot, remove } = h.open();
  const redirected = join(h.dataDir, "other-project");
  const scratch = join(redirected, ".bot", "sub-bots", id);
  write(scratch);
  const parent = core.bot(h.parentId);
  try {
    card(id);
    await boot();
    parent.profile.folder = redirected;
    await expect(remove(id)).rejects.toMatchObject({
      code: "conflict", message: "Workflow cleanup needs its project workspace and app data directory.",
    });
    expect(readFileSync(join(scratch, "sentinel"), "utf8")).toBe("keep");
    expect(core.bots.has(id)).toBe(true);
  } finally {
    parent.profile.folder = h.folder;
    await core.shutdown();
  }
});

it("checks the directory again after close, before making any deletion", async () => {
  const h = fixture();
  const id = h.add(ended(Date.now()));
  const { core, card, boot, remove } = h.open();
  const outside = join(h.root, "outside");
  write(outside);
  const close = core.closeSubBot.bind(core);
  let restore: (() => void) | undefined;
  vi.spyOn(core, "closeSubBot").mockImplementation(async (...args) => {
    const result = await close(...args);
    restore = redirect(h.paths(id)[0]!, outside);
    return result;
  });
  try {
    card(id);
    await boot();
    await expect(remove(id)).rejects.toMatchObject({ code: "conflict", message: "A workflow directory is unsafe to delete." });
    expect(core.bots.has(id)).toBe(false);
    expect(lstatSync(h.paths(id)[0]!).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("keep");
    expect(h.paths(id).map(existsSync)).toEqual([true, true, true]);
  } finally { restore?.(); await core.shutdown(); }
});

it("checks for redirection again after draining and before close can write", async () => {
  const h = fixture();
  const id = h.add(ended(Date.now()));
  const { core, card, boot, remove } = h.open();
  const outside = join(h.root, "outside");
  write(outside);
  const close = vi.spyOn(core, "closeSubBot");
  try {
    card(id);
    await boot();
    const removal = remove(id);
    const restore = redirect(h.paths(id)[0]!, outside);
    try {
      await expect(removal).rejects.toMatchObject({ code: "conflict", message: "A workflow directory is unsafe to delete." });
      expect(close).not.toHaveBeenCalled();
      expect(readdirSync(outside)).toEqual(["sentinel"]);
    } finally { restore(); }
  } finally { await core.shutdown(); }
});

it("keeps all files if close returns with a live bot", async () => {
  const h = fixture();
  const id = h.add(ended(Date.now()));
  const { core, card, boot, remove } = h.open();
  try {
    card(id);
    await boot();
    vi.spyOn(core, "closeSubBot").mockResolvedValueOnce({ closed: true, parentBotId: core.bot(id).profile.parent!, returned: 0, stopped: 0 });
    await expect(remove(id)).rejects.toMatchObject({ code: "conflict", message: "The workflow is still open." });
    expect(h.paths(id).map(existsSync)).toEqual([true, true, true]);
  } finally { await core.shutdown(); }
});

it.each(["..", "__proto__", "constructor"])("rejects invalid id %s even for an in-memory workflow and matching card", async id => {
  const h = fixture();
  const original = h.add(ended(Date.now()));
  const { core, card, boot, remove } = h.open();
  const bot = core.bot(original);
  try {
    await boot();
    // Persisted project rows admit UUIDs only. Simulate a malformed attached profile to reach the deletion guard.
    bot.profile.id = id;
    core.bots.set(id, bot);
    card(id);
    const close = vi.spyOn(core, "closeSubBot");
    await expect(remove(id)).rejects.toMatchObject({ code: "bad_request", message: "Invalid workflow ID." });
    expect(close).not.toHaveBeenCalled();
    expect(h.paths(original).map(existsSync)).toEqual([true, true, true]);
  } finally {
    bot.profile.id = original;
    core.bots.delete(id);
    await core.shutdown();
  }
});

it.each([["relay", true], ["bot", true], ["notice", false]] as const)(
  "a recent %s line keeps the expired Workflow: %s",
  async (role, kept) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const h = fixture();
    const id = h.add(ended());
    const { core, boot } = h.open();
    try {
      core.bot(id).add({ id: randomUUID(), role, text: "Recent activity", date: toSwiftDate(NOW - 1_000) });
      await boot();
    } finally { await core.shutdown(); }
    expect(h.paths(id).map(existsSync)).toEqual([kept, kept, kept]);
  },
);

it("refuses an unsafe store before stopping its workers", async () => {
  const h = fixture();
  const id = h.add(ended(Date.now()));
  const { core, card, boot, remove } = h.open();
  const cancelManaged = vi.fn(async () => true);
  const outside = join(h.root, "outside");
  write(outside);
  try {
    card(id);
    await boot();
    const bot = core.bot(id);
    registerWorkflowWorkers(bot.profile, bot.engine, { runningIds: () => ["worker"], cancelManaged } as WorkerCore);
    const restore = redirect(h.paths(id)[0]!, outside);
    try {
      await expect(remove(id)).rejects.toMatchObject({ code: "conflict" });
      expect(cancelManaged).not.toHaveBeenCalled();
    } finally { restore(); }
    await expect(remove(id)).resolves.toEqual({ ok: true });
    expect(cancelManaged).toHaveBeenCalledOnce();
  } finally { await core.shutdown(); }
});

it.skipIf(!process.getuid || process.getuid() === 0)("refuses cleanup when stat is denied by a chmod-000 parent", async () => {
  const h = fixture();
  const id = h.add(ended(Date.now()));
  const { core, card, boot, remove } = h.open();
  const blocked = dirname(h.paths(id)[1]!);
  try {
    card(id);
    await boot();
    chmodSync(blocked, 0o000);
    try {
      expect(() => lstatSync(h.paths(id)[1]!)).toThrow(expect.objectContaining({ code: "EACCES" }));
      await expect(remove(id)).rejects.toMatchObject({ code: "conflict", message: "A workflow directory is unsafe to delete." });
      expect(core.bots.has(id)).toBe(true);
    } finally { chmodSync(blocked, 0o700); }
    expect(h.paths(id).map(existsSync)).toEqual([true, true, true]);
  } finally { await core.shutdown(); }
});

it.each(["automatic", "card", "ordinary"] as const)("handles parent notices and wake notes for %s closure", async mode => {
  const h = fixture();
  const ordinary = mode === "ordinary";
  const id = h.add(ordinary ? undefined : ended(Date.now() - (mode === "automatic" ? RETENTION + 1 : 0)));
  const { core, parent, card, boot, close, remove } = h.open();
  const wake = vi.spyOn(parent, "queueNote");
  try {
    if (!ordinary) card(id);
    await boot();
    if (ordinary) await close(id);
    if (mode === "card") await remove(id);
  } finally { await core.shutdown(); }
  expect(core.bots.has(id)).toBe(false);
  if (ordinary) {
    expect(parent.lines().find(line => line.sourceID === id)?.text).toMatch(/closed/i);
    expect(wake).toHaveBeenCalledOnce();
  } else {
    expect(parent.lines().some(line => line.sourceID === id)).toBe(false);
    expect(wake).not.toHaveBeenCalled();
    expect(parent.lines().find(line => line.workflow?.subBotId === id)?.workflow?.snapshot?.outcome).toBe("completed");
  }
});
