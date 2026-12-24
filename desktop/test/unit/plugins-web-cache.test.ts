// Tests for plugins.web caching, conditional `have`/`stamp`/`unchanged` wire optimization,
// builtin-overrides hot updates, old/new build compatibility (CS-25), and WorkspaceStore plugins stability.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseInbound, PROTOCOL_VERSION, type Command, type EventEnvelope, type PluginsView, type ResultOf } from "../../src/contract";
import { Core, type CoreOptions } from "../../src/core/server";
import { coreProcessOptions } from "../../src/core/core-process";
import { PluginRegistry, type WebSpec } from "../../src/core/plugins/registry";
import { WebSpecsCache } from "../../src/core/plugins/web-specs-cache";
import { MemorySecretStore } from "../../src/core/plugins/secrets";
import { FeLink, MemoryFeStorage } from "../../src/fe-link";
import { RendererAdapter } from "../../src/main-v3/renderer-adapter";
import type { BundleFetcher, BundleRequest } from "../../src/contract/bundle-ref";
import type { Message } from "../../src/protocol";
import { WorkspaceStore } from "../../src/renderer/store";
import { placeOverride } from "../../scripts/push-builtin-plugin.mjs";
import { fakeCli, tempDir } from "../helpers";
import { FakeClock, FakeServer, flush, SRV_STREAM } from "./fe-link-harness";

const cores: Core[] = [];
const links: Array<{ link: FeLink; adapter: RendererAdapter }> = [];

afterEach(async () => {
  for (const { link, adapter } of links.splice(0)) { adapter.stop(); await link.stop(); }
  for (const core of cores.splice(0)) await core.shutdown().catch(() => {});
});

function writePlugin(root: string, name: string, opts: { version?: string; web?: string; settings?: Record<string, unknown> } = {}) {
  const folder = join(root, name);
  mkdirSync(join(folder, "dist"), { recursive: true });
  const ccb: Record<string, unknown> = {};
  if (opts.web !== undefined) {
    ccb.web = "dist/web.js";
    writeFileSync(join(folder, "dist", "web.js"), opts.web);
  }
  if (opts.settings) ccb.contributes = { settings: opts.settings };
  writeFileSync(join(folder, "package.json"), JSON.stringify({
    name,
    version: opts.version ?? "1.0.0",
    engines: { ccb: "^2.0.0" },
    ccb,
  }));
  return folder;
}

function openCore(dir: string, over: Partial<CoreOptions> = {}, pending = false): Core {
  const base = coreProcessOptions({
    env: {
      BOTLING_AGENT: "fake", BOTLING_FAKE_CLI: fakeCli, BOTLING_COMPONENT_SCAN_MS: "0", BOTLING_WAITING_SCAN_MS: "0",
      BOTLING_ROUTINE_TICK_MS: "0", BOTLING_WATCH_MS: "0", BOTLING_QUIT_TIDY_MS: "0",
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      ...(pending ? { BOTLING_UPDATE_PENDING: "1" } : {}),
    },
    dataDir: dir, outDir: join(dir, "unused-out"), emit: () => {}, log: () => {}, node: null, sealer: null, app: null,
  });
  const core = new Core({ ...base, plugins: null, ...over });
  cores.push(core);
  return core;
}

const callCore = <T extends Command["type"]>(core: Core, cmd: Extract<Command, { type: T }>) =>
  core.handle(cmd, new AbortController().signal) as Promise<ResultOf<T>>;

