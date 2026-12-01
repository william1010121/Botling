// The fourth batch of Core collaborators on narrow hosts (C9): CoreWaiting takes `WaitingHost` (a `Readonly<Pick<Core, …>>`). The tests build
// a small host of exactly those members (`hostOf` checks that no member is missing or extra), without a `Core`, and watch what the
// collaborator reads from it and asks of it.
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreWaiting, type WaitingHost } from "../../src/core/server/waiting";
import type { Bot } from "../../src/core/bot";
import type { BotProfile } from "../../src/core/store/workspace";

/** A host with exactly the members of `H`: a missing or an extra member is a type error here, the values are only doubles. */
function hostOf<H>(members: Record<keyof H, unknown>): H { return members as unknown as H; }

const roots: string[] = [];
function tmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "core-collab-4-")));
  roots.push(dir);
  return dir;
}
afterEach(() => { vi.useRealTimers(); for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const profile = (id: string, extra: Partial<BotProfile> = {}): BotProfile => ({
  id, name: `Bot ${id}`, role: "manager", avatar: "a", folder: `/nowhere/${id}`, memoryPath: "memory.md", storeDir: `/nowhere/${id}/.bot`,
  tools: [], job: null, problem: null, instructions: null, ...extra,
});

/** A bot double: only what `waiting()` reads (its open question and the line the question came from). */
function botDouble(id: string, question: { id: string; text: string } | null): Bot {
  return { id, guests: { openQuestion: () => question }, line: () => null } as unknown as Bot;
}

function waitingHost(options: { profiles: BotProfile[]; bots?: Map<string, Bot>; memory?: Record<string, string[]>; open?: boolean }) {
  const dataDir = tmp();
  const events: unknown[] = [];
  const calls = { checkBot: vi.fn(), ignoreQuestion: vi.fn(), log: vi.fn(), keepOnly: vi.fn() };
  const memory = options.memory ?? {};
  const host = hostOf<WaitingHost>({
    agents: { all: [] },
    bots: options.bots ?? new Map<string, Bot>(),
    checkBot: calls.checkBot,
    epoch: "epoch-1",
    event: (event: unknown) => { events.push(event); },
    ignoreQuestion: calls.ignoreQuestion,
    isMainBotId: (id: string) => id === "MAIN",
    log: calls.log,
    mainBot: () => null,
    mainBotId: "MAIN",
    memoryFiles: { items: (file: string, section: string) => (section === "waitingOnYou" ? memory[file] ?? [] : []), keepOnly: calls.keepOnly },
    memoryTargets: () => [],
    memoryWatch: null,
    options: { dataDir },
    pluginBot: () => undefined,
    plugins: { workspaceChanged: vi.fn() },
    profiles: options.profiles,
    removed: new Set<string>(),
    shownChat: null,
  });
  return { host, events, calls, dataDir };
}

describe("CoreWaiting on WaitingHost", () => {
  it("waiting() lists a manager's open question and a memory 'waiting on you' item, read through the host", () => {
    const manager = profile("B1");
    const other = profile("B2");
    const bots = new Map<string, Bot>([["B1", botDouble("B1", { id: "Q1", text: "Ship it?" })], ["B2", botDouble("B2", null)]]);
    const { host } = waitingHost({ profiles: [profile("MAIN", { role: "main" }), manager, other], bots, memory: { [join(other.folder, other.memoryPath)]: ["Pick a color"] } });
    expect(new CoreWaiting(host).waiting()).toEqual({
      items: [{ botId: "B1", text: "Ship it?", messageId: "Q1" }, { botId: "B2", text: "Pick a color", messageId: null }],
      doing: {},
    });
  });

  it("ignoreWaiting() checks the bot through the host, writes the plain item's key to settings, and tells the windows once", () => {
    const other = profile("B2");
    const { host, events, calls, dataDir } = waitingHost({
      profiles: [other], bots: new Map([["B2", botDouble("B2", null)]]), memory: { [join(other.folder, other.memoryPath)]: ["Pick a color"] },
    });
    const waiting = new CoreWaiting(host);
    expect(waiting.waiting().items).toHaveLength(1);
    const after = waiting.ignoreWaiting("B2", "Pick a color");
    expect(calls.checkBot).toHaveBeenCalledWith("B2");
    expect(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")).ignoredWaiting).toEqual(["B2-Pick a color"]);
    expect(after.items).toEqual([]);
    expect(events).toEqual([{ type: "waiting.updated", waiting: { items: [], doing: {} } }]);
    expect(calls.ignoreQuestion).not.toHaveBeenCalled();
  });

  it("an item that is an open question is set aside by the question's id through the host, not by a text key", () => {
    const { host, calls, dataDir } = waitingHost({ profiles: [profile("B1")], bots: new Map([["B1", botDouble("B1", { id: "Q1", text: "Ship it?" })]]) });
    new CoreWaiting(host).ignoreWaiting("B1", "Ship it?");
    expect(calls.ignoreQuestion).toHaveBeenCalledWith("B1", "Q1");
    expect(() => readFileSync(join(dataDir, "settings.json"), "utf8")).toThrow(/ENOENT/);
  });

  it("refreshWaiting() tells the windows only when what waits changed, and a failing read is logged instead of thrown", () => {
    const other = profile("B2");
    const memory: Record<string, string[]> = {};
    const { host, events, calls } = waitingHost({ profiles: [other], bots: new Map([["B2", botDouble("B2", null)]]), memory });
    const waiting = new CoreWaiting(host);
    waiting.refreshWaiting();
    waiting.refreshWaiting();
    expect(events).toHaveLength(1); // the first look differs from the empty start; the second is the same as the first
    memory[join(other.folder, other.memoryPath)] = ["Pick a color"];
    waiting.refreshWaiting();
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ type: "waiting.updated", waiting: { items: [{ botId: "B2", text: "Pick a color" }] } });
    // The bots that may have changed are told to the memory-file cache only while a memory watch exists (here none).
    expect(calls.keepOnly).not.toHaveBeenCalled();

    const broken = waitingHost({ profiles: [other] });
    Object.defineProperty(broken.host, "profiles", { get() { throw new Error("boom"); } });
    expect(() => new CoreWaiting(broken.host).refreshWaiting()).not.toThrow();
    expect(broken.calls.log).toHaveBeenCalledWith("waiting: boom");
    expect(broken.events).toEqual([]);
  });

  it("outId and the workspace source's waiting() show the main bot as 'main' to plugins", () => {
    const { host } = waitingHost({ profiles: [profile("B1")], bots: new Map([["B1", botDouble("B1", { id: "Q1", text: "Ship it?" })]]) });
    const waiting = new CoreWaiting(host);
    expect(waiting.outId("MAIN")).toBe("main");
    expect(waiting.outId("B1")).toBe("B1");
    expect(waiting.workspaceSource().waiting().items).toEqual([{ botId: "B1", text: "Ship it?", messageId: "Q1" }]);
  });

  it("waitingSoon() makes one refresh however often it is called, 150 ms later", () => {
    vi.useFakeTimers();
    const { host, events } = waitingHost({ profiles: [profile("B1")], bots: new Map([["B1", botDouble("B1", { id: "Q1", text: "Ship it?" })]]) });
    const waiting = new CoreWaiting(host);
    waiting.waitingSoon();
    waiting.waitingSoon();
    expect(events).toEqual([]);
    vi.advanceTimersByTime(150);
    expect(events).toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    expect(events).toHaveLength(1);
  });
});
