import { ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { pilotOrigin, pilotPage } from "../../src/contract/pilot-wire";
import { localPilotConnection, pilotConnections } from "../../src/main-v3/pilot/connections";
import { pilotIpc } from "../../src/main-v3/pilot/ipc";
import { pilotShellAssets } from "../../src/main-v3/pilot/overrides";
import { deferred, flush } from "../kernel-driver";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn<typeof import("node:child_process").spawn>(),
  groupAlive: vi.fn<(pid: number) => boolean>(),
  signalGroup: vi.fn(),
}));
vi.mock("node:child_process", async (load) => ({
  ...await load<typeof import("node:child_process")>(), spawn: mocks.spawn,
}));
vi.mock("../../src/core/process/kill-tree", () => ({ groupAlive: mocks.groupAlive, signalGroup: mocks.signalGroup }));
const { sidecarSpec, startSidecar } = await import("../../src/main-v3/pilot/sidecar");

const dirs: string[] = [];
function fixture() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "pilot-hot-")));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  mocks.spawn.mockReset();
  mocks.groupAlive.mockReset();
  mocks.signalGroup.mockReset();
});

it("loads only a complete private shell override behind the exact bundled CSP", async () => {
  const profile = fixture();
  const bundled = join(profile, "bundled");
  const override = join(profile, "pilot-overrides");
  mkdirSync(bundled);
  mkdirSync(override, { mode: 0o700 });
  for (const file of ["index.html", "index.js", "index.css"]) writeFileSync(join(bundled, file), "bundle " + file);
  for (const file of ["index.html", "pilot.js", "pilot.css", "secret"]) writeFileSync(join(override, file), "override " + file, { mode: 0o600 });
  const response = (url: string, method = "GET") => assets.serve(new Request(url, { method }));
  const bundle = await pilotShellAssets(bundled).serve(new Request(pilotPage));
  const assets = pilotShellAssets(bundled, override);
  const page = await response(pilotPage);
  expect(await page?.text()).toBe("override index.html");
  expect(page?.headers.get("Content-Security-Policy")).toBe(bundle?.headers.get("Content-Security-Policy"));
  expect(page?.headers.get("Content-Security-Policy")).toBe([
    "default-src 'none'", "script-src 'self'", "style-src 'self'", "base-uri 'none'", "form-action 'none'",
    "img-src data:", "frame-ancestors 'none'", "frame-src botling-pilot-frame: botling-pilot-html:",
  ].join("; "));
  expect(await (await response(pilotOrigin + "/index.js"))?.text()).toBe("override pilot.js");
  expect(await (await response(pilotOrigin + "/index.css"))?.text()).toBe("override pilot.css");
  for (const path of ["/secret", "/pilot.js", "/../secret", "/%2e%2e%2findex.js", "/index.js?other", "/index.html/"]) {
    expect(await response(pilotOrigin + path)).toBeUndefined();
  }
  expect(await response(pilotPage, "POST")).toBeUndefined();

  chmodSync(override, 0o755);
  assets.refresh();
  expect(await (await response(pilotPage))?.text()).toBe("bundle index.html");
  chmodSync(override, 0o700);
  rmSync(join(override, "pilot.js"));
  symlinkSync(join(bundled, "index.js"), join(override, "pilot.js"));
  assets.refresh();
  expect(await (await response(pilotPage))?.text()).toBe("bundle index.html");

  const valid = join(profile, "valid");
  mkdirSync(valid, { mode: 0o700 });
  for (const file of ["index.html", "pilot.js", "pilot.css"]) writeFileSync(join(valid, file), "override " + file, { mode: 0o600 });
  rmSync(override, { recursive: true });
  symlinkSync(valid, override);
  assets.refresh();
  expect(await (await response(pilotPage))?.text()).toBe("bundle index.html");
});

