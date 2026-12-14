// Card R19 (design P): setup runs as Settings starts them, and the commands Settings uses (`satellites.setup`,
// `satellites.aliases`, `satellites.retry`, `satellites.list`'s runs and statuses). A real server.db in a temp folder,
// the switch in a temp settings.json, and a fake runner the test resolves (no SSH). Each guard of setup-runs.ts has a
// test here that fails when the guard is removed; tests wait on the runner's promises, never on delays (CS-08).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Command, CommandTypeEnum, ContractError, SATELLITE_COMMAND_TYPES } from "../../src/contract";
import { commandScope } from "../../src/protocol/scopes";
import { READ_COMMANDS } from "../../src/main-v3/adapter-types";
import { COMMAND_ROUTES } from "../../src/server/intents";
import { satelliteCommands, type SatelliteSetupOutcome, type SatelliteSetupRunner, type SshSupervisor } from "../../src/server/satellites";
import { NO_OFFERS, type PeerLink } from "../../src/server/satellites/link";
import { SetupError } from "../../src/server/satellites/setup";
import { openServerStore, type Db, type ServerStore } from "../../src/server/store";
import { fake } from "../helpers/typed-fakes";

const dirs: string[] = [];
const stores: ServerStore[] = [];
const readers: Db[] = [];
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const reader of readers.splice(0)) reader.close();
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Deferred<T> { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const BUNDLE = "4.0.0+abc123";

async function setup(options: { runner?: SatelliteSetupRunner | null; aliases?: () => string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botling-setup-runs-"));
  dirs.push(dir);
  const settings = (on: boolean) => writeFileSync(join(dir, "settings.json"), JSON.stringify({ experimentalSatellites: on }));
  settings(true);
  const store = await openServerStore(dir, { compaction: false });
  stores.push(store);
  const reader = store.openReader();
  readers.push(reader);
  const calls: string[] = [];
  let gate = deferred<SatelliteSetupOutcome>();
  let reached = deferred<void>();
  const defaultRunner: SatelliteSetupRunner = async (satellite, onStep) => {
    calls.push(satellite.id);
    onStep("platform");
    onStep("linger");
    reached.resolve();
    return gate.promise;
  };
  const commands = satelliteCommands({
    dataDir: dir, store, reader: () => reader, bundleVersion: () => BUNDLE,
    ...(options.runner === null ? {} : { setupRunner: options.runner ?? defaultRunner }),
    ...(options.aliases ? { aliases: options.aliases } : {}),
  });
  const add = async (alias: string) => ((await commands.run({ type: "satellites.add", alias })) as { satellite: { id: string } }).satellite.id;
  const refusal = async (cmd: Command) => {
    try { await commands.run(cmd); } catch (error) { if (error instanceof ContractError) return `${error.code}: ${error.message}`; throw error; }
    return "applied";
  };
  closers.push(() => commands.supervisors.close());
  // A stored row damaged on disk (an alias ssh.ts would refuse): the registry reads it as `corrupt`.
  const damage = (id: string) => store.submit((tx) => { tx.prepare("UPDATE satellites SET alias = '-oProxyCommand=x' WHERE id = ?").run(id); });
  return {
    commands, calls, settings, add, refusal, damage,
    gate: () => gate, reached: () => reached.promise,
    reset: () => { gate = deferred(); reached = deferred(); },
  };
}

type ListResult = { satellites: Array<{ id: string; state: string; bundle: string | null }>; runs: Array<Record<string, unknown>>; statuses: Array<Record<string, unknown>> };

describe("satellites.setup runs (R19)", () => {
  it("a double press while the first run goes is refused and the runner is called once (L-007, CS-11); ready records the bundle", async () => {
    const t = await setup();
    const id = await t.add("buildbox");
    const first = await t.commands.run({ type: "satellites.setup", satelliteId: id }) as { run: { phase: string; bundle: string } };
    expect(first.run).toMatchObject({ phase: "running", bundle: BUNDLE });
    // The same press again, before the runner has even reached its first await, and once it is waiting.
    expect(await t.refusal({ type: "satellites.setup", satelliteId: id })).toMatch(/^conflict: .*already running/);
    await t.reached();
    expect(await t.refusal({ type: "satellites.setup", satelliteId: id })).toMatch(/^conflict: .*already running/);
    expect(t.calls).toEqual([id]);
    const running = await t.commands.run({ type: "satellites.list" }) as ListResult;
    expect(running.runs).toEqual([expect.objectContaining({ satelliteId: id, phase: "running", step: "linger" })]);
    t.gate().resolve({ outcome: "ready", bundle: BUNDLE });
    await t.commands.setupRuns.settled(id);
    const done = await t.commands.run({ type: "satellites.list" }) as ListResult;
    expect(done.satellites).toEqual([expect.objectContaining({ id, state: "ready", bundle: BUNDLE })]);
    expect(done.runs).toEqual([expect.objectContaining({ phase: "ready", step: null, endedAt: expect.any(Number) })]);
    // Finished: a new run (an upgrade) may start.
    t.reset();
    expect(await t.refusal({ type: "satellites.setup", satelliteId: id })).toBe("applied");
    expect(t.calls).toEqual([id, id]);
    t.gate().resolve({ outcome: "ready", bundle: BUNDLE });
    await t.commands.setupRuns.settled(id);
  });

  it("refuses new handoffs to the satellite while its setup runs, and only then (cross-machine CS-02 hook for R12/R13)", async () => {
    const t = await setup();
    const id = await t.add("buildbox");
    const other = await t.add("gpu");
    expect(t.commands.setupRuns.handoffRefusal(id)).toBeNull();
    await t.commands.run({ type: "satellites.setup", satelliteId: id });
    await t.reached();
    // During the runner's await: refused for this satellite, not for another.
    expect(t.commands.setupRuns.handoffRefusal(id)).toMatch(/being set up or upgraded/);
    expect(t.commands.setupRuns.inProgress(id)).toBe(true);
    expect(t.commands.setupRuns.handoffRefusal(other)).toBeNull();
    t.gate().reject(new SetupError("health", "botlingd on buildbox did not answer"));
    await t.commands.setupRuns.settled(id);
    expect(t.commands.setupRuns.handoffRefusal(id)).toBeNull();
  });

  it("waiting (workers run) keeps the satellite as it was: not recorded as set up", async () => {
    const t = await setup();
    const id = await t.add("buildbox");
    await t.commands.run({ type: "satellites.setup", satelliteId: id });
    t.gate().resolve({ outcome: "waiting", bundle: BUNDLE, workers: 2 });
    await t.commands.setupRuns.settled(id);
    const list = await t.commands.run({ type: "satellites.list" }) as ListResult;
    expect(list.satellites[0]).toMatchObject({ state: "setup", bundle: null });
    expect(list.runs[0]).toMatchObject({ phase: "waiting", workers: 2 });
  });

  it("a satellite removed during its run is not marked set up (recordSetup re-checks, CS-02)", async () => {
    const t = await setup();
    const id = await t.add("buildbox");
    await t.commands.run({ type: "satellites.setup", satelliteId: id });
    await t.reached();
    await t.commands.run({ type: "satellites.remove", satelliteId: id });
    t.gate().resolve({ outcome: "ready", bundle: BUNDLE });
    await t.commands.setupRuns.settled(id);
    expect(t.commands.registry.resolve(id)).toMatchObject({ state: "gone", bundle: null });
    expect(t.commands.setupRuns.views()).toEqual([expect.objectContaining({ phase: "failed" })]);
  });

  it("the switch turned off during the run: not recorded", async () => {
    const t = await setup();
    const id = await t.add("buildbox");
    await t.commands.run({ type: "satellites.setup", satelliteId: id });
    await t.reached();
    t.settings(false);
    t.gate().resolve({ outcome: "ready", bundle: BUNDLE });
    await t.commands.setupRuns.settled(id);
    expect(t.commands.registry.resolve(id)).toMatchObject({ state: "setup", bundle: null });
    expect(t.commands.setupRuns.views()[0]).toMatchObject({ phase: "failed", error: { kind: "forbidden" } });
  });

  it("fails closed before anything runs: no runner, the switch off, an unknown or removed satellite", async () => {
    const none = await setup({ runner: null });
    const id = await none.add("buildbox");
    expect(await none.refusal({ type: "satellites.setup", satelliteId: id })).toMatch(/^conflict: .*not in this build/);
    const t = await setup();
    const box = await t.add("buildbox");
    expect(await t.refusal({ type: "satellites.setup", satelliteId: "nosuch" })).toMatch(/^not_found: /);
    await t.commands.run({ type: "satellites.remove", satelliteId: box });
    expect(await t.refusal({ type: "satellites.setup", satelliteId: box })).toMatch(/^not_found: /);
    const gpu = await t.add("gpu");
    t.settings(false);
    expect(await t.refusal({ type: "satellites.setup", satelliteId: gpu })).toMatch(/^forbidden: /);
    expect(t.calls).toEqual([]);
    expect(t.commands.setupRuns.views()).toEqual([]);
  });

  it("fails closed for a damaged stored record (記錄損壞): refused before the runner, no run kept", async () => {
    const t = await setup();
    const id = await t.add("buildbox");
    await t.damage(id);
    expect(t.commands.registry.resolve(id)).toMatchObject({ corrupt: true });
    expect(await t.refusal({ type: "satellites.setup", satelliteId: id })).toMatch(/^conflict: .*damaged/);
    expect(t.calls).toEqual([]);
    expect(t.commands.setupRuns.views()).toEqual([]);
    expect(t.commands.setupRuns.handoffRefusal(id)).toBeNull();
  });

  it("a linger stop keeps its command verbatim; outside text in errors is one clean line (L-004)", async () => {
    const t = await setup();
    const id = await t.add("buildbox");
    await t.commands.run({ type: "satellites.setup", satelliteId: id });
    t.gate().reject(new SetupError("linger", "Linger is off for ana on buildbox.\n\u001b[31mred", "sudo loginctl enable-linger ana"));
    await t.commands.setupRuns.settled(id);
    const [run] = t.commands.setupRuns.views();
    expect(run!.error).toEqual({ kind: "linger", message: "Linger is off for ana on buildbox.\\u000a\\u001b[31mred", command: "sudo loginctl enable-linger ana" });
    expect(run!.phase).toBe("failed");
  });

  it("a step told after the run ended does not change it", async () => {
    let late: ((step: "health") => void) | undefined;
    const t = await setup({ runner: async (_satellite, onStep) => { late = onStep; throw new SetupError("service", "systemctl failed"); } });
    const id = await t.add("buildbox");
    await t.commands.run({ type: "satellites.setup", satelliteId: id });
    await t.commands.setupRuns.settled(id);
    late!("health");
    expect(t.commands.setupRuns.views()[0]).toMatchObject({ phase: "failed", step: null, error: { kind: "service" } });
  });
});

describe("satellites.aliases, satellites.retry, statuses (R19)", () => {
  it("aliases: only names ssh.ts would take", async () => {
    const t = await setup({ aliases: () => ["buildbox", "-oProxyCommand=sh", "gpu.lan", "a b", "*"] });
    expect(await t.commands.run({ type: "satellites.aliases" })).toEqual({ aliases: ["buildbox", "gpu.lan"] });
  });

  it("aliases: the ssh config is not read while the switch is off (CS-12)", async () => {
    let read = 0;
    const t = await setup({ aliases: () => { read += 1; return ["buildbox"]; } });
    t.settings(false);
    expect(await t.refusal({ type: "satellites.aliases" })).toMatch(/^forbidden: /);
    expect(read).toBe(0);
  });

  it("retry fails closed: the switch off or a damaged record retries nothing (CS-12)", async () => {
    const t = await setup();
    const id = await t.add("buildbox");
    const retried: string[] = [];
    t.commands.supervisors.ensure(id, () => fake<SshSupervisor>({ retry: async () => { retried.push("ssh"); }, stop: async () => true, wake: async () => undefined }));
    t.settings(false);
    expect(await t.refusal({ type: "satellites.retry", satelliteId: id })).toMatch(/^forbidden: /);
    t.settings(true);
    await t.damage(id);
    expect(await t.refusal({ type: "satellites.retry", satelliteId: id })).toMatch(/^conflict: .*damaged/);
    expect(retried).toEqual([]);
  });

  it("retry: a satellite removed during the SSH retry's await is stopped again and its link not retried (CS-02)", async () => {
    const t = await setup();
    const id = await t.add("buildbox");
    const events: string[] = [];
    const sshRetry = deferred<void>();
    const sshReached = deferred<void>();
    t.commands.supervisors.ensure(id, () => fake<SshSupervisor>({
      retry: async () => { events.push("ssh.retry"); sshReached.resolve(); await sshRetry.promise; },
      stop: async () => { events.push("ssh.stop"); return true; },
      wake: async () => undefined,
    }));
    t.commands.links.ensure(id, () => fake<PeerLink>({
      watch: () => () => undefined, start: () => undefined, nudge: () => undefined,
      retry: async () => { events.push("link.retry"); },
      stop: async () => { events.push("link.stop"); },
      status: () => ({ satelliteId: id, state: { kind: "off" }, linkedAt: null, bundle: null, offers: NO_OFFERS }),
    }));
    const pending = t.refusal({ type: "satellites.retry", satelliteId: id });
    await sshReached.promise;
    await t.commands.run({ type: "satellites.remove", satelliteId: id });
    events.push("removed");
    sshRetry.resolve();
    expect(await pending).toMatch(/^not_found: /);
    // What the late retry started is stopped after it; the link is never retried.
    expect(events.slice(events.indexOf("removed"))).toEqual(["removed", "ssh.stop"]);
    expect(events).not.toContain("link.retry");
  });

  it("retry: refused for a satellite that is not there; nothing to retry yet answers false", async () => {
    const t = await setup();
    const id = await t.add("buildbox");
    expect(await t.refusal({ type: "satellites.retry", satelliteId: "nosuch" })).toMatch(/^not_found: /);
    expect(await t.commands.run({ type: "satellites.retry", satelliteId: id })).toEqual({ retried: false });
    const list = await t.commands.run({ type: "satellites.list" }) as ListResult;
    expect(list.statuses).toEqual([{ satelliteId: id, ssh: null, link: null }]);
  });

  it("the new commands are admin, botlingd's own, and no plugin may be granted or send one", () => {
    for (const type of ["satellites.aliases", "satellites.setup", "satellites.retry"] as const) {
      expect(SATELLITE_COMMAND_TYPES, type).toContain(type);
      expect(commandScope({ type } as Command), type).toBe("admin");
      expect(CommandTypeEnum.safeParse(type).success, type).toBe(false);
      const grant = { type: "plugin.grant", plugin: "botling.note", codeHash: "sha256:abc", tier: "write", reads: [], requests: ["chat.send", type] };
      expect(Command.safeParse(grant).success, type).toBe(false);
    }
    expect(COMMAND_ROUTES["satellites.aliases"].kind).toBe("read");
    expect(READ_COMMANDS.has("satellites.aliases")).toBe(true);
    expect(COMMAND_ROUTES["satellites.setup"]).toMatchObject({ kind: "legacy", replay: "reserveSlot" });
    expect(COMMAND_ROUTES["satellites.retry"]).toMatchObject({ kind: "legacy", replay: "reserveSlot" });
    expect(Command.safeParse({ type: "satellites.setup", satelliteId: ".." }).success).toBe(false);
    expect(Command.safeParse({ type: "satellites.setup", satelliteId: "s1", bundle: "x" }).success).toBe(false);
  });
});
