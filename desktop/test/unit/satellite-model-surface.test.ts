// R13 · the model surface of `host` (design P phase 1): app_handoff's `host` parameter and app_list_models' `places`
// exist only for a head that may name a host now (a Claude head, botlingd's source, the experimental switch on), never
// for a worker; the places listed are exactly those `place()` accepts; the receipt names the place; and adding,
// removing or renaming a satellite or folder changes neither a head's prompt hash nor the Codex tool inventory (CS-18,
// CS-20). Each guard below fails when its check is removed.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bot } from "../../src/core/bot";
import { RoutedWorkerTools } from "../../src/core/bot/routed-tools";
import { appTools, HOST_DESCRIPTION, hostDescription, PLACES_DESCRIPTION, workerAppTools, type AppToolProvider, type McpTool } from "../../src/core/app-tools/registry";
import { CLAUDE_APP_TOOLS, CLAUDE_WORKER_TOOLS } from "../../src/core/agent/claude-worker-launch";
import { MANAGED_TOOL_SIGNATURE, MANAGED_TOOLS, managedSignature } from "../../src/core/agent/codex-types";
import { AGY_APP_TOOLS } from "../../src/core/agent/agy-mcp";
import { HEAD_HANDOFF, WorkerCore, type CoordinatorPort, type WorkerLedgerRecord, type WorkerReport, type WorkerStore } from "../../src/core/worker-core";
import { PLACES_MAX, Satellites, satelliteAdapterFor, type SatelliteWorkersSource } from "../../src/core/worker-core/satellite";
import { botPrompts } from "../../src/core/prompts";
import { mainProfile } from "../../src/core/store/workspace";
import { NO_OFFERS, type PeerLink, type PeerLinkStatus } from "../../src/server/satellites/link";
import type { Satellite } from "../../src/server/satellites/registry";
import { SatelliteWorkersBridge, type SatelliteWorkersParts } from "../../src/server/satellites/workers-source";
import { tempDir } from "../helpers";

const PROVIDERS: AppToolProvider[] = ["claude", "codex", "agy"];
type Folder = { id: string; label: string; path: string };

/** The loaded satellites as the bridge reads them: registry rows, each one's live link and its welcome's folders. */
class FakeSatellites implements SatelliteWorkersParts {
  satellites: Satellite[] = [];
  folders = new Map<string, Folder[]>();
  live = new Set<string>();
  engines: ("claude" | "codex" | "agy")[] = ["claude"];
  add(id: string, name: string, folders: Folder[], over: Partial<Satellite> = {}): void {
    this.satellites.push({ id, alias: id, name, folders: [], bundle: "b", state: "ready", addedAt: 1, setupAt: 2, removedAt: null, ...over } as Satellite);
    this.folders.set(id, folders);
    this.live.add(id);
  }
  readonly registry = {
    resolve: (id: string) => this.satellites.find((s) => s.id === id) ?? null,
    list: () => [...this.satellites],
  };
  readonly links = {
    get: (id: string) => {
      if (!this.satellites.some((s) => s.id === id)) return undefined;
      return {
        status: (): PeerLinkStatus => ({
          satelliteId: id, linkedAt: 1, bundle: "b",
          state: this.live.has(id) ? { kind: "live", since: 1 } : { kind: "waiting", until: 2, error: "down" },
          offers: { ...NO_OFFERS, folders: this.folders.get(id) ?? [], engines: [...this.engines] },
        }),
        request: () => new Promise(() => undefined),
      } as unknown as Pick<PeerLink, "status" | "request">;
    },
  };
  readonly setupRuns = { handoffRefusal: () => null };
}

function bridged(parts = new FakeSatellites()) {
  const bridge = new SatelliteWorkersBridge({ serverId: "srv", log: () => undefined });
  bridge.attach(parts);
  return { parts, bridge };
}

const handoff = (tools: readonly McpTool[]) => tools.find((tool) => tool.name === "app_handoff");
const listModels = (tools: readonly McpTool[]) => tools.find((tool) => tool.name === "app_list_models");
const hasHost = (tool: McpTool | undefined) => !!tool && Object.hasOwn((tool.inputSchema.properties ?? {}) as object, "host");

