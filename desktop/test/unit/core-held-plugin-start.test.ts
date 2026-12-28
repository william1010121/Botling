// A held plugin start (botlingd: plugin programs start after the window's first view, `deferPluginStart`): a turn that
// is already under way at start (restart recovery resumed it) must not bring the plugin load forward, and must not be
// sent without the plugins' tools and hooks either. Real plugin host, fake head.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HeadHandlers } from "../../src/core/agent/head";
import type { StreamItem } from "../../src/core/agent/stream";

const fixture = vi.hoisted(() => {
  const heads: InstanceType<typeof Head>[] = [];
  /** Asked at each head's first words: what the plugins had ready then. */
  const probe: { atSend: () => unknown } = { atSend: () => null };
  class Head {
    running = false; pid = 0; exited = Promise.resolve(); completionDependencies: unknown[] = [];
    sent: string[] = [];
    ready: unknown[] = [];
    constructor(readonly config: { sessionId: string }, readonly handlers: HeadHandlers) { heads.push(this); }
    start() { this.running = true; queueMicrotask(() => this.handlers.onItem({ kind: "init", sessionId: this.config.sessionId } as StreamItem)); }
    allow() {}
    send(text: string) { this.sent.push(text); this.ready.push(probe.atSend()); }
    interrupt() {}
    finish() { this.running = false; this.handlers.onExit({ code: 0, signal: null, stderr: "", expected: true, silent: false }); }
    async terminate() { this.finish(); return { killed: [], forced: false }; }
  }
  return { heads, Head, probe };
});
vi.mock("../../src/core/agent/head", async (original) => ({ ...await original<typeof import("../../src/core/agent/head")>(), ClaudeHead: class extends fixture.Head {} }));

import { coreProcessOptions, plainHostNode } from "../../src/core/core-process";
import { SealedSecretStore, testSealer } from "../../src/core/plugins/secrets";
import { RestartJournal } from "../../src/core/restart-continuation";
import { Core } from "../../src/core/server";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import { desktop, fakeCli, tempDir, until } from "../helpers";

const PLUGIN = "held-probe";
const cores: Core[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown().catch(() => {});
  fixture.heads.length = 0;
  fixture.probe.atSend = () => null;
});

/** A data folder with one plugin (a program part with a `beforeSend` hook) and, on request, an interrupted turn. */
function folder(resume: boolean): string {
  const dataDir = tempDir("held-start");
  const plugin = join(dataDir, "plugins", PLUGIN);
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "package.json"), JSON.stringify({ name: PLUGIN, version: "1.0.0", engines: { ccb: "^2.10.0" }, ccb: { host: "host.mjs" } }));
  writeFileSync(join(plugin, "host.mjs"), `import { writeFileSync } from "node:fs";
export function activate(ccb) {
  ccb.hooks.beforeSend((message) => message.text + " [hooked]");
  ccb.commands.register("held-probe.ping", () => "pong");
  ccb.events.on("turnStarted", () => writeFileSync(${JSON.stringify(join(dataDir, "heard-turn"))}, "heard"));
}\n`);
  if (resume) {
    const journal = new RestartJournal(dataDir);
    journal.prepare([{ botId: MAIN_BOT_ID, engine: "claude", sessionId: "held-session", continue: true, queued: [] }]);
    journal.ready();
  }
  return dataDir;
}

function open(dataDir: string, extra: Partial<ConstructorParameters<typeof Core>[0]> = {}) {
  const env = { BOTLING_AGENT: "fake", BOTLING_FAKE_CLI: fakeCli, BOTLING_COMPONENT_SCAN_MS: "0", BOTLING_WAITING_SCAN_MS: "0", BOTLING_ROUTINE_TICK_MS: "0", BOTLING_WATCH_MS: "0", BOTLING_QUIT_TIDY_MS: "0" };
  const base = coreProcessOptions({ env, dataDir, outDir: join(desktop, "out"), emit: () => {}, log: () => {}, node: plainHostNode(process.env), sealer: null, app: null });
  // No shipped plugins: the one in the data folder is all there is.
  const core = new Core({ ...base, plugins: { ...base.plugins!, builtIns: null }, deferPluginStart: true, ...extra });
  cores.push(core);
  fixture.probe.atSend = () => core.plugins.hostFor(PLUGIN).runs(PLUGIN);
  return core;
}

