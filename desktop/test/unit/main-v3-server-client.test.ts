// Botling 3's window main (src/main-v3, M1 step 11): the server client that replaces the 2.x core client (requests,
// milestones, botlingd's `shell.*` asks answered with the 2.x app ops), its Unix-socket dial, the build that swaps
// the client in, and the check that the 2.x main entry pulls in nothing of Botling 3. Headless: no Electron, no window.
import { afterEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { createServer, type Server, type Socket } from "node:net";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import type { EventEnvelope } from "../../src/contract";
import { MemoryFeStorage } from "../../src/fe-link";
import { FrameSplitter, packFrame } from "../../src/protocol/frame";
import type { Message } from "../../src/protocol";
import { MAX_BUNDLE_BYTES } from "../../src/contract/bundle-ref";
import { ServerClient, localBundleFetcher, serverPaths, serverScriptFor, type CoreClientOptions } from "../../src/main-v3/server-client";
import { unixDial } from "../../src/fe-link/unix-dial";
import { v3DataDir } from "../../src/main-v3/paths";
import { FakeClock, FakeServer, flush, SRV_STREAM } from "./fe-link-harness";

const root = resolve(__dirname, "..", "..");
const clients: ServerClient[] = [];
afterEach(async () => { for (const client of clients.splice(0)) await client.stop(); });

type AppFn = NonNullable<CoreClientOptions["app"]>;

function client(server: FakeServer, app?: AppFn, over: Partial<CoreClientOptions> = {}) {
  const events: EventEnvelope[] = [];
  const milestones: string[] = [];
  const audit: string[] = [];
  const c = new ServerClient(
    { script: "/build/out/core/main.cjs", env: { BOTLING_APP_DATA_DIR: "/app-data" }, onEvent: (e) => events.push(e), audit: (t) => audit.push(t), milestone: (m) => milestones.push(m), ...(app ? { app } : {}), ...over },
    { dial: server.dial, storage: () => new MemoryFeStorage(), clock: new FakeClock(), readToken: () => "t".repeat(32), feVersion: "3.0.0" },
  );
  clients.push(c);
  return { c, events, milestones, audit };
}

function answerReads(server: FakeServer): void {
  server.onMessage = (message: Message) => {
    if (message.t === "req") server.send({ t: "res", req: message.req, ok: true, result: { read: message.cmd.type } });
  };
}

const dones = (server: FakeServer) => server.received.filter((m) => m.t === "shell.done");

describe("server client", () => {
  it("opens the link with the token, marks core.spawn / core.ready, and answers main's requests as 2.x responses", async () => {
    const server = new FakeServer();
    answerReads(server);
    const { c, milestones } = client(server);
    expect(await c.request({ type: "settings.get" }, "early")).toMatchObject({ id: "early", ok: false, error: { code: "core_unavailable" } });
    c.start();
    await c.ready();
    await flush();
    expect(server.received[0]).toMatchObject({ t: "hello", deviceId: "desktop", token: "t".repeat(32) });
    expect(milestones).toEqual(["core.spawn", "core.ready"]);
    await c.request({ type: "chat.snapshot" }, "w1.4");
    expect(milestones).toEqual(["core.spawn", "core.ready", "snapshot.sent", "snapshot.received"]);
    expect(await c.request({ type: "settings.get" }, "w1.5")).toEqual({ v: expect.any(Number), id: "w1.5", ok: true, result: { read: "settings.get" } });
    expect(await c.call({ type: "settings.get" })).toEqual({ read: "settings.get" });
    expect(await c.prepareRestart()).toBe(false);
    expect([c.pid, c.hostPids, c.pluginGroups]).toEqual([undefined, [], []]);
  });

  it("reads saved appearance on attach even after the initial read would time out", async () => {
    const server = new FakeServer();
    server.refuse = true;
    const clock = new FakeClock();
    const settings = { appTheme: "light" };
    server.onMessage = (message) => {
      if (message.t === "req") server.send({ t: "res", req: message.req, ok: true, result: settings });
    };
    const applyAppearance = vi.fn();
    const onAttached = vi.fn(() => { void c.call({ type: "settings.get" }).then(applyAppearance); });
    const c = new ServerClient(
      { script: "/build/out/core/main.cjs", env: {}, onEvent: () => {}, audit: () => {}, onAttached },
      { dial: server.dial, storage: () => new MemoryFeStorage(), clock, readToken: () => "t".repeat(32), feVersion: "3.0.0" },
    );
    clients.push(c);
    c.start();
    await c.ready();
    const early = c.request({ type: "settings.get" });
    await flush();
    clock.advance(20_000);
    await flush();
    await expect(early).resolves.toMatchObject({ ok: false, error: { code: "core_unavailable" } });
    expect(applyAppearance).not.toHaveBeenCalled();

    server.refuse = false;
    clock.advance(500);
    await flush();
    expect(applyAppearance).toHaveBeenCalledExactlyOnceWith({ appTheme: "light" });

    server.kill();
    await flush();
    settings.appTheme = "system";
    clock.advance(500);
    await flush();
    expect(applyAppearance.mock.calls).toEqual([[{ appTheme: "light" }], [{ appTheme: "system" }]]);
  });

  it("serves shell.screenshot / browser / install / quit with the 2.x app ops and answers shell.done", async () => {
    const server = new FakeServer();
    const app = vi.fn<AppFn>(async (op, args) => {
      if (op === "screenshot") return { ok: true, file: "/shots/window.png" };
      if (op === "browser") return { ok: true, data: { echoed: JSON.parse(args.request) } };
      if (op === "installRelease") return { ok: false, error: "no newer release" };
      return { ok: true };
    });
    const { c } = client(server, app);
    c.start();
    await c.ready();
    await flush();
    server.send({ t: "shell.screenshot", req: "s1" });
    server.send({ t: "shell.browser", req: "s2", args: { request: JSON.stringify({ op: "tabs" }), extra: "dropped" } });
    server.send({ t: "shell.install", req: "s3" });
    server.send({ t: "shell.quit", req: "s4" });
    await flush();
    expect(app.mock.calls).toEqual([["screenshot", {}], ["browser", { request: "{\"op\":\"tabs\"}" }], ["installRelease", {}], ["quit", {}]]);
    expect(dones(server)).toEqual([
      { t: "shell.done", req: "s1", ok: true, file: "/shots/window.png" },
      { t: "shell.done", req: "s2", ok: true, data: { echoed: { op: "tabs" } } },
      { t: "shell.done", req: "s3", ok: false, error: "no newer release" },
      { t: "shell.done", req: "s4", ok: true },
    ]);
  });

  it("a failing app op, or a window with none, answers ok: false", async () => {
    const server = new FakeServer();
    const { c } = client(server, async () => { throw new Error("no window"); });
    c.start();
    await c.ready();
    await flush();
    server.send({ t: "shell.screenshot", req: "s1" });
    await flush();
    expect(dones(server)).toEqual([{ t: "shell.done", req: "s1", ok: false, error: "no window" }]);

    const bare = new FakeServer();
    const second = client(bare);
    second.c.start();
    await second.c.ready();
    await flush();
    bare.send({ t: "shell.quit", req: "q1" });
    await flush();
    expect(dones(bare)).toEqual([{ t: "shell.done", req: "q1", ok: false, error: "This window cannot do that." }]);
  });

  it("serves shell.seal and shell.open with options.seal, and refuses when absent or throwing (M6-06)", async () => {
    const server = new FakeServer();
    const seal = vi.fn<NonNullable<CoreClientOptions["seal"]>>((op, text) =>
      op === "seal" ? `sealed:${Buffer.from(text, "utf8").toString("base64")}` : Buffer.from(text.slice("sealed:".length), "base64").toString("utf8"),
    );
    const { c, audit } = client(server, undefined, { seal });
    c.start();
    await c.ready();
    await flush();
    server.send({ t: "shell.seal", req: "k1", text: "s3cret" });
    server.send({ t: "shell.open", req: "k2", sealed: "sealed:czNjcmV0" });
    await flush();
    expect(seal.mock.calls).toEqual([["seal", "s3cret"], ["open", "sealed:czNjcmV0"]]);
    expect(dones(server)).toEqual([
      { t: "shell.done", req: "k1", ok: true, data: { sealed: "sealed:czNjcmV0" } },
      { t: "shell.done", req: "k2", ok: true, data: { text: "s3cret" } },
    ]);
    expect(audit.join("\n")).not.toContain("s3cret");

    const throwing = new FakeServer();
    const second = client(throwing, undefined, { seal: () => { throw new Error("keychain locked"); } });
    second.c.start();
    await second.c.ready();
    await flush();
    throwing.send({ t: "shell.seal", req: "k3", text: "s3cret" });
    throwing.send({ t: "shell.open", req: "k4", sealed: "sealed:czNjcmV0" });
    await flush();
    expect(dones(throwing)).toEqual([
      { t: "shell.done", req: "k3", ok: false, error: "keychain locked" },
      { t: "shell.done", req: "k4", ok: false, error: "keychain locked" },
    ]);

    const bare = new FakeServer();
    const third = client(bare);
    third.c.start();
    await third.c.ready();
    await flush();
    bare.send({ t: "shell.seal", req: "k5", text: "s3cret" });
    bare.send({ t: "shell.open", req: "k6", sealed: "sealed:czNjcmV0" });
    await flush();
    expect(dones(bare)).toEqual([
      { t: "shell.done", req: "k5", ok: false, error: "This window cannot keep secrets." },
      { t: "shell.done", req: "k6", ok: false, error: "This window cannot keep secrets." },
    ]);
  });

  it("starts botlingd when nothing listens on the socket, at most once every 10 s", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blv3-"));
    try {
      const launch = vi.fn();
      const c = new ServerClient(
        { script: "/build/out/core/main.cjs", env: { BOTLING_APP_DATA_DIR: dir, BOTLING_SERVER_SOCKET: join(dir, "none.sock") }, onEvent: () => undefined, audit: () => undefined },
        { storage: () => new MemoryFeStorage(), clock: new FakeClock(), readToken: () => "t".repeat(32), launch },
      );
      clients.push(c);
      c.start();
      await c.ready();
      await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
      await flush();
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops during storage acquisition, disposes the late link once, and never dials", async () => {
    const storage = new MemoryFeStorage();
    const close = vi.spyOn(storage, "close");
    let completeLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => { completeLoad = resolve; });
    let loadStarted!: () => void;
    const loading = new Promise<void>((resolve) => { loadStarted = resolve; });
    const load = storage.load.bind(storage);
    vi.spyOn(storage, "load").mockImplementation(async () => {
      loadStarted();
      await loadGate;
      return load();
    });
    const dial = vi.fn(new FakeServer().dial);
    const c = new ServerClient(
      { script: "/build/out/core/main.cjs", env: {}, onEvent: () => {}, audit: () => {} },
      { storage: () => storage, dial },
    );
    clients.push(c);
    c.start();
    await loading;
    await c.stop();
    completeLoad();
    await c.ready();
    await c.stop();
    expect(c.linkForTests).toBeNull();
    expect(dial).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("releases the window's adapter, reads, shell replies and storage together", async () => {
    const server = new FakeServer();
    const storage = new MemoryFeStorage();
    const close = vi.spyOn(storage, "close");
    let finishApp!: (answer: { ok: boolean }) => void;
    const appResult = new Promise<{ ok: boolean }>((resolve) => { finishApp = resolve; });
    const app = vi.fn(() => appResult);
    const audit = vi.fn();
    const c = new ServerClient(
      { script: "/build/out/core/main.cjs", env: {}, onEvent: () => {}, audit, app },
      { dial: server.dial, storage: () => storage, clock: new FakeClock(), feVersion: "3.0.0" },
    );
    clients.push(c);
    c.start();
    await c.ready();
    await flush();
    server.send({ t: "shell.screenshot", req: "late" });
    await flush();
    expect(app).toHaveBeenCalledOnce();
    let seenRead!: () => void;
    const receivedRead = new Promise<void>((resolve) => { seenRead = resolve; });
    server.onMessage = (message) => { if (message.t === "req" && message.cmd.type === "settings.get") seenRead(); };
    const read = c.request({ type: "settings.get" });
    await receivedRead;
    const link = c.linkForTests!;
    await Promise.all([c.stop(), c.stop()]);
    expect(link["listeners"].size).toBe(0);
    await expect(read).resolves.toMatchObject({ ok: false, error: { code: "core_unavailable" } });
    expect(server.connected).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
    finishApp({ ok: true });
    await flush();
    expect(dones(server)).toEqual([]);
    expect(audit).not.toHaveBeenCalled(); // C11 would resume the shell fiber and audit a late answer
  });

  it("settles requests waiting for the first attach when the window closes", async () => {
    const server = new FakeServer();
    server.refuse = true;
    const { c } = client(server);
    c.start();
    await c.ready();
    const snapshot = c.request({ type: "chat.snapshot" });
    const settings = c.request({ type: "settings.get" });
    await c.stop();
    for (const request of [snapshot, settings]) {
      await expect(request).resolves.toMatchObject({ ok: false, error: { code: "core_unavailable" } });
    }
  });

  it("C5 start is single-flight while acquiring and while connected", async () => {
    const server = new FakeServer();
    const storage = vi.fn(() => new MemoryFeStorage());
    const dial = vi.fn(server.dial);
    const c = new ServerClient(
      { script: "/build/out/core/main.cjs", env: {}, onEvent: () => {}, audit: () => {} },
      { storage, dial, feVersion: "3.0.0" },
    );
    clients.push(c);
    c.start();
    c.start();
    await c.ready();
    c.start();
    await c.ready();
    expect(storage).toHaveBeenCalledOnce();
    expect(dial).toHaveBeenCalledOnce();
  });

  it("C6 releases storage when FeLink.open fails", async () => {
    const storage = new MemoryFeStorage();
    vi.spyOn(storage, "load").mockRejectedValue(new Error("load failed"));
    const close = vi.spyOn(storage, "close");
    const audit = vi.fn();
    const c = new ServerClient(
      { script: "/build/out/core/main.cjs", env: {}, onEvent: () => {}, audit },
      { storage: () => storage },
    );
    clients.push(c);
    c.start();
    await c.ready();
    expect(close).toHaveBeenCalledOnce();
    expect(audit).toHaveBeenCalledWith("server link did not open: load failed");
  });

  it.each(["write", "close"] as const)("C7/P3 waits for a stuck %s only until the shutdown deadline", async (phase) => {
    const server = new FakeServer();
    const storage = new MemoryFeStorage();
    const clock = new FakeClock();
    const audit = vi.fn();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const close = vi.spyOn(storage, "close");
    if (phase === "close") close.mockReturnValue(held);
    const c = new ServerClient(
      { script: "/build/out/core/main.cjs", env: {}, onEvent: () => {}, audit },
      { storage: () => storage, dial: server.dial, clock, feVersion: "3.0.0" },
    );
    clients.push(c);
    c.start();
    await c.ready();
    await flush();
    const link = c.linkForTests!;
    let write: Promise<unknown> | undefined;
    if (phase === "write") {
      storage.gate = () => held;
      write = link.submit("bot:b1", { type: "chat.react", botId: "b1", messageId: "m1", emoji: "👍", present: true });
    }
    const settled = vi.fn();
    const stopping = c.stop().then(settled);
    try {
      clock.advance(2_999);
      await flush();
      expect(settled).not.toHaveBeenCalled();
      expect(server.connected).toBe(false);
      expect(close).toHaveBeenCalledTimes(phase === "close" ? 1 : 0);
      clock.advance(1);
      await flush();
      expect(settled).toHaveBeenCalledOnce();
      expect(audit).toHaveBeenCalledWith("server link shutdown timed out");
    } finally {
      release();
    }
    await stopping;
    await write;
    await flush();
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([false, true])("P5 restarts after stop, including while opening (%s)", async (stopWhileOpening) => {
    const server = new FakeServer();
    const storage = vi.fn(() => new MemoryFeStorage());
    const dial = vi.fn(server.dial);
    const c = new ServerClient(
      { script: "/build/out/core/main.cjs", env: {}, onEvent: () => {}, audit: () => {} },
      { storage, dial, feVersion: "3.0.0" },
    );
    clients.push(c);
    c.start();
    if (!stopWhileOpening) await c.ready();
    const stopping = c.stop();
    c.start();
    await stopping;
    await c.ready();
    expect(storage).toHaveBeenCalledTimes(2);
    expect(dial).toHaveBeenCalledTimes(stopWhileOpening ? 1 : 2);
  });

  it.each(["writing", "waiting"] as const)("R5/R6 settles a renderer command still %s on stop", async (phase) => {
    const server = new FakeServer();
    server.peerTargets.add("bot:b1");
    server.partitioned = true;
    const storage = new MemoryFeStorage();
    const c = new ServerClient(
      { script: "/build/out/core/main.cjs", env: {}, onEvent: () => {}, audit: () => {} },
      { storage: () => storage, dial: server.dial, clock: new FakeClock(), feVersion: "3.0.0" },
    );
    clients.push(c);
    c.start();
    await c.ready();
    await flush();
    let release!: () => void;
    let writing!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const writeStarted = new Promise<void>((resolve) => { writing = resolve; });
    if (phase === "writing") storage.gate = () => { writing(); return held; };
    const settled = vi.fn();
    const request = c.request({ type: "chat.react", botId: "b1", messageId: "m1", emoji: "👍", present: true }).then(settled);
    if (phase === "writing") await writeStarted;
    else {
      await flush();
      expect(server.copies).toHaveLength(1);
      expect(settled).not.toHaveBeenCalled();
    }
    const stopping = c.stop();
    release();
    await stopping;
    await flush();
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({
      ok: false, error: { code: "core_unavailable", message: "The window is closing." },
    }));
    await request;
  });

  it("paths: botlingd's folder, socket and token under the app data; the server build beside the core build", () => {
    expect(serverPaths({ BOTLING_APP_DATA_DIR: "/d" })).toEqual({ serverDir: "/d/server", socket: "/d/server/botlingd.sock", token: "/d/server/botlingd.token", feStorage: "/d/electron/fe-link.sqlite" });
    expect(serverPaths({ BOTLING_APP_DATA_DIR: "/d", BOTLING_SERVER_DATA_DIR: "/s", BOTLING_SERVER_SOCKET: "/k.sock" })).toMatchObject({ serverDir: "/s", socket: "/k.sock", token: "/s/botlingd.token" });
    expect(serverScriptFor("/b/out/core/main.cjs")).toBe("/b/out/server/main.cjs");
  });

  it("the v3 window never opens the 2.x data folder", () => {
    expect(v3DataDir("/r", {})).toEqual({ ok: true, dataDir: "/r/.data-v3" });
    expect(v3DataDir("/r", { BOTLING_DATA_DIR: "/x" })).toEqual({ ok: true, dataDir: "/x" });
    expect(v3DataDir("/r", { BOTLING_DATA_DIR: "/r/.data" }).ok).toBe(false);
  });
});

describe("unix socket dial", () => {
  let server: Server | null = null;
  let dir: string | null = null;
  afterEach(() => { server?.close(); server = null; if (dir) rmSync(dir, { recursive: true, force: true }); dir = null; });

  it("frames go both ways as length-prefixed JSON, whatever the chunking", async () => {
    dir = mkdtempSync(join(tmpdir(), "blv3-"));
    const path = join(dir, "s.sock");
    const got: string[] = [];
    let peer!: Socket;
    server = createServer((socket) => {
      peer = socket;
      const splitter = new FrameSplitter();
      socket.on("data", (chunk) => {
        const split = splitter.push(new Uint8Array(chunk));
        if (split.ok) for (const frame of split.frames) got.push(new TextDecoder().decode(frame));
      });
    });
    await new Promise<void>((done) => server!.listen(path, done));
    const frames: string[] = [];
    let opened = false;
    let closed: string | undefined;
    const socket = unixDial({ path })({ open: () => { opened = true; }, frame: (f) => frames.push(typeof f === "string" ? f : new TextDecoder().decode(f)), close: (d) => { closed = d ?? "?"; } });
    await vi.waitFor(() => expect(opened).toBe(true));
    socket.send("{\"t\":\"ping\"}");
    await vi.waitFor(() => expect(got).toEqual(["{\"t\":\"ping\"}"]));
    const a = packFrame("{\"a\":1}");
    const b = packFrame("{\"b\":\"ü\"}");
    const both = new Uint8Array([...a, ...b]);
    // The first chunk is flushed to the kernel (write callback) and the event loop turns once before the rest goes out, so the
    // dial sees two separate reads.
    await new Promise<void>((flushed) => peer.write(both.slice(0, 3), () => flushed()));
    await new Promise((r) => setImmediate(r));
    peer.write(both.slice(3));
    await vi.waitFor(() => expect(frames).toEqual(["{\"a\":1}", "{\"b\":\"ü\"}"]));
    const peerClosed = once(peer, "close");
    socket.close();
    expect(closed).toBe("closed by the front end");
    await peerClosed;
    expect(server.listening).toBe(true);
  });

  it("no server: the dial closes and reports ENOENT", async () => {
    dir = mkdtempSync(join(tmpdir(), "blv3-"));
    const codes: string[] = [];
    let closed = false;
    unixDial({ path: join(dir, "missing.sock"), onError: (e) => codes.push(String(e.code)) })({ open: () => undefined, frame: () => undefined, close: () => { closed = true; } });
    await vi.waitFor(() => expect(closed).toBe(true));
    expect(codes).toEqual(["ENOENT"]);
  });
});

describe("builds", () => {
  const inputsOf = async (entry: string, plugins: import("esbuild").Plugin[] = []) => {
    const result = await build({
      absWorkingDir: root, preserveSymlinks: true, bundle: true, platform: "node", format: "cjs", target: "node22",
      entryPoints: [join(root, entry)], outfile: join(root, "out/unused.cjs"), write: false, metafile: true, external: ["electron", "original-fs"], logLevel: "silent", plugins,
    });
    return Object.keys(result.metafile!.inputs);
  };

  it("the unified Botling 3 main bundles src/main/main.ts directly with ServerClient and guard", async () => {
    const inputs = await inputsOf("src/main-v3/main.ts");
    expect(inputs).toContain("src/main/main.ts");
    expect(inputs).toContain("src/main-v3/server-client.ts");
    expect(inputs).toContain("src/main-v3/guard.ts");
    expect(inputs).not.toContain("src/main/core-client.ts");
  }, 60_000);
});

describe("the window's plugin web parts", () => {
  const refOf = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
  const made: string[] = [];
  afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  function dataDir(files: Record<string, string> = {}): string {
    const dir = mkdtempSync(join(tmpdir(), "botling-bundles-"));
    made.push(dir);
    mkdirSync(join(dir, "plugin-bundles"));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, "plugin-bundles", name), text);
    return dir;
  }
  const never: () => Promise<string> = () => new Promise(() => undefined);

  it("reads a plugin's web part from botlingd's folder by the hash its row names, never asking the session (a local session drops content.ticket)", async () => {
    const code = "export const note = 'Note tab';";
    const dir = dataDir({ [refOf(code).slice("sha256:".length)]: code });
    const asked: unknown[] = [];
    const fetch = localBundleFetcher(dir, (request) => { asked.push(request); return never(); });
    expect(await fetch({ plugin: "botling.note", ref: refOf(code) })).toBe(code);
    expect(asked).toEqual([]);
  });

  it("leaves what is not the hash's bytes (a missing file, other bytes, a link, a ref that is not a hash) to the fallback", async () => {
    const code = "real bytes";
    const hex = refOf(code).slice("sha256:".length);
    const other = refOf("another").slice("sha256:".length);
    const dir = dataDir({ [hex]: "tampered bytes" });
    symlinkSync(join(dir, "plugin-bundles", hex), join(dir, "plugin-bundles", other));
    const asked: string[] = [];
    const fetch = localBundleFetcher(dir, async (request) => { asked.push(request.ref); return "from the session"; });
    expect(await fetch({ plugin: "a", ref: refOf(code) })).toBe("from the session");
    expect(await fetch({ plugin: "a", ref: refOf("another") })).toBe("from the session");
    expect(await fetch({ plugin: "a", ref: refOf("missing") })).toBe("from the session");
    expect(await fetch({ plugin: "a", ref: "sha256:../../etc/passwd" })).toBe("from the session");
    expect(asked).toHaveLength(4);
  });

  it("refuses a file of the right hash that is not UTF-8 text, never handing it to the session", async () => {
    const bytes = Buffer.from([0xff, 0xfe, 0xfd]);
    const ref = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    const dir = dataDir();
    writeFileSync(join(dir, "plugin-bundles", ref.slice("sha256:".length)), bytes);
    await expect(localBundleFetcher(dir, never)({ plugin: "a", ref })).rejects.toThrow(/not UTF-8/);
  });

  it("a symlink named by the right hash that points outside the folder to the right bytes is not followed (the fallback is asked)", async () => {
    const code = "export const outside = true;";
    const hex = refOf(code).slice("sha256:".length);
    const dir = dataDir();
    const elsewhere = mkdtempSync(join(tmpdir(), "botling-outside-"));
    made.push(elsewhere);
    writeFileSync(join(elsewhere, "real.js"), code);
    symlinkSync(join(elsewhere, "real.js"), join(dir, "plugin-bundles", hex));
    const asked: string[] = [];
    const fetch = localBundleFetcher(dir, async (request) => { asked.push(request.ref); return "from the session"; });
    expect(await fetch({ plugin: "a", ref: refOf(code) })).toBe("from the session");
    expect(asked).toEqual([refOf(code)]);
  });

  it("serves a web part of exactly the size cap and leaves one byte more to the fallback", async () => {
    const atCap = "a".repeat(MAX_BUNDLE_BYTES);
    const over = "b".repeat(MAX_BUNDLE_BYTES + 1);
    const dir = dataDir({ [refOf(atCap).slice("sha256:".length)]: atCap, [refOf(over).slice("sha256:".length)]: over });
    const asked: string[] = [];
    const fetch = localBundleFetcher(dir, async (request) => { asked.push(request.ref); return "from the session"; });
    expect(await fetch({ plugin: "a", ref: refOf(atCap) })).toBe(atCap);
    expect(asked).toEqual([]);
    expect(await fetch({ plugin: "a", ref: refOf(over) })).toBe("from the session");
    expect(asked).toEqual([refOf(over)]);
  });

  it("the window's own wiring: with the default deps the frames' web parts come from the data folder and no content.ticket is ever sent (a local session drops it)", async () => {
    const panel = "export const panel = 'Note tab from disk';";
    const web = "export const web = 'chat frame part from disk';";
    const dir = dataDir({ [refOf(panel).slice("sha256:".length)]: panel, [refOf(web).slice("sha256:".length)]: web });
    const server = new FakeServer();
    server.onMessage = (message: Message) => {
      if (message.t !== "req") return;
      const answer = (result: unknown) => server.send({ t: "res", req: message.req, ok: true, result });
      if (message.cmd.type === "chat.snapshot") answer({ epoch: "server", seq: 0, bots: [], imported: null, components: {}, plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null }, chat: null });
      else if (message.cmd.type === "plugins.panel") answer({ title: "t", source: "SERVER-PANEL", settings: {} });
      else if (message.cmd.type === "plugins.web") answer({ specs: [{ name: "botling.web", version: "1", source: "SERVER-WEB", styles: [], settings: {}, commands: [] }] });
      else answer({});
      // content.ticket is not a req: nothing here would answer it, as on the real local session.
    };
    const { c } = client(server, undefined, { env: { BOTLING_APP_DATA_DIR: "/app-data", BOTLING_SERVER_DATA_DIR: dir } });
    c.start();
    await c.ready();
    await flush();
    await c.request({ type: "chat.snapshot" } as never, "snap");
    const row = (code: string) => ({
      codeHash: "h", author: "user", grants: {}, files: { web: refOf(code) },
      manifest: { tier: "read", reads: [], requests: [], owns: [], provides: [], requires: [], uses: [], clients: [], needsShell: [] },
    });
    server.sendWire({ t: "rows", stream: SRV_STREAM, logId: "incown01", after: 0, to: 3, rows: [{ key: "plugin:botling.note", rev: 2, body: row(panel) }, { key: "plugin:botling.web", rev: 3, body: row(web) }], more: false });
    await flush();
    const shown = await Promise.race([
      Promise.all([c.request({ type: "plugins.panel", name: "botling.note", panel: "botling.note.tab" }, "p1"), c.request({ type: "plugins.web" }, "w1")]),
      // CS-08: fixed delay kept — a deadline guard, not a wait: the race resolves as soon as both answers are in; the timer only turns a hang into a clear failure.
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000)),
    ]);
    expect(shown).not.toBeNull();
    const [panelAnswer, webAnswer] = shown!;
    expect(panelAnswer).toMatchObject({ ok: true, result: { source: panel } });
    expect(webAnswer).toMatchObject({ ok: true, result: { specs: [{ name: "botling.web", source: web }] } });
    expect(server.received.filter((message) => String(message.t) === "content.ticket")).toEqual([]);
  });
});