describe("CS-18: host and places reach only a head that may name a host", () => {
  it("switch off (no `satellites` option): no engine's app_handoff has host, no app_list_models names places", () => {
    for (const provider of PROVIDERS) {
      for (const options of [{}, { workflow: true }, { projectWorkflow: true }, { workflow: true, workflowPlanning: true }]) {
        const tools = appTools(provider, options);
        expect(hasHost(handoff(tools)), `${provider} ${JSON.stringify(options)}`).toBe(false);
        expect(JSON.stringify(tools)).not.toContain(PLACES_DESCRIPTION);
        expect(JSON.stringify(tools)).not.toContain(HOST_DESCRIPTION);
      }
    }
    // The tool sets made at load (what every head gets with the switch off) have neither.
    for (const tools of [CLAUDE_APP_TOOLS, AGY_APP_TOOLS, MANAGED_TOOLS as unknown as McpTool[]]) {
      expect(hasHost(handoff(tools))).toBe(false);
      expect(listModels(tools)!.description).not.toContain(PLACES_DESCRIPTION);
    }
  });

  it("on: the head's app_handoff has host (the guard description) and app_list_models the places sentence; off again, both go", () => {
    for (const provider of PROVIDERS) {
      const tools = appTools(provider, { satellites: true });
      expect(handoff(tools)!.inputSchema.properties).toMatchObject({ host: { type: "string", maxLength: 200, description: hostDescription(provider) } });
      expect(listModels(tools)!.description.endsWith(` ${PLACES_DESCRIPTION}`)).toBe(true);
      // Nothing else changes: with host dropped, the tool is the switch-off one byte for byte.
      const off = appTools(provider);
      const { host: _host, ...rest } = handoff(tools)!.inputSchema.properties as Record<string, unknown>;
      expect(rest).toEqual(handoff(off)!.inputSchema.properties);
    }
  });

  it("review R13: each form's host description names only parameters that form has (CS-18)", () => {
    const refused = ["isolated_git", "role", "subagent_type", "artifact"]; // R12 NOT_WITH_HOST
    for (const provider of PROVIDERS) {
      const properties = handoff(appTools(provider, { satellites: true }))!.inputSchema.properties as Record<string, unknown>;
      const description = hostDescription(provider);
      for (const name of refused) expect(description.includes(name), `${provider} ${name}`).toBe(Object.hasOwn(properties, name));
    }
  });

  it("on: workers' inventories still lack host (and app_handoff) on every engine", () => {
    for (const provider of PROVIDERS) {
      const tools = workerAppTools(provider);
      expect(handoff(tools)).toBeUndefined();
      expect(JSON.stringify(tools)).not.toContain(HOST_DESCRIPTION);
      expect(JSON.stringify(tools)).not.toContain(PLACES_DESCRIPTION);
    }
    expect(JSON.stringify(CLAUDE_WORKER_TOOLS)).not.toContain(HOST_DESCRIPTION);
  });

  it("a workflow planning turn (no app_handoff) never gets the places sentence", () => {
    const planning = appTools("claude", { workflow: true, workflowPlanning: true });
    expect(handoff(planning)).toBeUndefined();
    expect(listModels(planning)!.description).not.toContain(PLACES_DESCRIPTION);
  });

  it("handoffOn: only a Claude head with botlingd's source and the switch on (Codex and agy heads have no adapter yet)", () => {
    const { bridge } = bridged();
    const on = { satelliteWorkers: bridge as SatelliteWorkersSource, satellitesEnabled: () => true };
    expect(Satellites.handoffOn("claude", on)).toBe(true);
    expect(Satellites.handoffOn("codex", on)).toBe(false);
    expect(Satellites.handoffOn("agy", on)).toBe(false);
    expect(Satellites.handoffOn("claude", { ...on, satellitesEnabled: () => false })).toBe(false);
    expect(Satellites.handoffOn("claude", { satellitesEnabled: () => true })).toBe(false);
    expect(Satellites.handoffOn("claude", { satelliteWorkers: bridge })).toBe(false);
    // The adapter follows the same rule: the param never names an ability the bot's core lacks.
    const bot = { id: "b", profile: { name: "B" }, log: () => undefined };
    expect(satelliteAdapterFor("claude", { ...bot, options: on }).adapters).toHaveLength(1);
    expect(satelliteAdapterFor("codex", { ...bot, options: on }).adapters).toHaveLength(0);
    expect(satelliteAdapterFor("claude", { ...bot, options: { ...on, satellitesEnabled: () => false } }).adapters).toHaveLength(0);
  });

  it("review R13: takesHost only for a core a satellite adapter was bound to (one made with the switch off has none)", () => {
    const { bridge } = bridged();
    let switchOn = false;
    const options = { satelliteWorkers: bridge as SatelliteWorkersSource, satellitesEnabled: () => switchOn };
    const bot = { id: "b", profile: { name: "B" }, log: () => undefined, options };
    const coreOf = () => {
      const made = satelliteAdapterFor("claude", bot);
      // Off: no adapter, so a stand-in core (bind does nothing); on: the adapter binds to a real core.
      if (!made.adapters.length) { const core = { all: () => [] }; made.bind(core as never); return core; }
      const core = new WorkerCore({
        store: new MemoryStore(), port: new FakePort(), sink: { item: () => undefined }, adapters: [...made.adapters],
        ownerSessionId: () => "coord", log: () => undefined,
      });
      made.bind(core);
      return core;
    };
    const madeOff = coreOf();
    switchOn = true;
    // The switch is on now, but the core made while it was off has no adapter: its head gets no host.
    expect(Satellites.handoffOn("claude", options)).toBe(true);
    expect(Satellites.takesHost(madeOff)).toBe(false);
    expect(Satellites.takesHost(coreOf())).toBe(true);
    expect(Satellites.takesHost(null)).toBe(false);
  });
});