describe("plugins.web contract and Core conditional stamp", () => {
  it("validates optional `have` strictly in the contract schema", () => {
    expect(parseInbound({ v: PROTOCOL_VERSION, id: "r1", cmd: { type: "plugins.web" } }).ok).toBe(true);
    expect(parseInbound({ v: PROTOCOL_VERSION, id: "r2", cmd: { type: "plugins.web", have: "e1:1:abcdef012345" } }).ok).toBe(true);
    expect(parseInbound({ v: PROTOCOL_VERSION, id: "r3", cmd: { type: "plugins.web", have: "" } }).ok).toBe(false);
    expect(parseInbound({ v: PROTOCOL_VERSION, id: "r4", cmd: { type: "plugins.web", have: "a".repeat(101) } }).ok).toBe(false);
    expect(parseInbound({ v: PROTOCOL_VERSION, id: "r5", cmd: { type: "plugins.web", extra: 1 } }).ok).toBe(false);
  });

  it("returns unchanged when `have` matches, full specs without `have` or on wrong stamp, and invalidates on enable/disable, setting, disk edit, failure and restart", async () => {
    const dir = tempDir("plugins-web-core");
    const pluginsDir = join(dir, "plugins");
    const webDir = writePlugin(pluginsDir, "demo-web", {
      web: "export const v = 1;",
      settings: { tone: { type: "string", title: "Tone", default: "calm" } },
    });
    writePlugin(pluginsDir, "demo-nonweb", {
      settings: { mode: { type: "string", title: "Mode", default: "a" } },
    });

    const core = openCore(dir);
    // First call: never unchanged even if a caller passes a guessed `have`.
    const guessed = await callCore(core, { type: "plugins.web", have: `${core.epoch}:1:000000000000` });
    expect(guessed.unchanged).toBeUndefined();
    expect(guessed.stamp).toEqual(expect.any(String));
    expect(guessed.specs).toHaveLength(1);
    expect(guessed.specs[0]!.source).toContain("v = 1");

    // Matching `have`: short unchanged answer with empty specs.
    const same = await callCore(core, { type: "plugins.web", have: guessed.stamp });
    expect(same).toEqual({ specs: [], stamp: guessed.stamp, unchanged: true });

    // Older client (no `have`): always receives full specs (CS-25).
    const noHave = await callCore(core, { type: "plugins.web" });
    expect(noHave.unchanged).toBeUndefined();
    expect(noHave.specs).toHaveLength(1);
    expect(noHave.stamp).toBe(guessed.stamp);

    // Wrong stamp (other epoch, other version, other hash): full specs.
    const [, ver, hash] = guessed.stamp!.split(":");
    for (const bad of ["other-epoch:1:000000000000", `${core.epoch}:${Number(ver) + 1}:${hash}`, `${core.epoch}:${ver}:ffffffffffff`]) {
      const res = await callCore(core, { type: "plugins.web", have: bad });
      expect(res.unchanged).toBeUndefined();
      expect(res.specs).toHaveLength(1);
    }

    // Non-web plugin setting change: web specs stamp stays unchanged.
    await callCore(core, { type: "plugins.setting", name: "demo-nonweb", key: "mode", value: "b" });
    const afterNonWeb = await callCore(core, { type: "plugins.web", have: guessed.stamp });
    expect(afterNonWeb).toEqual({ specs: [], stamp: guessed.stamp, unchanged: true });

    // Web plugin setting change: stamp moves and new setting is delivered at once.
    await callCore(core, { type: "plugins.setting", name: "demo-web", key: "tone", value: "bold" });
    const afterSetting = await callCore(core, { type: "plugins.web", have: guessed.stamp });
    expect(afterSetting.unchanged).toBeUndefined();
    expect(afterSetting.stamp).not.toBe(guessed.stamp);
    expect(afterSetting.specs[0]!.settings).toEqual({ tone: "bold" });

    // Disable -> immediate removal; re-enable -> immediate return.
    await callCore(core, { type: "plugins.enable", name: "demo-web", enabled: false });
    const afterDisable = await callCore(core, { type: "plugins.web", have: afterSetting.stamp });
    expect(afterDisable.unchanged).toBeUndefined();
    expect(afterDisable.specs).toEqual([]);
    expect(afterDisable.stamp).not.toBe(afterSetting.stamp);

    await callCore(core, { type: "plugins.enable", name: "demo-web", enabled: true });
    const afterEnable = await callCore(core, { type: "plugins.web", have: afterDisable.stamp });
    expect(afterEnable.unchanged).toBeUndefined();
    expect(afterEnable.specs).toHaveLength(1);

    // Direct web file edit on disk (even before rescan): detected via stat and returned fresh.
    const webFile = join(webDir, "dist", "web.js");
    writeFileSync(webFile, "export const v = 2; // longer-payload");
    const later = new Date(Date.now() + 5_000);
    utimesSync(webFile, later, later);
    const afterEdit = await callCore(core, { type: "plugins.web", have: afterEnable.stamp });
    expect(afterEdit.unchanged).toBeUndefined();
    expect(afterEdit.stamp).not.toBe(afterEnable.stamp);
    expect(afterEdit.specs[0]!.source).toContain("v = 2");

    // Mark v = 2 loaded as lastGood, then edit to broken v = 3, scan, and fail -> falls back to lastGood (v = 2) with new stamp.
    await callCore(core, { type: "plugins.loaded", name: "demo-web" });
    writeFileSync(webFile, "export const v = 3; // broken-version");
    const evenLater = new Date(Date.now() + 10_000);
    utimesSync(webFile, evenLater, evenLater);
    core.plugins.scan();
    const afterBroken = await callCore(core, { type: "plugins.web", have: afterEdit.stamp });
    expect(afterBroken.specs[0]!.source).toContain("v = 3");
    await callCore(core, { type: "plugins.failed", name: "demo-web", message: "boom" });
    const afterFail = await callCore(core, { type: "plugins.web", have: afterBroken.stamp });
    expect(afterFail.unchanged).toBeUndefined();
    expect(afterFail.stamp).not.toBe(afterBroken.stamp);
    expect(afterFail.specs).toHaveLength(1);
    expect(afterFail.specs[0]!.source).toContain("v = 2");

    // Restarted core (new epoch): previous stamp is never trusted as unchanged.
    await core.shutdown();
    const restarted = openCore(dir);
    const afterRestart = await callCore(restarted, { type: "plugins.web", have: afterFail.stamp });
    expect(afterRestart.unchanged).toBeUndefined();
    expect(afterRestart.stamp).not.toBe(afterFail.stamp);
  });

  it("`byRef` names each source by its content key and sends only the ones in `need`", async () => {
    const dir = tempDir("plugins-web-byref");
    writePlugin(join(dir, "plugins"), "alpha", { web: "export const a = 'é';" });
    writePlugin(join(dir, "plugins"), "beta", { web: "export const b = 2;" });
    const core = openCore(dir);
    const ref = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
    const bare = await callCore(core, { type: "plugins.web", byRef: true });
    expect(bare.specs.map((s) => [s.source, s.sourceRef])).toEqual([["", ref("export const a = 'é';")], ["", ref("export const b = 2;")]]);
    const one = await callCore(core, { type: "plugins.web", byRef: true, need: [ref("export const b = 2;")] });
    expect(one.specs.map((s) => s.source)).toEqual(["", "export const b = 2;"]);
    expect(await callCore(core, { type: "plugins.web", byRef: true, have: bare.stamp })).toEqual({ specs: [], stamp: bare.stamp, unchanged: true });
    const whole = await callCore(core, { type: "plugins.web" });
    expect(whole.specs.map((s) => [s.source, "sourceRef" in s])).toEqual([["export const a = 'é';", false], ["export const b = 2;", false]]);
  });

  it("before boot.commit (not activated), returns empty specs with no stamp even if `have` is sent", async () => {
    const dir = tempDir("plugins-web-pending");
    writePlugin(join(dir, "plugins"), "demo-web", { web: "export const v = 1;" });
    const core = openCore(dir, {}, true);
    const pre = await callCore(core, { type: "plugins.web", have: "any:1:1234567890ab" });
    expect(pre).toEqual({ specs: [] });
    await callCore(core, { type: "boot.commit" });
    const post = await callCore(core, { type: "plugins.web" });
    expect(post.specs).toHaveLength(1);
    expect(post.stamp).toEqual(expect.any(String));
  });

  it("builtin-overrides hot update invalidates stamp at once and returns pushed code", () => {
    const dir = tempDir("plugins-web-override");
    const builtIns = join(dir, "builtin");
    const overrides = join(dir, "builtin-overrides");
    writePlugin(builtIns, "botling.catchup", { version: "1.2.0", web: "export const src = 'shipped';" });
    let devMode = true;
    const reg = new PluginRegistry(join(dir, "plugins"), join(dir, "plugins.json"), new MemorySecretStore(), builtIns, overrides, () => devMode);
    const first = reg.webSpecsAnswer("e1");
    expect(first.specs[0]!.source).toContain("shipped");
    expect(reg.webSpecsAnswer("e1", first.stamp)).toEqual({ specs: [], stamp: first.stamp, unchanged: true });

    const built = writePlugin(join(dir, "staging"), "botling.catchup", { version: "1.2.0", web: "export const src = 'hot-override';" });
    placeOverride({ built, name: "botling.catchup", root: overrides, now: Date.now() + 2_000 });
    reg.rescan();
    const hot = reg.webSpecsAnswer("e1", first.stamp);
    expect(hot.unchanged).toBeUndefined();
    expect(hot.stamp).not.toBe(first.stamp);
    expect(hot.specs[0]!.source).toContain("hot-override");
    expect(hot.specs[0]!.version).toMatch(/\+push\./);

    // Developer mode turned off: falls back to shipped immediately with a new stamp.
    devMode = false;
    reg.rescan();
    const reverted = reg.webSpecsAnswer("e1", hot.stamp);
    expect(reverted.unchanged).toBeUndefined();
    expect(reverted.stamp).not.toBe(hot.stamp);
    expect(reverted.specs[0]!.source).toContain("shipped");
  });

  it("rejects an old core's stamp even after the restarted core's cache is warm (epoch prefix)", async () => {
    const dir = tempDir("plugins-web-epoch");
    writePlugin(join(dir, "plugins"), "demo-web", { web: "export const v = 1;" });

    const firstCore = openCore(dir);
    const oldFirst = await callCore(firstCore, { type: "plugins.web" });
    expect(oldFirst.specs).toHaveLength(1);
    expect(oldFirst.stamp).toEqual(expect.any(String));
    await firstCore.shutdown();

    const restarted = openCore(dir);
    // Warm the restarted core's cache first so version (1) and signature hash match oldFirst; only epoch differs.
    const warm = await callCore(restarted, { type: "plugins.web" });
    expect(warm.specs).toHaveLength(1);
    expect(warm.stamp).not.toBe(oldFirst.stamp);

    const askedWithOld = await callCore(restarted, { type: "plugins.web", have: oldFirst.stamp });
    expect(askedWithOld.unchanged).toBeUndefined();
    expect(askedWithOld.specs).toHaveLength(1);
    expect(askedWithOld.stamp).toBe(warm.stamp);
  });

  it("does not cache a partial result when readFileSync of one web.js throws once (EMFILE)", () => {
    const dir = tempDir("plugins-web-emfile");
    const pluginsDir = join(dir, "plugins");
    writePlugin(pluginsDir, "alpha", { web: "export const a = 1;" });
    writePlugin(pluginsDir, "beta", { web: "export const b = 2;" });

    const reg = new PluginRegistry(pluginsDir, join(dir, "plugins.json"), new MemorySecretStore());
    const lastSent = new Map<string, WebSpec>();
    const host = {
      plugins: reg.plugins,
      disabled: [] as string[],
      lastGood: new Map<string, WebSpec>(),
      lastSent,
      resolvedSettings: () => ({}),
    };
    let failOnce = true;
    const cache = new WebSpecsCache((file) => {
      if (failOnce && file.endsWith(join("beta", "dist", "web.js"))) {
        failOnce = false;
        throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
      }
      return readFileSync(file, "utf8");
    });

    const partial = cache.answer(host, "e1");
    expect(partial.unchanged).toBeUndefined();
    expect(partial.specs.map((s) => s.name)).toEqual(["alpha"]);
    expect(partial.stamp).toEqual(expect.any(String));

    // Files on disk are untouched (same stat signature), yet the next ask with `have` must return the complete list.
    const complete = cache.answer(host, "e1", partial.stamp);
    expect(complete.unchanged).toBeUndefined();
    expect(complete.specs.map((s) => s.name)).toEqual(["alpha", "beta"]);
    expect(complete.specs[1]!.source).toContain("b = 2");
  });
});

