// @vitest-environment node
// What the window shows before botlingd answers (main-v3/offline-snapshot.ts): read from the server's own files,
// read only, and replaced by a live snapshot of the same chat on the first attach.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { BotView, Command, ResultOf } from "../../src/contract";
import { connReduce, initialConn } from "../../src/fe-link/connection-state";
import { offlineSource, OFFLINE_LINES } from "../../src/main-v3/offline-snapshot";
import { RendererAdapter, type LinkPort } from "../../src/main-v3/renderer-adapter";
import type { FeLinkEvent } from "../../src/fe-link";
import { FakeClock } from "./fe-link-harness";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const LINE = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `AAAAAAAA-0000-4000-8000-${String(n).padStart(12, "0")}`, role: "bot", text: `line ${n}`, date: 1000 + n, ...extra,
});
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function data(lines: unknown[] = [LINE(1)]) {
  const root = mkdtempSync(join(tmpdir(), "botling-offline-"));
  dirs.push(root);
  mkdirSync(join(root, "projects", PROJECT), { recursive: true });
  writeFileSync(join(root, "projects.json"), JSON.stringify([{ id: PROJECT, name: "Synthetic", avatar: "circle", folder: root }]));
  writeFileSync(join(root, "projects", PROJECT, "chat.json"), JSON.stringify(lines));
  writeFileSync(join(root, "settings.json"), JSON.stringify({ languageChoice: "zh-Hant" }));
  writeFileSync(join(root, "last-shown.json"), JSON.stringify({ botId: PROJECT, mainId: "M-0" }));
  return { root, state: join(root, "last-shown.json"), chat: join(root, "projects", PROJECT, "chat.json") };
}

it("reads the list and the newest lines, with nothing left to pick or approve", () => {
  const lines = Array.from({ length: OFFLINE_LINES + 5 }, (_, n) => LINE(n));
  lines.push(LINE(999, { choices: [{ label: "Allow", value: "allow" }], permissionTool: "Bash", state: "waiting" }));
  const { root, state } = data(lines);
  const answer = offlineSource(root, state).snapshot()!;
  expect(answer.offline).toEqual({ lang: "zh-Hant" });
  expect(answer.bots.map((bot) => bot.name)).toEqual(["Main bot", "Synthetic"]);
  // The newest line's own time, not the file's: the list keeps its order when the server answers.
  expect(answer.bots[1]!.lastActivity).toBe(new Date(Date.UTC(2001, 0, 1) + 1999 * 1000).toISOString());
  expect(answer.chat!.botId).toBe(PROJECT);
  const messages = answer.chat!.messages;
  // Only stored lines: the state of the connection is not drawn as one.
  expect(messages).toHaveLength(OFFLINE_LINES);
  const open = messages.at(-1)!;
  expect(open.text).toBe("line 999");
  expect([open.choices, open.approval, open.state]).toEqual([undefined, undefined, undefined]);
});

it("draws the saved look, and nothing as still at work", () => {
  const step = { id: "s1", kind: "tool", title: "Bash", failed: false, done: false };
  const { root, state } = data([LINE(1, { steps: [step] }), LINE(2, { text: "", state: "streaming" })]);
  writeFileSync(join(root, "settings.json"), JSON.stringify({ languageChoice: "zh-Hant", chatStyle: "board", appTheme: "light" }));
  const answer = offlineSource(root, state).snapshot()!;
  expect(answer.settings).toMatchObject({ chatStyle: "board", appTheme: "light", effectiveLanguage: "zh-Hant" });
  expect(answer.chat!.messages.map((line) => line.text)).toEqual(["line 1"]);
  expect(answer.chat!.messages[0]!.steps!.map((one) => one.done)).toEqual([true]);
});

it("leaves out retired and removed bots, and takes no path from the state file", () => {
  const { root, state } = data();
  const retired = "22222222-2222-4222-8222-222222222222";
  writeFileSync(join(root, "projects.json"), JSON.stringify([
    { id: PROJECT, name: "Synthetic", avatar: "circle", folder: root },
    { id: retired, name: "Old", avatar: "circle", folder: root, retired: "2026-01-01" },
    { id: "../outside", name: "Elsewhere", avatar: "circle", folder: root },
  ]));
  writeFileSync(state, JSON.stringify({ botId: retired, mainId: "M-0", maintainerId: "../outside" }));
  const answer = offlineSource(root, state).snapshot()!;
  expect(answer.bots.map((bot) => bot.id)).toEqual(["M-0", PROJECT]);
  expect(answer.chat!.botId).toBe(PROJECT);
});

it("waits for the server when a file is half written or larger than it reads", () => {
  const { root, state, chat } = data();
  writeFileSync(chat, JSON.stringify([LINE(1)]).slice(0, -5));
  expect(offlineSource(root, state).snapshot(PROJECT)).toBeNull();
  writeFileSync(chat, `${" ".repeat(64 * 1024 * 1024)}${JSON.stringify([LINE(1)])}`);
  expect(offlineSource(root, state).snapshot(PROJECT)).toBeNull();
  writeFileSync(chat, JSON.stringify([LINE(1)]));
  writeFileSync(join(root, "projects.json"), "[{");
  expect(offlineSource(root, state).snapshot(PROJECT)).toBeNull();
});