describe("places: what place() accepts now, from the same source", () => {
  it("lists each live, set-up satellite's offered folders, each accepted by place() for that very folder", () => {
    const { parts, bridge } = bridged();
    parts.add("s1", "box", [{ id: "f1", label: "repo", path: "/srv/repo" }, { id: "f2", label: "data", path: "/srv/data" }]);
    parts.engines = ["claude", "codex"];
    const places = bridge.places();
    expect(places).toEqual([
      { place: "box/repo", path: "/srv/repo", engines: ["claude", "codex"] },
      { place: "box/data", path: "/srv/data", engines: ["claude", "codex"] },
    ]);
    for (const { place } of places) expect(bridge.place(place)).not.toHaveProperty("error");
  });

  it("leaves out what place() refuses: not live, not set up, damaged, removed, a duplicate name or label", () => {
    const { parts, bridge } = bridged();
    parts.add("s1", "down", [{ id: "f1", label: "repo", path: "/a" }]);
    parts.live.delete("s1");
    parts.add("s2", "new", [{ id: "f1", label: "repo", path: "/b" }], { state: "setup" });
    parts.add("s3", "bad", [{ id: "f1", label: "repo", path: "/c" }], { corrupt: true });
    parts.add("s4", "gone", [{ id: "f1", label: "repo", path: "/d" }], { state: "gone" });
    parts.add("s5", "twin", [{ id: "f1", label: "repo", path: "/e" }]);
    parts.add("s6", "twin", [{ id: "f1", label: "repo", path: "/f" }]);
    parts.add("s7", "dup", [{ id: "f1", label: "x", path: "/g" }, { id: "f2", label: "x", path: "/h" }]);
    parts.add("s8", "ok", [{ id: "f1", label: "repo", path: "/i" }]);
    expect(bridge.places().map((p) => p.place)).toEqual(["ok/repo"]);
    for (const refused of ["down/repo", "new/repo", "bad/repo", "gone/repo", "twin/repo", "dup/x"]) {
      expect(bridge.place(refused), refused).toHaveProperty("error");
    }
  });

  it("outside text: a name that is not one clean line is not listed; a path is one clean line, capped", () => {
    const { parts, bridge } = bridged();
    parts.add("s1", "evil\nname", [{ id: "f1", label: "repo", path: "/a" }]);
    parts.add("s2", "box", [{ id: "f1", label: "repo", path: `/x\u0007${"p".repeat(400)}` }]);
    const places = bridge.places();
    expect(places.map((p) => p.place)).toEqual(["box/repo"]);
    expect(places[0]!.path).not.toMatch(/\p{Cc}/u);
    expect(Array.from(places[0]!.path).length).toBeLessThanOrEqual(300);
  });

  it("at most PLACES_MAX, and none before the satellites are loaded", () => {
    expect(new SatelliteWorkersBridge({ serverId: "srv", log: () => undefined }).places()).toEqual([]);
    const { parts, bridge } = bridged();
    for (let i = 0; i < 3; i++) parts.add(`s${i}`, `m${i}`, Array.from({ length: 30 }, (_, j) => ({ id: `f${j}`, label: `l${j}`, path: `/p${j}` })));
    expect(bridge.places()).toHaveLength(PLACES_MAX);
  });

  it("Satellites.places: the list only for a head that may name a host, else no list at all", () => {
    const { parts, bridge } = bridged();
    parts.add("s1", "box", [{ id: "f1", label: "repo", path: "/srv/repo" }]);
    const on = { satelliteWorkers: bridge as SatelliteWorkersSource, satellitesEnabled: () => true };
    expect(Satellites.places("claude", on)).toEqual([{ place: "box/repo", path: "/srv/repo", engines: ["claude"] }]);
    expect(Satellites.places("codex", on)).toBeUndefined();
    expect(Satellites.places("claude", { ...on, satellitesEnabled: () => false })).toBeUndefined();
  });
});