it("uses the bundled shell for absent, partial and failed overrides and reports failures once", async () => {
  vi.useFakeTimers();
  const profile = fixture();
  const bundled = join(profile, "bundled");
  const override = join(profile, "pilot-overrides");
  mkdirSync(bundled);
  writeFileSync(join(bundled, "index.html"), "bundled");
  const assets = pilotShellAssets(bundled, override);
  const page = async () => (await assets.serve(new Request(pilotPage)))?.text();
  expect(assets.shellNotice()).toBeUndefined();
  expect(await page()).toBe("bundled");

  mkdirSync(override, { mode: 0o700 });
  writeFileSync(join(override, "index.html"), "override", { mode: 0o600 });
  writeFileSync(join(override, "pilot.js"), "", { mode: 0o600 });
  writeFileSync(join(override, "pilot.css"), "style", { mode: 0o600 });
  assets.refresh();
  expect(assets.shellNotice()).toBe("incomplete");
  expect(await page()).toBe("bundled");
  writeFileSync(join(override, "pilot.js"), "script");
  assets.refresh();
  const reload = vi.fn();
  assets.watchBoot(reload);
  assets.shellMounted();
  await vi.runAllTimersAsync();
  expect(reload).not.toHaveBeenCalled();
  expect(await page()).toBe("override");

  assets.watchBoot(reload);
  await vi.runAllTimersAsync();
  expect(reload).toHaveBeenCalledOnce();
  expect(assets.bootFailed()).toBe(false);
  expect(assets.shellNotice()).toBe("boot-failed");
  expect(await page()).toBe("bundled");
});

function bootFixture() {
  const profile = fixture();
  const bundled = join(profile, "bundled");
  const override = join(profile, "pilot-overrides");
  mkdirSync(bundled);
  mkdirSync(override, { mode: 0o700 });
  writeFileSync(join(bundled, "index.html"), "bundled");
  for (const name of ["index.html", "pilot.js", "pilot.css"]) {
    writeFileSync(join(override, name), "override", { mode: 0o600 });
  }
  return { assets: pilotShellAssets(bundled, override), bundled };
}

it("does not quit when the boot timeout reload aborts the initial navigation", async () => {
  vi.useFakeTimers();
  const { assets, bundled } = bootFixture();
  const quit = vi.fn();
  const initialLoad = deferred<void>();
  const startup = initialLoad.promise.catch(() => assets.initialLoadFailed(quit));
  assets.watchBoot(() => initialLoad.reject(new Error("ERR_ABORTED")));
  await vi.runAllTimersAsync();
  await startup;
  expect(assets.shellNotice()).toBe("boot-failed");
  expect(await (await assets.serve(new Request(pilotPage)))?.text()).toBe("bundled");
  expect(quit).not.toHaveBeenCalled();

  pilotShellAssets(bundled).initialLoadFailed(quit);
  expect(quit).toHaveBeenCalledOnce();
});

it("ignores a boot failure signal after the override shell mounted", async () => {
  const { assets } = bootFixture();
  const reload = vi.fn();
  assets.watchBoot(reload);
  assets.shellMounted();
  expect(assets.bootFailed()).toBe(false);
  expect(reload).not.toHaveBeenCalled();
  expect(assets.shellNotice()).toBeUndefined();
  expect(await (await assets.serve(new Request(pilotPage)))?.text()).toBe("override");
});

it("chooses a validated local Core entry point and otherwise uses the packaged or development runtime", () => {
  const profile = fixture();
  const override = join(profile, "core-override");
  const src = join(override, "src");
  const entry = join(src, "daemon.ts");
  const locations = { profile, state: profile, workspace: profile };
  const env = { BOTLING_CORE_V5_ROOT: join(profile, "dev") };
  const bundled = join(profile, "bundled");
  const node = join(bundled, "bin", "node");
  const packaged = () => sidecarSpec(env, bundled, locations, node);
  const dev = () => sidecarSpec(env, bundled, locations);

  expect(packaged().args[0]).toBe(join(bundled, "src", "daemon.ts"));
  expect(dev().args[0]).toBe(join(profile, "dev", "src", "daemon.ts"));
  mkdirSync(override, { mode: 0o700 });
  mkdirSync(src, { mode: 0o700 });
  writeFileSync(entry, "", { mode: 0o600 });
  expect(packaged()).toMatchObject({ program: node, args: [entry, "--desktop"] });
  expect(dev().args[0]).toBe(entry);

  chmodSync(override, 0o755);
  expect(packaged().args[0]).toBe(join(bundled, "src", "daemon.ts"));
  chmodSync(override, 0o700);
  chmodSync(entry, 0o666);
  expect(packaged().args[0]).toBe(join(bundled, "src", "daemon.ts"));
  rmSync(src, { recursive: true });
  const outside = join(profile, "other");
  mkdirSync(outside);
  writeFileSync(join(outside, "daemon.ts"), "");
  symlinkSync(outside, src);
  expect(packaged().args[0]).toBe(join(bundled, "src", "daemon.ts"));
});

