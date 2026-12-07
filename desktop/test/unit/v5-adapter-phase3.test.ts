// Phase 3 of the Core v5 adapter (src/main-v3/v5-adapter/v5-exclusives.ts, v5-frames.ts and their wiring in client.ts,
// commands.ts, plugins-bridge.ts, connection.ts): Core v5's own features as virtual plugins in v3's existing `PluginsView`
// slots — the AI Event Center (chat header, right panel), Surface OS tabs (main tabs of granted surfaces), the three-tier hot
// update (Settings page, command palette) and the SSH machine selector (the gear's popover, `machines.json`, `BotView.machine`).
// Every view and event is checked with the renderer's own `PluginsView` / `EventEnvelope` / `BotView` schemas.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BotView, EventEnvelope, PROTOCOL_VERSION, PluginsView, ResponseEnvelope, type Command, type Event, type EventEnvelope as Envelope } from "../../src/contract";
import type { PilotEvent, PilotInput, PilotMachineEvent, PilotPlugin, PilotProject, PilotResult, PilotSnapshot } from "../../src/contract/pilot";
import type { RequestVia } from "../../src/contract/request-via";
import type { Clock } from "../../src/fe-link/link-types";
import { pilotConnections } from "../../src/main-v3/pilot/connections";
import { loadPilotMachines } from "../../src/main-v3/pilot/machines";
import { V5CoreClient, ownRequest, type V5Connection, type V5Event } from "../../src/main-v3/v5-adapter/client";
import { machinesFile } from "../../src/main-v3/v5-adapter/connection";
import { LocalStore } from "../../src/main-v3/v5-adapter/local-store";
import { pluginsView, type BuiltinPluginInfo, type BuiltinScan } from "../../src/main-v3/v5-adapter/plugins-bridge";
import {
  EVENTS_BELL, EVENTS_PANEL, MACHINES_BLOCK, Refused, UPDATES_PAGE, UPDATE_COMMANDS, V5Exclusives, V5_EVENTS, V5_MACHINES, V5_SURFACES, V5_UPDATES,
  VIRTUAL_NAMES, type ExclusivesHost, type MachineRow,
} from "../../src/main-v3/v5-adapter/v5-exclusives";
import { eventCenterSource, machinesSource, surfaceSource, updatesSource } from "../../src/main-v3/v5-adapter/v5-frames";

const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "v5-p3-")));
  temps.push(dir);
  return dir;
}

/** A hand-driven clock (the client's merge window and notices run only when the test says). */
class FakeClock implements Clock {
  time = 1_000_000;
  private timers: { at: number; run: () => void; id: number }[] = [];
  private next = 0;
  now(): number { return this.time; }
  setTimeout(run: () => void, ms: number): unknown {
    const id = ++this.next;
    this.timers.push({ at: this.time + ms, run, id });
    return id;
  }
  clearTimeout(handle: unknown): void { this.timers = this.timers.filter((timer) => timer.id !== handle); }
  advance(ms: number): void {
    this.time += ms;
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= this.time).sort((a, b) => a.at - b.at)[0];
      if (!due) return;
      this.timers = this.timers.filter((timer) => timer !== due);
      due.run();
    }
  }
}

let seq = 0;
const envelope = (event: Event) => EventEnvelope.parse({ v: PROTOCOL_VERSION, epoch: "test", seq: seq++, event });

/** Lets every queued promise run (no wall-clock wait). */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise<void>((done) => setImmediate(done));
}

const info = (name: string, parts: BuiltinPluginInfo["parts"]): BuiltinPluginInfo => ({ name, title: name, version: "1.0.0", description: null, parts, permissions: [] });
const BUILTINS: BuiltinScan = { broken: [], plugins: [info("botling.note", ["web", "host", "claude"]), info("botling.report", []), info("ccb-latex", ["web"])] };
const CORE: PilotPlugin[] = [{ pluginId: "botling.note", revision: "r1" }, { pluginId: "report", revision: "r2" }, { pluginId: "memory", revision: "r3" }];
const base = () => pluginsView({ builtins: BUILTINS, core: { ok: true, plugins: CORE } });

const catalogRow = (surfaceId: string, granted: boolean, title = surfaceId) => ({
  surfaceId, title, granted, schemaVersion: 1, ...(surfaceId === "chat" ? { view: { kind: "chat" } } : {}),
});
const CENTER = (projectId: string) => ({
  projectId, cursor: 3, nextBefore: null,
  entries: [{ projectId, surfaceId: "research-os", entityId: "w1", kind: "blocker", priority: 0, seq: 3, deliveryId: "d3", count: 2, recordedAt: 1_000, payload: { summary: "GPU lost" } }],
  pending: [{
    projectId, surfaceId: "research-os", entityId: "w1", id: "dec1", gate: "launch", version: 4, requestedAt: 900, dueAt: null, status: "pending", evidence: [],
    options: [{ id: "go", label: "Go", result: "approved" }, { id: "stop", label: "Stop", result: "rejected" }],
  }],
});