describe("app_list_models result", () => {
  const routed = (engine: "claude" | "codex", options: Record<string, unknown>, offersHost = true) => {
    const host = {
      owner: { profile: {} }, turn: { plugin: false }, shuttingDown: false, engine, headRun: { offersHost },
      options: { ...options, engineModels: async () => ({ status: "ready", models: [{ id: "m1" }] }) },
    };
    return new RoutedWorkerTools(host as never);
  };

  it("gains places (read after the catalog) while the head may name a host; no key otherwise", async () => {
    const { parts, bridge } = bridged();
    parts.add("s1", "box", [{ id: "f1", label: "repo", path: "/srv/repo" }]);
    const on = { satelliteWorkers: bridge, satellitesEnabled: () => true };
    const listed = [{ place: "box/repo", path: "/srv/repo", engines: ["claude"] }];
    expect(await routed("claude", on).models({ engine: "codex" }, "coordinator")).toMatchObject({ engine: "codex", places: listed });
    expect(await routed("claude", { ...on, satellitesEnabled: () => false }).models({ engine: "claude" }, "coordinator")).not.toHaveProperty("places");
    expect(await routed("codex", on).models({ engine: "claude" }, "coordinator")).not.toHaveProperty("places");
    expect(await routed("claude", {}).models({ engine: "claude" }, "coordinator")).not.toHaveProperty("places");
    // Review R13 (CS-18): a head whose app_handoff has no host (a planning turn, one started before the switch) gets none.
    expect(await routed("claude", on, false).models({ engine: "claude" }, "coordinator")).not.toHaveProperty("places");
  });
});

class MemoryStore implements WorkerStore {
  records: WorkerLedgerRecord[] = [];
  load() { return structuredClone(this.records); }
  save(records: readonly WorkerLedgerRecord[]) { this.records = structuredClone([...records]); }
}
class FakePort implements CoordinatorPort {
  readonly ack = "none" as const;
  deliver(_report: WorkerReport, _text: string) { return "taken" as const; }
}

describe("the receipt names the place", () => {
  it("a head's handoff with host returns host; the place is the one place() took", async () => {
    const { parts, bridge } = bridged();
    parts.add("s1", "box", [{ id: "f1", label: "repo", path: "/srv/repo" }]);
    const made = satelliteAdapterFor("claude", {
      id: "b", profile: { name: "B" }, log: () => undefined,
      options: { satelliteWorkers: bridge, satellitesEnabled: () => true, launch: () => ({}) },
    });
    const core = new WorkerCore({
      store: new MemoryStore(), port: new FakePort(), sink: { item: () => undefined }, adapters: [...made.adapters],
      ownerSessionId: () => "coord", log: () => undefined, now: () => 1000, newId: () => "00000000-0000-4000-8000-000000000001",
    });
    made.bind(core);
    const route = core.route({ instructions: "Build it.", host: "box/repo", [HEAD_HANDOFF]: true });
    const receipt = await core.handoff(route.kind, route.args);
    expect(receipt).toMatchObject({ accepted: true, host: "box/repo" });
  });

  it("review R13: the receipt names the place as <machine>/<folder>, one clean line, whatever spacing the model used", async () => {
    const { parts, bridge } = bridged();
    parts.add("s1", "box", [{ id: "f1", label: "repo", path: "/srv/repo" }]);
    const made = satelliteAdapterFor("claude", {
      id: "b", profile: { name: "B" }, log: () => undefined,
      options: { satelliteWorkers: bridge, satellitesEnabled: () => true, launch: () => ({}) },
    });
    const core = new WorkerCore({
      store: new MemoryStore(), port: new FakePort(), sink: { item: () => undefined }, adapters: [...made.adapters],
      ownerSessionId: () => "coord", log: () => undefined, now: () => 1000, newId: () => "00000000-0000-4000-8000-000000000002",
    });
    made.bind(core);
    const route = core.route({ instructions: "Build it.", host: `box \t${" ".repeat(300)}/\t repo`, [HEAD_HANDOFF]: true });
    expect(await core.handoff(route.kind, route.args)).toMatchObject({ accepted: true, host: "box/repo" });
  });
});