function socket() {
  return {
    post: vi.fn(), asset: vi.fn(), html: vi.fn(), attachment: vi.fn(), close: vi.fn(), subscribe: vi.fn(), reconnect: vi.fn(async () => true),
  };
}

function daemon(pid: number) {
  return Object.assign(new ChildProcess(), { pid, stdin: new PassThrough(), stdout: new PassThrough() });
}

const daemonSpec = sidecarSpec({}, "/core", { state: "/state", workspace: "/workspace" });
const readyLine = "Botling core listening on Unix socket\n";
const uncleanExits = [
  { reason: "exit code 1", code: 1, signal: null },
  { reason: "SIGKILL", code: null, signal: "SIGKILL" },
] as const;

const frame = { url: pilotPage };
const owner = { sender: { id: 1, mainFrame: frame }, senderFrame: frame };
const inventory = { machines: [{ id: "local", label: "Local" }], defaultMachine: "local" };

function wiredUpdates(pool: ReturnType<typeof pilotConnections>) {
  const updates = {
    reloadUi: vi.fn(), restartCore: pool.restartLocalSidecar, close: vi.fn(pool.close), relaunch: vi.fn(), exit: vi.fn(),
  };
  const ipc = pilotIpc(1, { connect: pool.connect, post: vi.fn(), inventory, updates });
  return { ipc, updates };
}

it("reloads only the owner UI and leaves the same sidecar and socket subscribed", async () => {
  const client = socket();
  const stop = vi.fn(async () => {});
  const start = vi.fn(() => ({ stop, ready: Promise.resolve(true) }));
  const pool = pilotConnections(() => localPilotConnection(client, start), vi.fn());
  const { ipc, updates } = wiredUpdates(pool);
  pool.connect("local");
  await flush();

  const child = { ...owner, senderFrame: { ...frame } };
  expect(() => ipc.reloadUi(child)).toThrow();
  await expect(ipc.restartCore(child)).rejects.toThrow();
  ipc.reloadUi(owner);
  expect(updates.reloadUi).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledOnce();
  expect(stop).not.toHaveBeenCalled();
  expect(client.close).not.toHaveBeenCalled();
  expect(client.subscribe).toHaveBeenCalledOnce();
  expect(pool.get("local")).toBe(client);
  await pool.close();
});

it("only accepts a boot signal from the current Pilot page and returns the fallback notice in inventory", () => {
  const shellMounted = vi.fn();
  const ipc = pilotIpc(1, { connect: vi.fn(), post: vi.fn(), inventory, updates: {
    reloadUi: vi.fn(), restartCore: vi.fn(), close: vi.fn(), relaunch: vi.fn(), exit: vi.fn(),
    shellMounted, shellNotice: () => "incomplete",
  } });
  expect(() => ipc.shellMounted({ ...owner, senderFrame: { ...frame } })).toThrow();
  expect(shellMounted).not.toHaveBeenCalled();
  ipc.shellMounted(owner);
  expect(shellMounted).toHaveBeenCalledOnce();
  expect(ipc.machines(owner)).toEqual({ ...inventory, shellNotice: "incomplete" });
});