/** A fake `ExclusivesHost`: Core v5's answers by input type, a hand-set bot list and capability. */
function fakeHost(over: Partial<ExclusivesHost> = {}) {
  const posts: PilotInput[] = [];
  const answers: Partial<Record<PilotInput["type"], (input: PilotInput) => PilotResult>> = {};
  const hold: Partial<Record<PilotInput["type"], Promise<void>>> = {};
  const state = { bots: new Set(["p1", "p2"]), surfaces: true, changed: 0, ids: 0, reloads: 0, restarts: 0, audits: [] as string[] };
  const host: ExclusivesHost = {
    post: async (input) => {
      posts.push(input);
      const wait = hold[input.type];
      if (wait) await wait;
      return answers[input.type]?.(input) ?? { ok: true, value: null };
    },
    hasBot: (botId) => state.bots.has(botId),
    surfaces: () => state.surfaces,
    newId: () => `req${++state.ids}`,
    reloadPlugins: async () => { state.reloads += 1; return { rejected: ["bad.plugin"], reloaded: true }; },
    reloadUi: null,
    restartCore: () => "no local core",
    machines: () => ({ machines: [{ id: "local", label: "本機", online: true, removable: false }], active: "local" }),
    useMachine: async () => undefined,
    addMachine: () => undefined,
    removeMachine: () => undefined,
    reconnect: () => undefined,
    changed: () => { state.changed += 1; },
    audit: (entry) => state.audits.push(entry),
    ...over,
  };
  return { host, posts, answers, hold, state };
}

const resultOf = (answer: Awaited<ReturnType<V5Exclusives["call"]>>) => {
  if (!answer?.ok) throw new Error(answer ? answer.error.message : "not a virtual plugin");
  return (answer.result as { result: Record<string, unknown> }).result;
};

describe("V5Exclusives.extend: the virtual plugins in v3's PluginsView slots", () => {
  it("adds the four rows and their slots after the base's own, keeping every base row (only more, never less)", () => {
    const before = PluginsView.parse(base());
    const view = PluginsView.parse(new V5Exclusives(fakeHost().host).extend(before));
    envelope({ type: "plugins.updated", plugins: view });
    expect(view.plugins.slice(0, before.plugins.length)).toEqual(before.plugins);
    expect(view.plugins.slice(before.plugins.length).map((row) => [row.name, row.builtIn, row.enabled, row.failure, row.parts])).toEqual(
      VIRTUAL_NAMES.map((name) => [name, true, true, null, []]),
    );
    expect(view.broken).toEqual(before.broken);
    expect(view.chatHeaderViews).toEqual([{ plugin: V5_EVENTS, id: EVENTS_BELL, title: "Event Center" }]);
    expect(view.rightPanelSections).toEqual([{ plugin: V5_EVENTS, id: EVENTS_PANEL, title: "Event Center", forRole: "any" }]);
    expect(view.settingsSections?.map((one) => [one.plugin, one.id])).toEqual([[V5_UPDATES, UPDATES_PAGE]]);
    expect(view.quickSettings).toEqual([{ plugin: V5_MACHINES, id: MACHINES_BLOCK, title: "Machines" }]);
    expect(view.menus?.map((one) => [one.menu, one.command, one.plugin])).toEqual([
      ["commandPalette", UPDATE_COMMANDS.reloadPlugins, V5_UPDATES], ["commandPalette", UPDATE_COMMANDS.reloadUi, V5_UPDATES],
      ["commandPalette", UPDATE_COMMANDS.restartCore, V5_UPDATES],
    ]);
    // The palette's commands run in "the host" (no web part claims them), so the window sends them as `plugins.command`.
    const updates = view.plugins.find((row) => row.name === V5_UPDATES)!;
    expect(updates.commands.map((one) => one.id)).toEqual(Object.values(UPDATE_COMMANDS));
    expect(view.mainTabs).toEqual([]);
  });

  it("keeps the base's own slot entries first and a reserved name from Core v5 as a broken row, never a duplicate", () => {
    const before = base();
    const squatter = { ...before.plugins[0]!, name: V5_EVENTS };
    const crowded: PluginsView = {
      ...before, plugins: [...before.plugins, squatter],
      chatHeaderViews: [{ plugin: "botling.note", id: "a", title: "A" }, { plugin: V5_EVENTS, id: "fake", title: "Fake" }],
      quickSettings: [{ plugin: "botling.note", id: "q", title: "Q" }],
    };
    const view = PluginsView.parse(new V5Exclusives(fakeHost().host).extend(crowded));
    expect(view.plugins.filter((row) => row.name === V5_EVENTS)).toHaveLength(1);
    expect(view.plugins.find((row) => row.name === V5_EVENTS)?.installedFrom).toBe("core-v5:virtual");
    expect(view.broken).toContainEqual({ folder: V5_EVENTS, problems: [expect.stringMatching(/reserved/)] });
    expect(view.chatHeaderViews).toEqual([{ plugin: "botling.note", id: "a", title: "A" }, { plugin: V5_EVENTS, id: EVENTS_BELL, title: "Event Center" }]);
    expect(view.quickSettings?.map((one) => one.plugin)).toEqual(["botling.note", V5_MACHINES]);
  });

  it("stays a valid view at the schema's limits: 200 base plugins leave the virtual rows as broken rows that say why (CS-10)", () => {
    const one = base().plugins[0]!;
    const full: PluginsView = { ...base(), plugins: Array.from({ length: 200 }, (_, index) => ({ ...one, name: `p${index}` })), broken: [] };
    const view = PluginsView.parse(new V5Exclusives(fakeHost().host).extend(full));
    expect(view.plugins).toHaveLength(200);
    expect(view.broken.map((row) => row.folder)).toEqual(VIRTUAL_NAMES);
    expect(view.broken[0]!.problems[0]).toMatch(/200/);
  });
});