describe("adding, removing or renaming a satellite or folder changes no prompt hash and no tool inventory", () => {
  const bots: Bot[] = [];
  afterEach(async () => { for (const b of bots.splice(0)) await b.shutdown({ tidy: false }).catch(() => undefined); });

  function bot(engine: "claude" | "codex" | "agy", source: SatelliteWorkersSource) {
    const folder = tempDir("r13-surface");
    const profile = mainProfile(folder);
    mkdirSync(profile.storeDir, { recursive: true });
    writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine, model: "m", agyModel: "m", heads: { engines: [engine], answerWith: engine, codexModel: "m" } }));
    const b = new Bot({
      profile, deferStartup: true, ledger: { record() {}, forget() {} } as never,
      headConfig: (_p: unknown, c: object) => ({ ...c, command: "/never-spawn", cwd: folder, allowedTools: [] }),
      agyConfig: (_p: unknown, c: object) => ({ ...c, transport: "acp", command: "/never-spawn" }),
      codexConfig: () => ({ command: "/never-spawn", cwd: folder }) as never,
      prompts: (e: never, heads: never) => botPrompts({ profile, engine: e, heads }),
      emit: () => undefined, log: () => undefined, idleMs: 600000, approvalTimeoutMs: 1000, interruptGraceMs: 10, tidyTimeoutMs: 30,
      satelliteWorkers: source, satellitesEnabled: () => true,
    } as never);
    bots.push(b);
    return b;
  }

  it("each head's prompt hash, Claude's head tools and the Codex inventory stamp stay the same", () => {
    const { parts, bridge } = bridged();
    const engines = ["claude", "codex", "agy"] as const;
    const heads = engines.map((engine) => bot(engine, bridge));
    const snapshot = () => ({
      hashes: heads.map((b) => b.promptHash()),
      claude: JSON.stringify(appTools("claude", { satellites: Satellites.handoffOn("claude", { satelliteWorkers: bridge, satellitesEnabled: () => true }) })),
      codex: managedSignature({}),
      places: bridge.places().map((p) => p.place),
    });
    const before = snapshot();
    parts.add("s1", "box", [{ id: "f1", label: "repo", path: "/srv/repo" }]);
    const added = snapshot();
    parts.folders.set("s1", [{ id: "f1", label: "repo", path: "/srv/repo" }, { id: "f2", label: "data", path: "/srv/data" }]);
    const folderAdded = snapshot();
    parts.satellites[0] = { ...parts.satellites[0]!, name: "renamed" };
    const renamed = snapshot();
    parts.satellites = [];
    const removed = snapshot();
    // The surroundings did change (the guard is not vacuous) ...
    expect([before, added, folderAdded, renamed, removed].map((s) => s.places)).toEqual([[], ["box/repo"], ["box/repo", "box/data"], ["renamed/repo", "renamed/data"], []]);
    // ... and nothing a session or a Codex thread is stamped with did.
    for (const now of [added, folderAdded, renamed, removed]) {
      expect(now.hashes).toEqual(before.hashes);
      expect(now.claude).toBe(before.claude);
      expect(now.codex).toBe(before.codex);
    }
    expect(before.codex).toBe(MANAGED_TOOL_SIGNATURE);
  });
});

describe("CS-20: every sentence of the host description is a guard", () => {
  it("names where it runs, what it cannot see, where the chat and report stay, no further handoff, only listed places", () => {
    const sentences = PROVIDERS.flatMap((provider) => hostDescription(provider).split(/(?<=\.) /));
    const guards = [
      /another machine instead of here/, // where it runs (opt-in; default here)
      /exactly one place app_list_models lists.*refused and nothing starts/, // only listed places
      /runs in that folder on that machine and cannot see this machine's files/, // where it runs, what it cannot see
      /This chat stays here: its report comes back to you here/, // the chat stays here
      /cannot start workers of its own/, // no further handoff
      /^Not with (subagent_type or artifact|isolated_git or role)\.$/, // what it never goes with (R12 NOT_WITH_HOST, this form's own)
      /Omit host to run the worker here/, // the default
    ];
    for (const sentence of sentences) expect(guards.some((g) => g.test(sentence)), sentence).toBe(true);
    for (const guard of guards) expect(sentences.some((sentence) => guard.test(sentence)), String(guard)).toBe(true);
    expect(HOST_DESCRIPTION).not.toMatch(/\bmov(e|es|ed|ing)\b/i);
    expect(PLACES_DESCRIPTION).not.toMatch(/\bmov(e|es|ed|ing)\b/i);
    expect(PLACES_DESCRIPTION).toMatch(/only those are accepted/);
  });
});