it("opens only allowlisted web links and reveals existing local files from the owning Pilot frame", async () => {
  const shell = { openExternal: vi.fn(async (_url: string) => {}), showItemInFolder: vi.fn() };
  const ipc = pilotIpc(1, { connect: vi.fn(), post: vi.fn(), inventory, shell });
  const link = "https://example.com/path";
  const otherPage = { url: pilotOrigin + "/untrusted.html" };
  const externalPage = { url: "https://example.com/index.html" };
  for (const event of [
    { ...owner, senderFrame: null },
    { ...owner, senderFrame: { ...frame } },
    { ...owner, sender: { ...owner.sender, id: 2 } },
    { sender: { id: 1, mainFrame: otherPage }, senderFrame: otherPage },
    { sender: { id: 1, mainFrame: externalPage }, senderFrame: externalPage },
  ]) await expect(ipc.openExternal(event, link)).rejects.toThrow("Pilot shell is unavailable.");

  for (const bad of [undefined, {}, "", "https:example.com", "https://", " https://example.com",
    "https://example.com/line\nfeed", "https://example.com/\\two", "https://user:pass@example.com",
    "file://remotehost/share", "javascript://example.com", "data://example.com", "vbscript://example.com",
    "https://example.com/" + "a".repeat(8192)]) {
    await expect(ipc.openExternal(owner, bad)).rejects.toThrow("Invalid Pilot link.");
  }
  const folder = mkdtempSync(join(tmpdir(), "pilot-link-"));
  dirs.push(folder);
  const file = join(folder, "local 檔案.md");
  writeFileSync(file, "# Local file");
  for (const target of [pathToFileURL(folder).href, pathToFileURL(join(folder, "missing")).href,
    pathToFileURL(file).href + "%2Fchild"]) {
    await expect(ipc.openExternal(owner, target)).rejects.toThrow("Pilot file is unavailable.");
  }
  expect(shell.openExternal).not.toHaveBeenCalled();
  expect(shell.showItemInFolder).not.toHaveBeenCalled();
  await ipc.openExternal(owner, link);
  await ipc.openExternal(owner, "http://example.net/path");
  const max = link + "a".repeat(8192 - link.length);
  await ipc.openExternal(owner, max);
  expect(shell.openExternal.mock.calls).toEqual([[link], ["http://example.net/path"], [max]]);
  await ipc.openExternal(owner, pathToFileURL(file).href);
  expect(shell.showItemInFolder).toHaveBeenCalledExactlyOnceWith(realpathSync.native(file));
});

it("coalesces core restarts until both the old leader and its process group are gone", async () => {
  vi.useFakeTimers();
  const client = socket();
  const child = daemon(41001);
  const replacement = daemon(41002);
  mocks.spawn.mockReturnValueOnce(child).mockReturnValueOnce(replacement);
  mocks.groupAlive.mockReturnValue(true);
  const pool = pilotConnections(() => localPilotConnection(client, () => startSidecar(daemonSpec)), vi.fn());
  pool.connect("local");
  child.stdout.write(readyLine);
  const first = pool.restartLocalSidecar(() => true);
  const duplicate = pool.restartLocalSidecar(() => true);
  expect(first).toBe(duplicate);

  await vi.advanceTimersByTimeAsync(20);
  expect(mocks.spawn).toHaveBeenCalledOnce();
  Object.assign(child, { exitCode: 0 });
  child.emit("exit", 0, null);
  await vi.advanceTimersByTimeAsync(20);
  expect(mocks.groupAlive).toHaveBeenCalledWith(child.pid);
  expect(mocks.spawn).toHaveBeenCalledOnce();

  mocks.groupAlive.mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(20);
  expect(mocks.spawn).toHaveBeenCalledTimes(2);
  expect(mocks.spawn).toHaveBeenLastCalledWith(daemonSpec.program, daemonSpec.args, expect.objectContaining({ detached: true }));
  replacement.stdout.write(readyLine);
  await first;
  expect(client.subscribe).toHaveBeenCalledOnce();
  expect(client.close).not.toHaveBeenCalled();
  expect(pool.get("local")).toBe(client);
  Object.assign(replacement, { exitCode: 0 });
  replacement.emit("exit", 0, null);
  await pool.close();
});

it("subscribes to the managed Core after a late listening announcement", async () => {
  vi.useFakeTimers();
  const client = socket();
  const child = daemon(41001);
  mocks.spawn.mockReturnValueOnce(child);
  const audit = vi.fn();
  const emit = vi.fn();
  const sidecar = startSidecar(daemonSpec, audit);
  const pool = pilotConnections(() => localPilotConnection(client, () => sidecar), emit);
  pool.connect("local");

  await vi.advanceTimersByTimeAsync(15_001);
  expect(await sidecar.ready).toBe(false);
  expect(client.subscribe).not.toHaveBeenCalled();
  expect(audit).not.toHaveBeenCalled();
  expect(emit).not.toHaveBeenCalled();
  child.stdout.write(readyLine);
  expect(await sidecar.listening).toBe(true);
  expect(client.subscribe).toHaveBeenCalledOnce();
  Object.assign(child, { exitCode: 0 });
  child.emit("exit", 0, null);
  child.emit("close", 0, null);
  await pool.close();
});