it("shows nothing until a launch has told it the ids, then that chat; it keeps ids only", () => {
  const { root, state } = data();
  rmSync(state);
  expect(offlineSource(root, state).snapshot()).toBeNull();
  offlineSource(root, state).remember({ botId: PROJECT, mainId: "M-1" });
  expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({ botId: PROJECT, mainId: "M-1" });
  const answer = offlineSource(root, state).snapshot()!;
  expect(answer.chat!.botId).toBe(PROJECT);
  expect(answer.bots[0]!.id).toBe("M-1");
});

it("answers nothing for an empty data folder or a chat.json that is a link", () => {
  const empty = mkdtempSync(join(tmpdir(), "botling-offline-"));
  dirs.push(empty);
  expect(offlineSource(empty, join(empty, "s.json")).snapshot()).toBeNull();
  const { root, state, chat } = data();
  const elsewhere = join(root, "elsewhere.json");
  writeFileSync(elsewhere, JSON.stringify([LINE(1)]));
  rmSync(chat);
  symlinkSync(elsewhere, chat);
  expect(offlineSource(root, state).snapshot(PROJECT)).toBeNull();
});

it("holds commands until the first attach, then asks the server for the same chat", async () => {
  const { root, state } = data();
  const bot = { id: PROJECT, role: "manager", name: "Synthetic" } as BotView;
  let status = initialConn(0);
  let emit!: (event: FeLinkEvent) => void;
  const request = vi.fn(async (_cmd: Command) => ({
    epoch: "server", seq: 0, imported: null, components: {}, bots: [bot],
    chat: { botId: PROJECT, messages: [], running: null, live: [], runs: [], heads: null },
  } satisfies ResultOf<"chat.snapshot">));
  const submit = vi.fn();
  const port = {
    get status() { return status; }, server: "srv1", views: null,
    on: (listener: (event: FeLinkEvent) => void) => { emit = listener; return () => {}; },
    subscribe: vi.fn(), unsubscribe: vi.fn(), request, submit, pending: () => [], cursor: () => null,
    dismiss: async () => {}, dismissRestored: () => {}, dropCache: async () => {}, history: vi.fn(),
  } as unknown as LinkPort;
  const events: string[] = [];
  const marks: string[] = [];
  const adapter = new RendererAdapter({
    link: port, clock: new FakeClock(), emit: (envelope) => { events.push(envelope.epoch); },
    offline: offlineSource(root, state), milestone: (name) => marks.push(name),
  });
  adapter.start();
  const first = await adapter.request({ type: "chat.snapshot" });
  expect(first).toMatchObject({ ok: true, result: { epoch: "offline", offline: {} } });
  const refused = await adapter.request({ type: "chat.send", botId: PROJECT, text: "hello" });
  expect(refused).toMatchObject({ ok: false, error: { code: "core_unavailable" } });
  // A read waits for the server instead: the page's "shown" is delivered, not dropped.
  const shown = adapter.request({ type: "chat.shown", botId: PROJECT, view: "chat", tab: null });
  expect(submit).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();

  status = connReduce(status, { type: "welcome", catching: false }, 0);
  emit({ type: "state", status });
  // The new epoch is what makes the page ask again.
  expect(events.length).toBeGreaterThan(0);
  expect(events[0]).not.toBe("offline");
  expect((await shown).ok).toBe(true);
  const live = await adapter.request({ type: "chat.snapshot" });
  expect(request).toHaveBeenCalledWith({ type: "chat.snapshot", botId: PROJECT });
  expect(live.ok && (live.result as ResultOf<"chat.snapshot">).offline).toBeFalsy();
  expect(marks).toEqual(["snapshot.offline", "snapshot.sent", "snapshot.received", "snapshot.live"]);
  adapter.stop();
});

it("lets the server pick when the cached chat's bot is gone by the time it answers", async () => {
  const { root, state } = data();
  let status = initialConn(0);
  let emit!: (event: FeLinkEvent) => void;
  const request = vi.fn(async (cmd: Command) => {
    if (cmd.type === "chat.snapshot" && cmd.botId) throw Object.assign(new Error("gone"), { wire: { code: "not_found", message: "gone" } });
    return { epoch: "server", seq: 0, imported: null, components: {}, bots: [], chat: null } satisfies ResultOf<"chat.snapshot">;
  });
  const port = {
    get status() { return status; }, server: "srv1", views: null,
    on: (listener: (event: FeLinkEvent) => void) => { emit = listener; return () => {}; },
    subscribe: vi.fn(), unsubscribe: vi.fn(), request, submit: vi.fn(), pending: () => [], cursor: () => null,
    dismiss: async () => {}, dismissRestored: () => {}, dropCache: async () => {}, history: vi.fn(),
  } as unknown as LinkPort;
  const adapter = new RendererAdapter({ link: port, clock: new FakeClock(), emit: () => {}, offline: offlineSource(root, state) });
  adapter.start();
  await adapter.request({ type: "chat.snapshot" });
  status = connReduce(status, { type: "welcome", catching: false }, 0);
  emit({ type: "state", status });
  expect((await adapter.request({ type: "chat.snapshot" })).ok).toBe(true);
  expect(request.mock.calls.map(([cmd]) => cmd)).toEqual([{ type: "chat.snapshot", botId: PROJECT }, { type: "chat.snapshot" }]);
  adapter.stop();
});