describe("RendererAdapter plugins.web caching, `have` protocol, and compatibility", () => {
  const PLUGINS: PluginsView = { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null };
  const refOf = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
  const spec = (name: string, source: string) => ({ name, version: "1", source, styles: [], settings: {}, commands: [] });

  let epochCounter = 0;
  async function makeRig(
    onPluginsWeb: (cmd: Extract<Command, { type: "plugins.web" }>, reply: (res: { ok: true; result: unknown } | { ok: false; error: { code: "bad_request" | "internal"; message: string } }) => void) => void,
    bundles?: BundleFetcher,
    views: Record<string, number> = { pluginWebByRef: 1 },
  ) {
    const server = new FakeServer();
    server.views = views;
    const clock = new FakeClock();
    const reqs: Command[] = [];
    server.onMessage = (message: Message) => {
      if (message.t !== "req") return;
      reqs.push(message.cmd);
      if (message.cmd.type === "chat.snapshot") {
        server.send({ t: "res", req: message.req, ok: true, result: { epoch: "srv", seq: 0, bots: [], imported: null, components: {}, plugins: PLUGINS, chat: null } });
        return;
      }
      if (message.cmd.type === "plugins.web") {
        onPluginsWeb(message.cmd, (res) => server.send(res.ok ? { t: "res", req: message.req, ok: true, result: res.result } : { t: "res", req: message.req, ok: false, error: res.error }));
        return;
      }
      server.send({ t: "res", req: message.req, ok: true, result: {} });
    };
    const link = await FeLink.open({
      storage: new MemoryFeStorage(), dial: server.dial, deviceId: "desktop", feVersion: "4.0.0", clock,
      newEpoch: () => (++epochCounter).toString(16).padStart(32, "0"),
    });
    const events: EventEnvelope[] = [];
    const adapter = new RendererAdapter({ link, clock, newEpoch: () => "e1", emit: (env) => events.push(env), ...(bundles ? { bundles } : {}) });
    links.push({ link, adapter });
    adapter.start();
    link.start();
    await flush();
    await adapter.request({ type: "chat.snapshot" });
    return {
      server, clock, adapter, events, reqs,
      webReqs: () => reqs.filter((c): c is Extract<Command, { type: "plugins.web" }> => c.type === "plugins.web"),
      rows(after: number, to: number, rows: Array<{ key: string; rev: number; body?: unknown; deleted?: true }>) {
        server.sendWire({ t: "rows", stream: SRV_STREAM, logId: "incown01", after, to, rows, more: false });
      },
    };
  }

  it("runtime plugin calls do not invalidate plugins.web cache; mutating commands do and revalidate with `have`", async () => {
    let currentStamp = "srv:1:aaaa1111bbbb";
    let currentSpecs = [spec("a", "CODE-1")];
    const r = await makeRig((cmd, reply) => {
      if (cmd.have && cmd.have === currentStamp) {
        reply({ ok: true, result: { specs: [], stamp: currentStamp, unchanged: true } });
      } else {
        reply({ ok: true, result: { specs: currentSpecs, stamp: currentStamp } });
      }
    });

    const first = await r.adapter.request({ type: "plugins.web" });
    expect(first).toEqual({ ok: true, result: { specs: currentSpecs, stamp: currentStamp } });
    expect(r.webReqs()).toEqual([{ type: "plugins.web" }]);

    // Runtime plugin commands must NOT drop the cached plugins.web answer.
    await r.adapter.request({ type: "plugins.call", name: "a", method: "ping", params: null, from: "chat" });
    await r.adapter.request({ type: "plugins.command", id: "a.run", from: "chat" });
    await r.adapter.request({ type: "plugins.tileImages", name: "a", botId: "main", data: "{}" });
    await r.adapter.request({ type: "plugins.approvalAsk", name: "a", botId: "main", command: "ls", folder: "/tmp" });

    // Chat page reload asks plugins.web again: served from adapter cache with 0 server requests.
    const reloaded = await r.adapter.request({ type: "plugins.web" });
    expect(reloaded).toEqual({ ok: true, result: { specs: currentSpecs, stamp: currentStamp } });
    expect(r.webReqs()).toHaveLength(1);

    // Mutating plugin command invalidates cache, sends `have`, gets `unchanged`, and still returns full specs!
    await r.adapter.request({ type: "plugins.setting", name: "other", key: "k", value: "v" });
    const revalidated = await r.adapter.request({ type: "plugins.web" });
    expect(revalidated).toEqual({ ok: true, result: { specs: currentSpecs, stamp: currentStamp } });
    expect(r.webReqs()).toEqual([{ type: "plugins.web" }, { type: "plugins.web", have: currentStamp }]);

    // Real plugin update: server moves stamp and returns new specs.
    currentStamp = "srv:2:cccc2222dddd";
    currentSpecs = [spec("a", "CODE-2")];
    await r.adapter.request({ type: "plugins.enable", name: "a", enabled: true });
    const updated = await r.adapter.request({ type: "plugins.web" });
    expect(updated).toEqual({ ok: true, result: { specs: currentSpecs, stamp: currentStamp } });
    expect(r.webReqs()[2]).toEqual({ type: "plugins.web", have: "srv:1:aaaa1111bbbb" });
  });

  it("re-applies row bundles (`specsByRef`) even when server answers `unchanged: true` (M7-09b + CS-19)", async () => {
    const A1 = "export const a = 1;";
    const A2 = "export const a = 2;";
    const store: Record<string, string> = { [refOf(A1)]: A1, [refOf(A2)]: A2 };
    const fetched: BundleRequest[] = [];
    const bundles: BundleFetcher = async (req) => { fetched.push(req); return store[req.ref]!; };
    const stamp = "srv:1:aaaa1111bbbb";
    const r = await makeRig((cmd, reply) => {
      if (cmd.have === stamp) reply({ ok: true, result: { specs: [], stamp, unchanged: true } });
      else reply({ ok: true, result: { specs: [spec("a", "SERVER-A")], stamp } });
    }, bundles);

    const row = (hash: string, ref: string) => ({
      codeHash: hash,
      manifest: { tier: "read", reads: [], requests: [], owns: [], provides: [], requires: [], uses: [], clients: [], needsShell: [] },
      author: "user",
      files: { web: ref },
      grants: {},
    });
    r.rows(0, 2, [{ key: "plugin:a", rev: 2, body: row("h1", refOf(A1)) }]);
    await flush();
    const first = await r.adapter.request({ type: "plugins.web" });
    expect((first as { ok: true; result: { specs: { source: string }[] } }).result.specs[0]!.source).toBe(A1);

    // Row moves from A1 to A2 while server's own plugins.web stamp is unchanged.
    r.rows(2, 3, [{ key: "plugin:a", rev: 3, body: row("h2", refOf(A2)) }]);
    await flush();
    const second = await r.adapter.request({ type: "plugins.web" });
    expect((second as { ok: true; result: { specs: { source: string }[] } }).result.specs[0]!.source).toBe(A2);
    expect(r.webReqs()).toEqual([{ type: "plugins.web", byRef: true }, { type: "plugins.web", have: stamp, byRef: true }]);
    expect(fetched.map((f) => f.ref)).toEqual([refOf(A1), refOf(A2)]);
  });

  it("recovers when server rejects `have` with bad_request (old server downgrade, CS-25) and when `unchanged` has a mismatched stamp (CS-19/CS-12)", async () => {
    let mode: "new" | "old-reject" | "bad-stamp" | "always-unchanged" = "new";
    const stamp = "srv:1:111122223333";
    const r = await makeRig((cmd, reply) => {
      if (mode === "old-reject" && cmd.have) {
        reply({ ok: false, error: { code: "bad_request", message: "Unrecognized key: have" } });
        return;
      }
      if (mode === "bad-stamp" && cmd.have) {
        reply({ ok: true, result: { specs: [], stamp: "srv:999:wrong", unchanged: true } });
        return;
      }
      if (mode === "always-unchanged") {
        reply({ ok: true, result: { specs: [], stamp: "srv:999:wrong", unchanged: true } });
        return;
      }
      reply({ ok: true, result: { specs: [spec("a", mode === "new" ? "V1" : "V2")], ...(mode === "old-reject" ? {} : { stamp }) } });
    });

    // Establish stamp on new server.
    await r.adapter.request({ type: "plugins.web" });
    // Now server acts like an old build rejecting `have`: adapter falls back to plain plugins.web.
    mode = "old-reject";
    await r.adapter.request({ type: "plugins.enable", name: "a", enabled: true });
    const downgraded = await r.adapter.request({ type: "plugins.web" });
    expect(downgraded).toEqual({ ok: true, result: { specs: [spec("a", "V2")] } });
    // After learning server has no stamp, next invalidation sends no `have`.
    await r.adapter.request({ type: "plugins.enable", name: "a", enabled: true });
    await r.adapter.request({ type: "plugins.web" });
    expect(r.webReqs().at(-1)).toEqual({ type: "plugins.web" });

    // Re-establish stamp, then feed a mismatched `unchanged` stamp: adapter must refetch whole, never return empty.
    mode = "new";
    await r.adapter.request({ type: "plugins.enable", name: "a", enabled: true });
    await r.adapter.request({ type: "plugins.web" });
    mode = "bad-stamp";
    await r.adapter.request({ type: "plugins.enable", name: "a", enabled: true });
    const recovered = await r.adapter.request({ type: "plugins.web" });
    expect(recovered).toEqual({ ok: true, result: { specs: [spec("a", "V2")], stamp } });

    // Fail closed if server keeps returning `unchanged: true` even without `have`.
    mode = "always-unchanged";
    await r.adapter.request({ type: "plugins.enable", name: "a", enabled: true });
    const failed = await r.adapter.request({ type: "plugins.web" });
    expect(failed.ok).toBe(false);
  });

  it("a change mid-flight: one following ask with the stale stamp, which the server answers whole (CS-02)", async () => {
    let releaseFirst: (() => void) | null = null;
    let calls = 0;
    const r = await makeRig((cmd, reply) => {
      calls += 1;
      if (calls === 1) {
        releaseFirst = () => reply({ ok: true, result: { specs: [spec("a", "STALE")], stamp: "srv:1:stale" } });
        return;
      }
      reply({ ok: true, result: { specs: [spec("a", "FRESH")], stamp: "srv:2:fresh" } });
    });

    const firstPromise = r.adapter.request({ type: "plugins.web" });
    await flush();
    expect(releaseFirst).not.toBeNull();
    // Invalidation lands while first request is still in flight.
    await r.adapter.request({ type: "plugins.enable", name: "a", enabled: true });
    // Asked again and again while the first is still in flight, with more changes between: nothing more is sent.
    const second = r.adapter.request({ type: "plugins.web" });
    await r.adapter.request({ type: "plugins.enable", name: "a", enabled: false });
    const third = r.adapter.request({ type: "plugins.web" });
    await flush();
    expect(r.webReqs()).toHaveLength(1);
    releaseFirst!();
    await firstPromise;

    const fresh = { ok: true, result: { specs: [spec("a", "FRESH")], stamp: "srv:2:fresh" } };
    expect(await second).toEqual(fresh);
    expect(await third).toEqual(fresh);
    expect(r.webReqs()).toEqual([{ type: "plugins.web" }, { type: "plugins.web", have: "srv:1:stale" }]);
  });

  it("byRef: an app start takes no source over the wire, a changed part is read or asked for alone, and bad bytes are refused", async () => {
    const A = "export const a = 1;";
    const B = "export const b = 1;";
    const B2 = "export const b = 2;";
    const C = "export const c = 1;";
    const disk = new Map([[refOf(A), A], [refOf(B), B]]);
    const reads: string[] = [];
    const bundles: BundleFetcher = async (req) => {
      reads.push(req.ref);
      const text = disk.get(req.ref);
      if (text === undefined) throw new Error("the web part is not on this machine");
      return text;
    };
    let parts = [["a", A], ["b", B]] as Array<[string, string]>;
    let version = 1;
    const sentSources: string[][] = [];
    const r = await makeRig((cmd, reply) => {
      const stamp = `srv:${version}:aaaa1111bbbb`;
      if (cmd.have === stamp) return reply({ ok: true, result: { specs: [], stamp, unchanged: true } });
      const specs = parts.map(([name, source]) => !cmd.byRef ? spec(name, source)
        : { ...spec(name, cmd.need?.includes(refOf(source)) ? source : ""), sourceRef: refOf(source) });
      sentSources.push(specs.map((s) => s.source).filter(Boolean));
      reply({ ok: true, result: { specs, stamp } });
    }, bundles);
    const ask = async () => ((await r.adapter.request({ type: "plugins.web" })) as { ok: true; result: { specs: unknown[] } }).result.specs;
    const change = () => r.adapter.request({ type: "plugins.enable", name: "a", enabled: true });

    expect(await ask()).toEqual([spec("a", A), spec("b", B)]);
    expect(r.webReqs()).toEqual([{ type: "plugins.web", byRef: true }]);
    expect(sentSources).toEqual([[]]);

    // b changes and its bundle is not on disk yet: only b's source crosses the wire, and a is not read again.
    parts = [["a", A], ["b", B2]];
    version = 2;
    reads.length = 0;
    await change();
    expect(await ask()).toEqual([spec("a", A), spec("b", B2)]);
    expect(sentSources.slice(1)).toEqual([[], [B2]]);
    expect(r.webReqs().at(-1)).toEqual({ type: "plugins.web", byRef: true, need: [refOf(B2)] });
    expect(reads).toEqual([refOf(B2)]);

    // A file holding other bytes than its key is never used: the server's copy is asked for.
    parts = [["a", A], ["c", C]];
    version = 3;
    disk.set(refOf(C), "tampered");
    await change();
    expect(await ask()).toEqual([spec("a", A), spec("c", C)]);
    expect(sentSources.at(-1)).toEqual([C]);
  });

  it("byRef: `need` is not sent once the attached server no longer says it takes it (CS-02)", async () => {
    let drop = () => {};
    const r = await makeRig((cmd, reply) => reply({ ok: true, result: { specs: [cmd.byRef ? { ...spec("a", ""), sourceRef: refOf("V1") } : spec("a", "V1")] } }),
      async () => { drop(); throw new Error("none"); });
    drop = () => { Object.defineProperty(links.at(-1)!.link, "views", { get: () => ({}), configurable: true }); };
    expect(await r.adapter.request({ type: "plugins.web" })).toEqual({ ok: true, result: { specs: [spec("a", "V1")] } });
    expect(r.webReqs()).toEqual([{ type: "plugins.web", byRef: true }, { type: "plugins.web" }]);
  });

  it("byRef: a server that does not say it takes it is never sent it (CS-25)", async () => {
    const r = await makeRig((_cmd, reply) => reply({ ok: true, result: { specs: [spec("a", "V1")] } }), async () => { throw new Error("none"); }, {});
    expect(await r.adapter.request({ type: "plugins.web" })).toEqual({ ok: true, result: { specs: [spec("a", "V1")] } });
    expect(r.webReqs()).toEqual([{ type: "plugins.web" }]);
  });
});