describe("Surface OS: a main tab per granted surface, only on the bots that granted it", () => {
  it("reads each bot's catalog and shows a tab per granted surface (not chat, not an ungranted one)", async () => {
    const { host, answers, state } = fakeHost();
    const grants: Record<string, unknown[]> = {
      p1: [catalogRow("chat", true), catalogRow("research-os", true, "Research"), catalogRow("design-duel-pilot", false)],
      p2: [catalogRow("research-os", true, "Research")],
    };
    answers.surfaceCatalog = (input) => ({ ok: true, value: grants[(input as { id: string }).id] ?? [] });
    const exclusives = new V5Exclusives(host);
    await exclusives.readSurfaces(["p1", "p2"]);
    let view = PluginsView.parse(exclusives.extend(base()));
    expect(view.mainTabs).toEqual([{ plugin: V5_SURFACES, id: "s.research-os", title: "Research", icon: "grid", forRole: "marked", bots: ["p1", "p2"] }]);
    expect(view.plugins.find((row) => row.name === V5_SURFACES)?.panels).toEqual([{ id: "s.research-os", title: "Research" }]);
    expect(state.changed).toBe(2);

    // p1 takes its grant back: its tab goes from p1 only; reading the same again tells nothing.
    grants.p1 = [catalogRow("research-os", false)];
    await exclusives.readSurfaces(["p1", "p2"]);
    view = PluginsView.parse(exclusives.extend(base()));
    expect(view.mainTabs?.[0]?.bots).toEqual(["p2"]);
    expect(state.changed).toBe(3);
    await exclusives.readSurfaces(["p1", "p2"]);
    expect(state.changed).toBe(3);

    // Surfaces off on this connection: no tab of any bot stays.
    state.surfaces = false;
    await exclusives.readSurfaces(["p1", "p2"]);
    expect(PluginsView.parse(exclusives.extend(base())).mainTabs).toEqual([]);
  });

  it("names a surface whose id cannot be a tab id, and drops a catalog that lands after the machine changed (CS-02)", async () => {
    const { host, answers, hold } = fakeHost();
    const long = `a${".b".repeat(60)}`;
    answers.surfaceCatalog = () => ({ ok: true, value: [catalogRow(long, true), catalogRow("research-os", true)] });
    const exclusives = new V5Exclusives(host);
    await exclusives.readSurfaces(["p1"]);
    const view = PluginsView.parse(exclusives.extend(base()));
    expect(view.mainTabs?.map((tab) => tab.id)).toEqual(["s.research-os"]);
    expect(view.plugins.find((row) => row.name === V5_SURFACES)?.skipped).toEqual([expect.stringMatching(/too long for a tab/)]);

    let release!: () => void;
    hold.surfaceCatalog = new Promise<void>((done) => { release = done; });
    const reading = exclusives.readSurfaces(["p2"]);
    await settle();
    exclusives.clear();
    release();
    await reading;
    expect(PluginsView.parse(exclusives.extend(base())).mainTabs).toEqual([]);
  });

  it("serves the tab's web part, reads only a granted surface of a known bot, and sends to it", async () => {
    const { host, answers, posts } = fakeHost();
    answers.surfaceCatalog = () => ({ ok: true, value: [catalogRow("research-os", true, "Research")] });
    answers.surfaceView = () => ({ ok: true, value: { route: { projectId: "p1", surfaceId: "research-os" }, state: [], nextBefore: null, links: [] } });
    answers.surfaceThread = () => ({ ok: true, value: { route: { projectId: "p1", surfaceId: "research-os" }, nextBefore: null, execution: "available", messages: [] } });
    answers.surfaceSend = () => ({ ok: true, value: { id: "t1", status: "queued" } });
    const exclusives = new V5Exclusives(host);
    await exclusives.readSurfaces(["p1"]);

    const panel = exclusives.panel(V5_SURFACES, "s.research-os");
    expect(panel?.ok && (panel.result as { source: string }).source).toContain("\"research-os\"");
    expect(exclusives.panel(V5_SURFACES, "s.../x")).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(exclusives.panel(V5_EVENTS, "nope")).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(exclusives.panel("botling.note", "tab")).toBeNull();

    expect(resultOf(await exclusives.call(V5_SURFACES, "view", { botId: "p1", surfaceId: "research-os" }))).toMatchObject({ available: true, title: "Research" });
    expect(resultOf(await exclusives.call(V5_SURFACES, "view", { botId: "p1", surfaceId: "design-duel-pilot" }))).toMatchObject({ available: false });
    expect(await exclusives.call(V5_SURFACES, "view", { botId: "constructor", surfaceId: "research-os" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await exclusives.call(V5_SURFACES, "send", { botId: "p1", surfaceId: "design-duel-pilot", text: "hi" })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(await exclusives.call(V5_SURFACES, "send", { botId: "p1", surfaceId: "research-os", text: "" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(resultOf(await exclusives.call(V5_SURFACES, "send", { botId: "p1", surfaceId: "research-os", text: "go on" }))).toEqual({ receipt: { id: "t1", status: "queued" } });
    expect(posts.filter((post) => post.type === "surfaceSend")).toEqual([
      { type: "surfaceSend", id: "p1", target: { surfaceId: "research-os" }, requestId: "req1", text: "go on" },
    ]);
  });
});

describe("AI Event Center: the bell popover and the right panel block", () => {
  it("serves one web part for both views and reads the bot's events only when Core v5 offers surfaces", async () => {
    const { host, answers, state, posts } = fakeHost();
    answers.eventCenter = (input) => ({ ok: true, value: CENTER((input as { id: string }).id) });
    const exclusives = new V5Exclusives(host);
    for (const id of [EVENTS_BELL, EVENTS_PANEL]) {
      const panel = exclusives.panel(V5_EVENTS, id);
      expect(panel?.ok && (panel.result as { source: string }).source).toMatch(/export function activate\(ccb\)/);
    }
    const page = resultOf(await exclusives.call(V5_EVENTS, "center", { botId: "p1" }));
    expect(page).toMatchObject({ available: true, page: { projectId: "p1", pending: [{ id: "dec1" }] } });
    state.surfaces = false;
    expect(resultOf(await exclusives.call(V5_EVENTS, "center", { botId: "p1" }))).toMatchObject({ available: false, reason: expect.stringMatching(/surfaces/) });
    expect(posts.filter((post) => post.type === "eventCenter")).toHaveLength(1);
    expect(await exclusives.call(V5_EVENTS, "center", { botId: "__proto__" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await exclusives.call(V5_EVENTS, "center", { botId: "p1", extra: 1 })).toMatchObject({ ok: false, error: { code: "bad_request" } });
  });

  it("an answer that is not Core v5's Event Center page is refused, not passed to the frame", async () => {
    const { host, answers } = fakeHost();
    answers.eventCenter = () => ({ ok: true, value: { ...CENTER("p1"), entries: [{ junk: true }] } });
    expect(await new V5Exclusives(host).call(V5_EVENTS, "center", { botId: "p1" })).toMatchObject({ ok: false, error: { code: "internal" } });
  });

  it("a double tap on a decision sends it once (CS-11); a decision taken meanwhile comes back as Core v5's conflict", async () => {
    const { host, answers, hold, posts } = fakeHost();
    let release!: () => void;
    hold.eventResolve = new Promise<void>((done) => { release = done; });
    answers.eventResolve = () => ({ ok: true, value: { id: "dec1", status: "approved" } });
    const exclusives = new V5Exclusives(host);
    const params = { botId: "p1", decisionId: "dec1", optionId: "go", expectedVersion: 4 };
    const first = exclusives.call(V5_EVENTS, "resolve", params);
    await settle();
    expect(await exclusives.call(V5_EVENTS, "resolve", params)).toMatchObject({ ok: false, error: { code: "conflict" } });
    release();
    expect(resultOf(await first)).toEqual({ decision: { id: "dec1", status: "approved" } });
    expect(posts.filter((post) => post.type === "eventResolve")).toEqual([
      { type: "eventResolve", id: "p1", decisionId: "dec1", optionId: "go", expectedVersion: 4, requestId: "req1" },
    ]);
    delete hold.eventResolve;
    answers.eventResolve = () => ({ ok: false, status: 409 });
    expect(await exclusives.call(V5_EVENTS, "resolve", params)).toMatchObject({ ok: false, error: { code: "conflict" } });
  });
});

describe("Three-tier hot update: Reload Plugins, Reload UI, Restart Local Core", () => {
  it("reloads the plugins from the palette command and keeps what Core v5 refused for the Settings page", async () => {
    const { host, state } = fakeHost();
    const exclusives = new V5Exclusives(host, () => 5_000);
    const answer = await exclusives.command(UPDATE_COMMANDS.reloadPlugins);
    expect(answer).toEqual({ ok: true, result: { result: { rejected: ["bad.plugin"] } } });
    expect(state.reloads).toBe(1);
    expect(resultOf(await exclusives.call(V5_UPDATES, "status", {}))).toEqual({
      canReloadUi: false, canRestartCore: false, restartNote: "no local core", lastReload: { at: 5_000, rejected: ["bad.plugin"] },
    });
    expect(await exclusives.command("botling.note.open")).toBeNull();
    expect(await exclusives.command(`${V5_UPDATES}.nope`)).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("refuses Reload UI and Restart Local Core where they cannot run, and runs one restart for a double press (CS-11)", async () => {
    const refused = new V5Exclusives(fakeHost().host);
    expect(await refused.command(UPDATE_COMMANDS.reloadUi)).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(await refused.command(UPDATE_COMMANDS.restartCore)).toMatchObject({ ok: false, error: { code: "forbidden", message: expect.stringMatching(/no local core/) } });

    let restarts = 0;
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    let reloads = 0;
    const exclusives = new V5Exclusives(fakeHost({
      restartCore: () => async () => { restarts += 1; await gate; },
      reloadUi: async () => { reloads += 1; return true; },
    }).host);
    const first = exclusives.command(UPDATE_COMMANDS.restartCore);
    const second = exclusives.command(UPDATE_COMMANDS.restartCore);
    await settle();
    release();
    expect(await first).toEqual({ ok: true, result: { result: { restarted: true } } });
    expect(await second).toEqual({ ok: true, result: { result: { restarted: true } } });
    expect(restarts).toBe(1);
    expect(await exclusives.command(UPDATE_COMMANDS.reloadUi)).toEqual({ ok: true, result: { result: { reloaded: true } } });
    expect(reloads).toBe(1);
  });
});

describe("the virtual plugins' web parts", () => {
  it("are ES modules that export activate(ccb), hold no innerHTML, and register the view they are served for", () => {
    const sources = [eventCenterSource([EVENTS_BELL, EVENTS_PANEL]), surfaceSource("s.research-os", "research-os"), updatesSource(UPDATES_PAGE), machinesSource(MACHINES_BLOCK)];
    for (const source of sources) {
      expect(source).toMatch(/export function activate\(ccb\)/);
      expect(source).not.toMatch(/innerHTML/);
      expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    }
    expect(sources[1]).toContain("const PANEL = \"s.research-os\", SURFACE = \"research-os\";");
    // A `cond && h(...)` child that is false or null is left out, never drawn as the text "null" (the top level too).
    for (const source of sources) expect(source).toContain("body.replaceChildren(...kids.filter(present));");
  });
});

// ---------------------------------------------------------------------------------------------
// Through V5CoreClient: the snapshot's plugin list, the frames' `via`, switching machines, restarting the core.

const MAIN: PilotProject = { id: "main", name: "Main", role: "main" };
const P1: PilotProject = { id: "p1", name: "Alpha", role: "project", cwd: "/work/alpha", permissionMode: "ask" };
const GPU_PROJECT: PilotProject = { id: "trainer", name: "Trainer", role: "project", cwd: "/srv/trainer", permissionMode: "ask" };
const snapshotOf = (project: PilotProject): PilotSnapshot => ({
  project, messages: [], nextBefore: null, workers: [], approvals: [], coordinator: { halted: false, recent: [] }, halted: false, permissions: { reply: true, approve: true },
});

function clientSetup(machines: Record<string, PilotProject[]> = { local: [MAIN, P1], gpu: [GPU_PROJECT] }) {
  const rows: MachineRow[] = [{ id: "local", label: "本機", online: true, removable: false }, { id: "gpu", label: "GPU box", online: false, removable: true }];
  const core = { active: "local", posts: [] as { machine: string; input: PilotInput }[], restarts: 0, emit: (_event: V5Event) => undefined as void,
    /** Posts of this type to this machine wait for `wait` (an answer of the old machine that lands late). */
    hold: null as { type: PilotInput["type"]; machine: string; wait: Promise<void> } | null,
    routines: {} as Record<string, unknown[]>,
  };
  const envelopes: Envelope[] = [];
  const clock = new FakeClock();
  let epochs = 0;
  let ids = 0;
  const connection = (emit: (event: V5Event) => void): V5Connection => {
    core.emit = emit;
    return {
      connect: () => undefined,
      post: async (input) => {
        const machine = core.active;
        core.posts.push({ machine, input });
        const held = core.hold;
        if (held && held.type === input.type && held.machine === machine) await held.wait;
        const projects = machines[machine]!;
        if (input.type === "bots") return { ok: true, value: projects };
        if (input.type === "snapshot") {
          const project = projects.find((one) => one.id === input.id);
          return project ? { ok: true, value: snapshotOf(project) } : { ok: false, status: 404 };
        }
        if (input.type === "plugins") return { ok: true, value: [] };
        if (input.type === "routineList") return { ok: true, value: { routines: core.routines[machine] ?? [], nextBefore: null } };
        if (input.type === "reloadPlugins") return { ok: true, value: { rejected: [] } };
        return { ok: true, value: null };
      },
      upload: async () => ({ ok: false, status: 503 }),
      download: async () => ({ ok: false, status: 503 }),
      close: async () => undefined,
      machines: () => ({ machines: rows, active: core.active }),
      use: (machineId) => {
        if (!rows.some((row) => row.id === machineId)) throw new Refused("not_found", "no such machine");
        core.active = machineId;
      },
      restartCore: () => (core.active === "local" ? async () => { core.restarts += 1; } : "another machine"),
    };
  };
  const client = new V5CoreClient({
    onEvent: (one) => envelopes.push(one), audit: () => undefined, connection, store: new LocalStore(null, "en"),
    clock, newEpoch: () => `epoch-${++epochs}`, newId: () => `id${++ids}`, virtualPlugins: true, mergeMs: 0,
  });
  const ask = async (cmd: Command, via?: RequestVia) => {
    const response = await client.request(cmd, undefined, via);
    expect(ResponseEnvelope.safeParse(response).success).toBe(true);
    return response;
  };
  const events = () => envelopes.map((one) => one.event);
  return { client, core, clock, envelopes, events, ask };
}

describe("V5CoreClient: the virtual plugins on the real v3 window", () => {
  it("resyncs the renderer if the first snapshot timed out before Core became ready", async () => {
    const t = clientSetup();
    t.client.start();
    const first = t.ask({ type: "chat.snapshot" });
    t.clock.advance(15_001);
    expect(await first).toMatchObject({ ok: false, error: { code: "core_unavailable" } });

    t.core.emit({ type: "ready" });
    expect(t.events()).toContainEqual({ type: "core.swap", phase: null });
    expect(await t.ask({ type: "chat.snapshot" })).toMatchObject({ ok: true, result: { bots: [
      expect.objectContaining({ id: "main" }), expect.objectContaining({ id: "p1" }),
    ] } });
    await t.client.stop();
  });

  it("resyncs the renderer with a startup refusal that arrives after the first snapshot timed out", async () => {
    const t = clientSetup();
    t.client.start();
    const first = t.ask({ type: "chat.snapshot" });
    t.clock.advance(15_001);
    expect(await first).toMatchObject({ ok: false });
    const reason = "Core v5 startup failed: State socket is already in use";
    t.core.emit({ type: "offline", reason });
    expect(t.events()).toContainEqual({ type: "core.swap", phase: null });
    expect(await t.ask({ type: "chat.snapshot" })).toMatchObject({
      ok: false, error: { code: "core_unavailable", message: reason },
    });
    await t.client.stop();
  });

  it("the snapshot's plugin list carries the virtual rows; only their own frames may act in their names (via)", async () => {
    const t = clientSetup();
    t.client.start();
    t.core.emit({ type: "ready" });
    await settle();
    const snapshot = await t.ask({ type: "chat.snapshot" });
    if (!snapshot.ok) throw new Error(snapshot.error.message);
    const view = PluginsView.parse((snapshot.result as { plugins: unknown }).plugins);
    expect(view.plugins.map((row) => row.name)).toEqual(VIRTUAL_NAMES);
    expect(view.quickSettings?.[0]?.plugin).toBe(V5_MACHINES);

    const listed = await t.ask({ type: "plugins.call", name: V5_MACHINES, method: "list", params: {}, from: "frame" }, { plugin: V5_MACHINES });
    expect(listed).toMatchObject({ ok: true, result: { result: { active: "local" } } });
    const panel = await t.ask({ type: "plugins.panel", name: V5_UPDATES, panel: UPDATES_PAGE }, { plugin: V5_UPDATES });
    expect(panel).toMatchObject({ ok: true, result: { title: "Hot Update", settings: {} } });
    // Another plugin's name, another plugin's frame, another plugin's command: refused before anything runs.
    expect(await t.ask({ type: "plugins.call", name: V5_EVENTS, method: "center", params: { botId: "p1" }, from: "frame" }, { plugin: V5_MACHINES }))
      .toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(await t.ask({ type: "plugins.call", name: "botling.note", method: "x", params: {}, from: "frame" }, { plugin: "botling.note" }))
      .toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(await t.ask({ type: "plugins.command", id: UPDATE_COMMANDS.reloadPlugins, from: "frame", name: V5_MACHINES }, { plugin: V5_MACHINES }))
      .toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(await t.ask({ type: "chat.snapshot", botId: "p1" }, { plugin: V5_EVENTS })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(ownRequest({ type: "plugins.command", id: UPDATE_COMMANDS.reloadUi, from: "frame", name: V5_UPDATES }, { plugin: V5_UPDATES })).toBe(true);
    expect(ownRequest({ type: "plugins.command", id: UPDATE_COMMANDS.reloadUi, from: "frame" }, { plugin: V5_UPDATES })).toBe(false);
    // A non-virtual plugin's panel or call still answers "not wired", as before Phase 3.
    expect(await t.ask({ type: "plugins.panel", name: "botling.note", panel: "tab" })).toMatchObject({ ok: false, error: { code: "forbidden" } });
  });

  it("switching machines: a new epoch, the new machine's bots with `machine`, nothing of the old one (and a late read dropped)", async () => {
    const t = clientSetup();
    t.client.start();
    t.core.emit({ type: "ready" });
    await settle();
    const first = await t.ask({ type: "chat.snapshot" });
    expect(first.ok && (first.result as { bots: BotView[] }).bots.map((bot) => bot.id)).toEqual(["main", "p1"]);

    // A snapshot of the local machine is still on its way when the machine changes.
    let release!: () => void;
    t.core.hold = { type: "snapshot", machine: "local", wait: new Promise<void>((done) => { release = done; }) };
    t.core.emit({ type: "changed", projectIds: ["p1"] });
    t.clock.advance(0);
    await settle();
    expect(t.core.posts.filter((post) => post.input.type === "snapshot" && post.input.id === "p1").length).toBeGreaterThan(1);
    const used = await t.ask({ type: "plugins.call", name: V5_MACHINES, method: "use", params: { id: "gpu" }, from: "frame" }, { plugin: V5_MACHINES });
    expect(used).toMatchObject({ ok: true, result: { result: { active: "gpu" } } });
    const swap = t.envelopes.at(-1)!;
    expect(swap.event).toEqual({ type: "core.swap", phase: null });
    expect(swap.epoch).toBe("epoch-2");
    t.core.hold = null;
    release();
    await settle();

    t.core.emit({ type: "ready" });
    await settle();
    const second = await t.ask({ type: "chat.snapshot" });
    if (!second.ok) throw new Error(second.error.message);
    const result = second.result as { epoch: string; bots: unknown[] };
    expect(result.epoch).toBe("epoch-2");
    const bots = result.bots.map((bot) => BotView.parse(bot));
    expect(bots.map((bot) => [bot.id, bot.machine])).toEqual([["trainer", { id: "gpu", label: "GPU box", online: true }]]);
    for (const one of t.envelopes) expect(EventEnvelope.safeParse(one).success).toBe(true);
    // The gpu machine's offline notice reaches its rows.
    t.core.emit({ type: "offline" });
    await settle();
    const updated = t.events().filter((event): event is Extract<Event, { type: "bot.updated" }> => event.type === "bot.updated").at(-1);
    expect(updated?.bot.machine).toEqual({ id: "gpu", label: "GPU box", online: false });
    // An unknown machine is refused and the machine on screen stays.
    expect(await t.ask({ type: "plugins.call", name: V5_MACHINES, method: "use", params: { id: "nope" }, from: "frame" }, { plugin: V5_MACHINES }))
      .toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(t.core.active).toBe("gpu");
    // Restart Local Core is not offered while another machine is on screen.
    expect(await t.ask({ type: "plugins.command", id: UPDATE_COMMANDS.restartCore })).toMatchObject({ ok: false, error: { code: "forbidden", message: expect.stringMatching(/another machine/) } });
  });

  const useGpu = (t: ReturnType<typeof clientSetup>) =>
    t.ask({ type: "plugins.call", name: V5_MACHINES, method: "use", params: { id: "gpu" }, from: "frame" }, { plugin: V5_MACHINES });

  it("a routines read of the old machine that lands after the switch tells nothing, even to a bot of the same id (CS-02)", async () => {
    const t = clientSetup({ local: [MAIN, P1], gpu: [{ ...P1, name: "Alpha on gpu", cwd: "/srv/alpha" }] });
    const daily = { id: "r1", task: "Daily digest", kind: "recurring", status: "active", at: null, cron: "0 9 * * *", timezone: "UTC", lastDue: 1_700_000_000_000 };
    t.core.routines.local = [daily];
    t.client.start();
    t.core.emit({ type: "ready" });
    await settle();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    expect(await t.ask({ type: "routines.list", botId: "p1" })).toMatchObject({ ok: true, result: { error: null } });

    // The local p1 changed: its routines are read again, and that read is still on its way when the machine changes.
    let release!: () => void;
    t.core.hold = { type: "routineList", machine: "local", wait: new Promise<void>((done) => { release = done; }) };
    t.core.routines.local = [{ ...daily, task: "Daily digest, changed on the old machine" }];
    t.core.emit({ type: "changed", projectIds: ["p1"] });
    t.clock.advance(0);
    await settle();
    expect(t.core.posts.filter((post) => post.input.type === "routineList").map((post) => post.machine)).toEqual(["local", "local"]);
    expect(await useGpu(t)).toMatchObject({ ok: true });
    t.core.emit({ type: "ready" });
    await settle();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    const told = t.envelopes.length;
    release();
    await settle();
    expect(t.events().slice(told).filter((event) => event.type === "routines.updated")).toEqual([]);
  });

  it("a first load of the old machine that ends after the switch tells no rows (CS-02)", async () => {
    const t = clientSetup();
    let release!: () => void;
    t.core.hold = { type: "snapshot", machine: "local", wait: new Promise<void>((done) => { release = done; }) };
    t.client.start();
    t.core.emit({ type: "ready" });
    await settle();
    expect(t.core.posts.filter((post) => post.input.type === "snapshot").map((post) => post.input)).toEqual([
      { type: "snapshot", id: "main" }, { type: "snapshot", id: "p1" },
    ]);
    expect(await useGpu(t)).toMatchObject({ ok: true });
    t.core.emit({ type: "ready" });
    await settle();
    const snapshot = await t.ask({ type: "chat.snapshot" });
    expect(snapshot.ok && (snapshot.result as { bots: BotView[] }).bots.map((bot) => bot.id)).toEqual(["trainer"]);
    const told = t.envelopes.length;
    release();
    await settle();
    expect(t.events().slice(told)).toEqual([]);
  });

  it("Restart Local Core shows v3's core.swap line while it runs; Reload Plugins posts Core v5's reload", async () => {
    const t = clientSetup();
    t.client.start();
    t.core.emit({ type: "ready" });
    await settle();
    await t.ask({ type: "chat.snapshot" });
    const restarted = await t.ask({ type: "plugins.command", id: UPDATE_COMMANDS.restartCore });
    expect(restarted).toMatchObject({ ok: true, result: { result: { restarted: true } } });
    expect(t.core.restarts).toBe(1);
    expect(t.events().filter((event) => event.type === "core.swap")).toEqual([{ type: "core.swap", phase: "updating" }, { type: "core.swap", phase: null }]);
    const reloaded = await t.ask({ type: "plugins.command", id: UPDATE_COMMANDS.reloadPlugins });
    expect(reloaded).toMatchObject({ ok: true, result: { result: { rejected: [] } } });
    expect(t.core.posts.map((post) => post.input.type)).toContain("reloadPlugins");
    for (const one of t.envelopes) expect(EventEnvelope.safeParse(one).success).toBe(true);
  });
});

describe("pilotConnections.disconnect: a removed machine's SSH tunnel goes with it", () => {
  it("closes that machine's client and tunnel; connecting it again opens a new one, and the old one tells nothing more", async () => {
    const opened: string[] = [];
    const closed: string[] = [];
    const stopped: string[] = [];
    const listeners = new Map<string, (event: PilotEvent) => void>();
    const told: PilotMachineEvent[] = [];
    const pool = pilotConnections((id) => {
      const name = `${id}#${opened.filter((one) => one.startsWith(`${id}#`)).length + 1}`;
      opened.push(name);
      return {
        client: {
          post: async () => ({ ok: true, value: [] }),
          asset: async () => ({ ok: true, bytes: Buffer.alloc(0) }),
          attachment: async () => ({ ok: true, bytes: Buffer.alloc(0) }),
          html: async () => ({ ok: true, bytes: Buffer.alloc(0) }),
          subscribe: (emit: (event: PilotEvent) => void) => { listeners.set(name, emit); },
          close: () => { closed.push(name); },
        },
        stop: async () => { stopped.push(name); },
      };
    }, (event) => told.push(event));
    pool.connect("local");
    pool.connect("gpu");
    await settle();
    listeners.get("gpu#1")!({ type: "ready" });
    expect(told).toEqual([{ type: "ready", machineId: "gpu" }]);

    await pool.disconnect("gpu");
    expect([closed, stopped]).toEqual([["gpu#1"], ["gpu#1"]]);
    expect(pool.get("gpu")).toBeUndefined();
    listeners.get("gpu#1")!({ type: "offline" });
    expect(told).toHaveLength(1);
    // The local machine's sidecar is the window's own: it is closed with the pool, not here. An unknown machine is a no-op.
    await pool.disconnect("local");
    await pool.disconnect("nope");
    expect(pool.get("local")).toBeDefined();

    pool.connect("gpu");
    await settle();
    expect(opened).toEqual(["local#1", "gpu#1", "gpu#2"]);
    await pool.close();
    expect(closed).toEqual(["gpu#1", "local#1", "gpu#2"]);
  });
});

describe("machinesFile: adding and removing SSH machines in machines.json", () => {
  const good = { id: "gpu", label: "GPU box", host: "me@gpu.lan", port: "2222", socket: "/home/me/.botling/state/botling.sock" };

  it("writes a machine the loader then reads with its SSH target, and removes it again", () => {
    const profile = tempDir();
    const file = machinesFile(profile);
    file.add(good);
    expect(file.rows()).toEqual([{ id: "gpu", label: "GPU box", host: "me@gpu.lan", port: "2222", socket: good.socket }]);
    const { registry } = loadPilotMachines(profile, {});
    expect(registry.get("gpu")).toMatchObject({ id: "gpu", label: "GPU box", target: { host: "me@gpu.lan", port: "2222", socket: good.socket } });
    file.remove("gpu");
    expect(file.rows()).toEqual([]);
    expect(loadPilotMachines(profile, {}).registry.has("gpu")).toBe(false);
  });

  it("refuses what the loader would refuse (so one bad row never empties the file), reserved ids and duplicates", () => {
    const profile = tempDir();
    const file = machinesFile(profile);
    file.add(good);
    const before = readFileSync(join(profile, "machines.json"), "utf8");
    const refusals: [Partial<typeof good>, string][] = [
      [{ id: "x1", host: "-oProxyCommand=touch /tmp/p" }, "bad_request"],
      [{ id: "x2", socket: "/home/me/other.sock" }, "bad_request"],
      [{ id: "x3", socket: "/home/me/../etc/botling.sock" }, "bad_request"],
      [{ id: "x4", port: "70000" }, "bad_request"],
      [{ id: "x5", label: "two\nlines" }, "bad_request"],
      [{ id: "local" }, "bad_request"],
      [{ id: "ssh-env" }, "bad_request"],
      [{ id: "../x" }, "bad_request"],
      [{ id: "gpu" }, "conflict"],
    ];
    for (const [change, code] of refusals) {
      let caught: unknown;
      try { file.add({ ...good, ...change }); } catch (error) { caught = error; }
      expect(caught, JSON.stringify(change)).toBeInstanceOf(Refused);
      expect((caught as Refused).code, JSON.stringify(change)).toBe(code);
    }
    expect(readFileSync(join(profile, "machines.json"), "utf8")).toBe(before);
    expect(() => file.remove("nope")).toThrow(Refused);
    expect(() => file.remove("__proto__")).toThrow(Refused);
  });

  it("holds at most 32 machines, as the loader does", () => {
    const profile = tempDir();
    writeFileSync(join(profile, "machines.json"), JSON.stringify(Array.from({ length: 32 }, (_, index) => ({ ...good, id: `m${index}` }))));
    expect(loadPilotMachines(profile, {}).registry.size).toBe(33);
    let caught: unknown;
    try { machinesFile(profile).add({ ...good, id: "one-more" }); } catch (error) { caught = error; }
    expect((caught as Refused).code).toBe("bad_request");
  });
});