it("reports an unclean exit for a standalone Core that started after the wait deadline", async () => {
  vi.useFakeTimers();
  const child = daemon(41001);
  mocks.spawn.mockReturnValueOnce(child);
  const sidecar = startSidecar(daemonSpec);
  await vi.advanceTimersByTimeAsync(15_001);
  expect(await sidecar.ready).toBe(false);

  child.stdout.write(readyLine);
  expect(await sidecar.listening).toBe(true);
  Object.assign(child, { exitCode: 1 });
  child.emit("exit", 1, null);
  await expect(sidecar.stop()).rejects.toThrow("Pilot core shutdown did not confirm worker cleanup.");
});

it.each(uncleanExits)("reports $reason once and lets Core restart on retry", async ({ code, signal }) => {
  const child = daemon(41001);
  const replacement = daemon(41002);
  const replacementStarted = deferred();
  mocks.spawn.mockReturnValueOnce(child).mockImplementationOnce(() => {
    replacementStarted.resolve();
    return replacement;
  });
  mocks.groupAlive.mockReturnValue(false);
  const client = socket();
  const pool = pilotConnections(() => localPilotConnection(client, () => startSidecar(daemonSpec)), vi.fn());
  const { ipc } = wiredUpdates(pool);
  pool.connect("local");
  child.stdout.write(readyLine);
  Object.assign(child, { exitCode: code });
  child.emit("exit", code, signal);

  await expect(ipc.restartCore(owner)).rejects.toThrow("Pilot core shutdown did not confirm worker cleanup.");
  expect(mocks.groupAlive).toHaveBeenCalledWith(child.pid);
  expect(mocks.spawn).toHaveBeenCalledOnce();

  const retry = ipc.restartCore(owner);
  await Promise.race([replacementStarted.promise, retry]);
  replacement.stdout.write(readyLine);
  await expect(retry).resolves.toBeUndefined();
  expect(mocks.spawn).toHaveBeenCalledTimes(2);
  expect(pool.get("local")).toBe(client);
  Object.assign(replacement, { exitCode: 0 });
  replacement.emit("exit", 0, null);
  await pool.close();
});

it.each(uncleanExits)("reports $reason once and lets App restart on retry", async ({ code, signal }) => {
  const child = daemon(41001);
  mocks.spawn.mockReturnValueOnce(child);
  mocks.groupAlive.mockReturnValue(false);
  const client = socket();
  const open = vi.fn(() => localPilotConnection(client, () => startSidecar(daemonSpec)));
  const pool = pilotConnections(open, vi.fn());
  const { ipc, updates } = wiredUpdates(pool);
  pool.connect("local");
  child.stdout.write(readyLine);
  Object.assign(child, { exitCode: code });
  child.emit("exit", code, signal);

  await expect(ipc.restartApp(owner)).rejects.toThrow("Pilot connection cleanup failed.");
  expect(mocks.groupAlive).toHaveBeenCalledWith(child.pid);
  expect(updates.relaunch).not.toHaveBeenCalled();
  expect(updates.exit).not.toHaveBeenCalled();
  pool.connect("local");
  expect(open).toHaveBeenCalledOnce();

  await expect(ipc.restartApp(owner)).resolves.toBeUndefined();
  expect(client.close).toHaveBeenCalledOnce();
  expect(updates.relaunch).toHaveBeenCalledOnce();
  expect(updates.exit).toHaveBeenCalledExactlyOnceWith(0);
  expect(mocks.spawn).toHaveBeenCalledOnce();
});

it("only retries failed stops and reuses pending and successful pool close promises", async () => {
  const retiring = deferred();
  const localStop = vi.fn(async () => {}).mockReturnValueOnce(retiring.promise);
  const remoteStop = vi.fn(async () => {});
  const pool = pilotConnections((id) => ({ client: socket(), stop: id === "local" ? localStop : remoteStop }), vi.fn());
  pool.connect("local");
  pool.connect("remote");

  const closing = pool.close();
  expect(pool.close()).toBe(closing);
  retiring.reject(new Error("process group exit was not confirmed"));
  await expect(closing).rejects.toThrow("Pilot connection cleanup failed.");

  const retry = pool.close();
  expect(retry).not.toBe(closing);
  await retry;
  expect(pool.close()).toBe(retry);
  expect(localStop).toHaveBeenCalledTimes(2);
  expect(remoteStop).toHaveBeenCalledOnce();
});