describe("WorkspaceStore plugins reference stability", () => {
  const plugins = (version: string): PluginsView => ({
    plugins: [{
      name: "demo", title: "Demo", version, description: null, enabled: true, failure: null,
      hostState: "none", installedFrom: null, permissions: [], parts: ["web"], settings: [], commands: [], panels: [],
    }],
    broken: [], host: { running: false, problem: null }, secretsProblem: null,
  });

  const makeSnap = (epoch: string, seq: number, botId: string, version: string): ResultOf<"chat.snapshot"> => ({
    epoch, seq, bots: [], imported: null, components: {},
    chat: { botId, messages: [], running: null, live: [], runs: [], heads: null },
    plugins: plugins(version),
  });

  it("keeps plugins reference on same-epoch snapshot when unchanged, replaces on change, new epoch, or plugins.updated event", async () => {
    const queue = [
      makeSnap("e1", 1, "b1", "1.0.0"),
      makeSnap("e1", 1, "b2", "1.0.0"), // same epoch, identical plugins JSON (bot switch)
      makeSnap("e1", 2, "b1", "1.1.0"), // same epoch, changed plugins JSON
      makeSnap("e2", 1, "b1", "1.1.0"), // new epoch, identical plugins JSON (reconnect)
    ];
    const store = new WorkspaceStore(async () => queue.shift()!);

    await store.resync();
    const ref1 = store.getView().plugins;
    expect(ref1).not.toBeNull();

    await store.select("b2");
    expect(store.getView().plugins).toBe(ref1);

    await store.select("b1");
    const ref2 = store.getView().plugins;
    expect(ref2).not.toBe(ref1);
    expect(ref2!.plugins[0]!.version).toBe("1.1.0");

    // Same-JSON plugins.updated event (e.g., row bundle moved) MUST produce a new reference.
    store.receive({ v: PROTOCOL_VERSION, epoch: "e1", seq: 3, event: { type: "plugins.updated", plugins: plugins("1.1.0") } });
    const ref3 = store.getView().plugins;
    expect(ref3).not.toBe(ref2);

    // New epoch snapshot MUST produce a new reference even if JSON matches.
    await store.resync();
    expect(store.getView().plugins).not.toBe(ref3);
  });
});