/** A release far past the test's patience: only a start that is not waited for gets through. */
const NEVER = { deferPluginStart: { releaseMs: 600_000, loadMs: 20_000 } };
const sent = () => until(() => fixture.heads[0]?.sent.length ? fixture.heads[0] : null, { what: "the turn to reach the head" });

describe("a bot is already working at start", () => {
  it("holds the plugin start and the turn, then sends the turn once the hosts have loaded", async () => {
    const dataDir = folder(true);
    const core = open(dataDir);
    const start = vi.spyOn(core.plugins, "start");
    expect(core.mainBot()!.working).toBe(true);
    // What the window's first view waits behind: nothing of the plugins has begun.
    await new Promise((resolve) => setImmediate(resolve));
    expect(start).not.toHaveBeenCalled();
    expect(core.plugins.host.pid).toBeNull();
    expect(fixture.heads.flatMap((head) => head.sent)).toEqual([]);
    // botlingd's release, after the first snapshot has drained.
    await core.corePluginWorld.startPlugins();
    const head = await sent();
    expect(head.ready).toEqual([true]);
    // The resumed turn began before any host was there: the plugin hears of it all the same.
    await until(() => existsSync(join(dataDir, "heard-turn")), { what: "turnStarted at the plugin" });
  });

  it("an update candidate that is not committed yet starts no plugin program", async () => {
    const core = open(folder(false), { deferStartup: true });
    const start = vi.spyOn(core.plugins, "start");
    await core.corePluginWorld.startPlugins();
    expect(start).not.toHaveBeenCalled();
    core.activate();
    await until(() => core.plugins.hostFor(PLUGIN).runs(PLUGIN), { what: "the plugin after the commit" });
  });

  it("starts them itself when nothing releases the start in time", async () => {
    open(folder(true), { deferPluginStart: { releaseMs: 100, loadMs: 20_000 } });
    const head = await sent();
    expect(head.ready).toEqual([true]);
  });

  it("starts them at once for your message, which passes the plugin's hook", async () => {
    const core = open(folder(false), NEVER);
    expect(core.plugins.host.pid).toBeNull();
    await core.sendWith(core.mainBot()!, "hello", { files: [] });
    const head = await sent();
    expect(head.sent[0]).toContain("hello [hooked]");
    expect(head.ready).toEqual([true]);
  });

  it("starts them at once for a plugin command, which then runs", async () => {
    const core = open(folder(false), NEVER);
    await expect(core.plugins.command(`${PLUGIN}.ping`)).resolves.toBe("pong");
  });

  it("a turn you stop while it is held is not sent when the hosts have loaded", async () => {
    const core = open(folder(true));
    const bot = core.mainBot()!;
    await bot.stop(bot.turn!.id);
    await core.corePluginWorld.startPlugins();
    await until(() => core.plugins.hostFor(PLUGIN).runs(PLUGIN), { what: "the plugin" });
    // Past the held turn's own look at the hosts.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fixture.heads.flatMap((head) => head.sent)).toEqual([]);
  });

  it("a shutdown while held sends nothing and starts no host", async () => {
    const core = open(folder(true), { deferPluginStart: { releaseMs: 100, loadMs: 100 } });
    const start = vi.spyOn(core.plugins, "start");
    await core.shutdown();
    // Past the bound, and a late release by botlingd: neither starts anything.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(start).not.toHaveBeenCalled();
    await core.corePluginWorld.startPlugins();
    expect(core.plugins.host.pid).toBeNull();
    expect(fixture.heads.flatMap((head) => head.sent)).toEqual([]);
  });
});

describe("a secret changed before the start has read the file", () => {
  it("keeps the other secrets", async () => {
    const file = join(tempDir("held-secrets"), "plugin-secrets.json");
    const first = new SealedSecretStore(file, testSealer("key"));
    await first.set("one", "token", "kept");
    const next = new SealedSecretStore(file, testSealer("key"));
    expect(next.has("one", "token")).toBe(true);
    const other = new SealedSecretStore(file, testSealer("key"));
    await other.set("two", "token", "added");
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8"))).sort()).toEqual(["one", "two"]);
  });
});