it("does not start a replacement when the pool closes during retirement", async () => {
  const retiring = deferred();
  const stop = vi.fn(() => retiring.promise);
  const start = vi.fn(() => ({ stop, ready: Promise.resolve(true) }));
  const pool = pilotConnections(() => localPilotConnection(socket(), start), vi.fn());
  pool.connect("local");

  const restarting = pool.restartLocalSidecar(() => true);
  expect(stop).toHaveBeenCalledOnce();
  const closing = pool.close();
  retiring.resolve();
  await expect(restarting).rejects.toThrow("Pilot core restart is unavailable.");
  await closing;
  expect(start).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
});

it("stops the replacement when the pool closes while readiness is pending", async () => {
  const ready = deferred<boolean>();
  const replacementStarted = deferred();
  const stopReplacement = vi.fn(async () => {});
  const start = vi.fn(() => {
    replacementStarted.resolve();
    return { stop: stopReplacement, ready: ready.promise };
  }).mockReturnValueOnce({ stop: vi.fn(async () => {}), ready: Promise.resolve(true) });
  const pool = pilotConnections(() => localPilotConnection(socket(), start), vi.fn());
  pool.connect("local");

  const restarting = pool.restartLocalSidecar(() => true);
  await Promise.race([replacementStarted.promise, restarting]);
  await pool.close();
  expect(stopReplacement).toHaveBeenCalledOnce();
  ready.resolve(true);
  await expect(restarting).rejects.toThrow("Pilot core could not restart.");
  expect(start).toHaveBeenCalledTimes(2);
});

it("refuses a core replacement if its IPC owner changes during retirement", async () => {
  const retiring = deferred<void>();
  const start = vi.fn(() => ({ stop: () => retiring.promise, ready: Promise.resolve(true) }));
  const pool = pilotConnections(() => localPilotConnection(socket(), start), vi.fn());
  const { ipc } = wiredUpdates(pool);
  const original = { url: pilotPage };
  const event = { sender: { id: 1, mainFrame: original }, senderFrame: original };
  pool.connect("local");
  const replacing = ipc.restartCore(event);
  event.sender.mainFrame = { url: pilotPage };
  retiring.resolve();
  await expect(replacing).rejects.toThrow();
  expect(start).toHaveBeenCalledOnce();
  await pool.close();
});

it("closes the pool before relaunch and exit, and never restarts on a non-owner frame", async () => {
  const closing = deferred<void>();
  const pool = pilotConnections(() => ({ client: socket(), stop: () => closing.promise }), vi.fn());
  const { ipc, updates } = wiredUpdates(pool);
  pool.connect("local");
  const wrongUrl = { url: pilotOrigin + "/settings" };
  for (const refused of [
    { ...owner, senderFrame: null },
    { ...owner, senderFrame: { ...frame } },
    { ...owner, sender: { ...owner.sender, id: 2 } },
    { sender: { id: 1, mainFrame: wrongUrl }, senderFrame: wrongUrl },
  ]) await expect(ipc.restartApp(refused)).rejects.toThrow();
  expect(updates.close).not.toHaveBeenCalled();
  const restart = ipc.restartApp(owner);
  const repeated = ipc.restartApp(owner);
  expect(updates.close).toHaveBeenCalledOnce();
  expect(updates.relaunch).not.toHaveBeenCalled();
  expect(updates.exit).not.toHaveBeenCalled();
  closing.resolve();
  await Promise.all([restart, repeated]);
  expect(updates.relaunch).toHaveBeenCalledOnce();
  expect(updates.exit).toHaveBeenCalledExactlyOnceWith(0);
  expect(updates.relaunch).toHaveBeenCalledBefore(updates.exit);
});

it("rechecks the owner after the pool drains and permits retry from the new owner", async () => {
  const closing = deferred<void>();
  const stop = vi.fn(() => closing.promise);
  const pool = pilotConnections(() => ({ client: socket(), stop }), vi.fn());
  const { ipc, updates } = wiredUpdates(pool);
  const original = { url: pilotPage };
  const event = { sender: { id: 1, mainFrame: original }, senderFrame: original };
  pool.connect("local");
  const restarting = ipc.restartApp(event);
  event.sender.mainFrame = { url: pilotPage };
  closing.resolve();
  await expect(restarting).rejects.toThrow();
  expect(updates.relaunch).not.toHaveBeenCalled();
  expect(updates.exit).not.toHaveBeenCalled();
  await ipc.restartApp({ ...event, senderFrame: event.sender.mainFrame });
  expect(stop).toHaveBeenCalledOnce();
  expect(updates.relaunch).toHaveBeenCalledOnce();
});
