// Local unpacked candidate smoke. BOTLING_PACKAGED_PROFILE=v4 and BOTLING_TEST_ALLOW_FOCUS=1 select it.
import { spawn, spawnSync } from "node:child_process";
import { extractFile, listPackage } from "@electron/asar";
import { FuseV1Options, getCurrentFuseWire } from "@electron/fuses";
import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BotlingdProcess, mainBotOf, ScriptClient, testRoot } from "../botlingd-harness";
import { desktop, until } from "../helpers";

const product = "Botling 4 Candidate";
const appId = "io.github.william1010121.Botling4Candidate";
const version = process.env.BOTLING_V4_VERSION || "4.0.0-alpha.1";
const appBundle = process.env.BOTLING_PACKAGED_APP ?? join(desktop, "dist", "v4", "mac-arm64", `${product}.app`);
const binary = join(appBundle, "Contents", "MacOS", product);
const releasedServer = process.env.BOTLING_PACKAGED_V3_SERVER;

test.skip(process.platform !== "darwin", "The local candidate smoke currently uses the macOS bundle.");
test("the local V4 candidate owns its metadata, bundle, and isolated server", async () => {
  const resources = join(appBundle, "Contents", "Resources");
  expect(existsSync(binary), "build --v4 --dir or set BOTLING_PACKAGED_APP").toBe(true);
  const asar = join(resources, "app.asar");
  const pkg = JSON.parse(extractFile(asar, "package.json").toString());
  expect(pkg).toMatchObject({ appId, version, main: "out/main-v3/main.cjs", botlingV4Candidate: true });
  expect(existsSync(join(resources, "app-update.yml"))).toBe(false);
  expect(listPackage(asar, { isPack: false })).toContain("/out/t3/t3-providers.mjs");
  const plist = join(appBundle, "Contents", "Info.plist");
  const id = spawnSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", plist], { encoding: "utf8" });
  expect(id.status, id.stderr).toBe(0);
  expect(id.stdout.trim()).toBe(appId);
  const signing = spawnSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", appBundle], { encoding: "utf8" });
  expect(signing.status, signing.stderr).toBe(0);
  const fuses = await getCurrentFuseWire(binary);
  expect(fuses[FuseV1Options.RunAsNode]).toBe(48);

  const root = testRoot("v4-pkg");
  const home = join(root, "home");
  const old = join(root, "synthetic-v3");
  const data = join(root, "candidate");
  const server = join(data, "server");
  mkdirSync(home);
  mkdirSync(old);
  writeFileSync(join(old, "version-marker"), "Synthetic V3 data.", { flag: "wx" });
  const env = {
    HOME: home, TMPDIR: root, PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    BOTLING_V4_CANDIDATE_DIR: data, BOTLING_SERVER_PORT: "0", BOTLING_SERVER_BACKUP_CHECK_MS: "0",
    BOTLING_DATA_DIR: old, BOTLING_APP_DATA_DIR: old, BOTLING_SERVER_DATA_DIR: old,
    BOTLING_SERVER_SOCKET: join(old, "unrelated.sock"), BOTLING_UPDATE_CHANNEL: "v3",
    ELECTRON_RUN_AS_NODE: "1",
  };
  const daemon = spawn(binary, ["--use-mock-keychain", "--botlingd", "start"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  daemon.stdout.on("data", data => { output += data.toString(); });
  daemon.stderr.on("data", data => { output += data.toString(); });
  const exited = new Promise<number | null>(resolve => daemon.once("close", resolve));
  const client = new ScriptClient("synthetic-v4-package");
  try {
    await until(() => {
      if (daemon.exitCode !== null) throw new Error(`V4 candidate exited ${daemon.exitCode}: ${output}`);
      return output.includes("ready ");
    }, { timeout: 30_000, what: "packaged V4 server ready" });
    await client.connect(join(server, "botlingd.sock"), readFileSync(join(server, "botlingd.token"), "utf8").trim());
    expect(await client.req({ type: "chat.snapshot", botId: mainBotOf(server) })).toMatchObject({ ok: true });
    expect(existsSync(join(data, "daemon-electron"))).toBe(true);
    expect(readdirSync(old)).toEqual(["version-marker"]);
    expect(readFileSync(join(old, "version-marker"), "utf8")).toBe("Synthetic V3 data.");
    client.close();
    daemon.kill("SIGTERM");
    await until(() => daemon.exitCode !== null || daemon.signalCode !== null, { timeout: 10_000, what: "packaged V4 server stopped" });
    expect(await exited).toBe(0);
    expect(existsSync(join(server, "botlingd.sock"))).toBe(false);
  } finally {
    client.close();
    if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGKILL");
    await exited;
    rmSync(root, { recursive: true, force: true });
  }
});

test("the packaged window starts its daemon beside V3 and both candidate processes exit cleanly", async () => {
  test.skip(!releasedServer, "Set BOTLING_PACKAGED_V3_SERVER to the built released V3 server.");
  const root = testRoot("v4-win");
  const home = join(root, "home");
  const old = join(root, "v3");
  const data = join(root, "v4");
  const server = join(data, "server");
  const socket = join(server, "botlingd.sock");
  const listener = join(server, "botlingd.listen.json");
  const saved = { checkedAt: 1, newer: {
    version: "9.0.0", name: "Synthetic release", url: "https://github.com/william1010121/Botling/releases/tag/v9.0.0",
    publishedAt: null, asset: null,
  } };
  mkdirSync(home);
  mkdirSync(data);
  writeFileSync(join(data, "updates.json"), JSON.stringify(saved), { flag: "wx" });
  const v3 = new BotlingdProcess(old, { HOME: home, BOTLING_SERVER_BACKUP_CHECK_MS: "0" }, releasedServer);
  const oldClient = new ScriptClient("packaged-v3-control");
  const candidateClient = new ScriptClient("packaged-v4-control");
  let browser: Browser | undefined;
  let app: ReturnType<typeof spawn> | undefined;
  let exited: Promise<number | null> | undefined;
  let env: NodeJS.ProcessEnv | undefined;
  try {
    await v3.ready(30_000);
    const v3Port = readListener(old).port;
    const oldHello = await oldClient.connect(v3.socket, v3.token);
    env = {
      HOME: home, TMPDIR: root, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", BOTLING_HIDDEN: "1",
      BOTLING_V4_CANDIDATE_DIR: data, BOTLING_SERVER_BACKUP_CHECK_MS: "0",
      BOTLING_DATA_DIR: old, BOTLING_APP_DATA_DIR: old, BOTLING_SERVER_DATA_DIR: old,
      BOTLING_SERVER_SOCKET: v3.socket, BOTLING_SERVER_PORT: String(v3Port), BOTLING_UPDATE_CHANNEL: "v3",
    };
    app = spawn(binary, ["--use-mock-keychain", "--remote-debugging-port=0"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    app.stdout?.on("data", chunk => { output += chunk.toString(); });
    app.stderr?.on("data", chunk => { output += chunk.toString(); });
    exited = new Promise(resolve => app!.once("close", resolve));
    const endpoint = await until(() => {
      if (app?.exitCode !== null) throw new Error(`V4 window exited ${app?.exitCode}: ${output}`);
      return /DevTools listening on (ws:\/\/\S+)/.exec(output)?.[1];
    }, { timeout: 30_000, what: "packaged window DevTools" });
    browser = await chromium.connectOverCDP(endpoint);
    const page = await until(() => browser?.contexts().flatMap(ctx => ctx.pages())
      .find(candidate => candidate.url() === "app://botling/index.html"), {
      timeout: 30_000, what: "packaged V4 window",
    });
    await page.waitForSelector('.shell[data-ready="1"]', { state: "attached", timeout: 30_000 });
    await until(() => existsSync(socket) && existsSync(listener), { timeout: 15_000, what: "window's candidate daemon" });
    const candidateListener = readListener(server);
    expect(candidateListener.port).not.toBe(v3Port);
    const hello = await candidateClient.connect(socket, readFileSync(join(server, "botlingd.token"), "utf8").trim());
    expect(hello.serverId).not.toBe(oldHello.serverId);
    expect(await candidateClient.req({ type: "chat.snapshot", botId: mainBotOf(server) })).toMatchObject({ ok: true });
    expect(await fetch(`http://127.0.0.1:${candidateListener.port}/v3/`).then(response => response.status)).toBe(200);
    expect(await post(page, { type: "updates.check", manual: true })).toMatchObject({
      ok: true, result: { current: version, enabled: false, newer: null, checkedAt: null },
    });
    expect(JSON.parse(readFileSync(join(data, "updates.json"), "utf8"))).toEqual(saved);
    expect(existsSync(join(data, "electron"))).toBe(true);
    expect(existsSync(join(data, "daemon-electron"))).toBe(true);
    await browser.close();
    browser = undefined;
    candidateClient.close();
    app.kill("SIGTERM");
    await until(() => app?.exitCode !== null || app?.signalCode !== null, { timeout: 15_000, what: "candidate window quit" });
    expect(await exited).toBe(0);
    // Window quit detaches. Stop the candidate daemon through its packaged CLI.
    expect(readListener(server).port).toBe(candidateListener.port);
    const stopped = stopCandidate(env);
    expect(stopped.status, stopped.stderr).toBe(0);
    expect(stopped.stdout).toContain(`botlingd (pid ${candidateListener.pid}) stopped.`);
    await until(() => !existsSync(socket) && !existsSync(listener), {
      timeout: 10_000, what: "candidate daemon cleaned up its routes",
    });
    expect(readListener(old).port).toBe(v3Port);
    expect(await oldClient.req({ type: "chat.snapshot", botId: mainBotOf(old) })).toMatchObject({ ok: true });
  } finally {
    candidateClient.close();
    oldClient.close();
    await browser?.close().catch(() => {});
    if (app?.exitCode === null && app.signalCode === null) {
      app.kill("SIGTERM");
      await until(() => app?.exitCode !== null || app?.signalCode !== null, { timeout: 10_000, what: "window teardown" })
        .catch(() => { app?.kill("SIGKILL"); });
    }
    await exited;
    if (env && existsSync(socket)) stopCandidate(env);
    await v3.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

function stopCandidate(env: NodeJS.ProcessEnv) {
  return spawnSync(binary, ["--use-mock-keychain", "--botlingd", "stop"], { env, timeout: 15_000, encoding: "utf8" });
}

function readListener(dir: string): { port: number; pid: number } {
  const state = JSON.parse(readFileSync(join(dir, "botlingd.listen.json"), "utf8")) as {
    address: string; port: number; pid: number; error?: string;
  };
  expect(state.error).toBeUndefined();
  expect(state.address).toBe("127.0.0.1");
  expect(state.port).toBeGreaterThan(0);
  expect(state.pid).toBeGreaterThan(0);
  return state;
}

function post(page: Page, cmd: Record<string, unknown>) {
  return page.evaluate(({ id, cmd }) => new Promise(resolve => {
    const bridge = (window as unknown as { botling: {
      subscribe: (listener: (message: { id?: string }) => void) => () => void;
      post: (message: { v: number; id: string; cmd: Record<string, unknown> }) => void;
    } }).botling;
    const off = bridge.subscribe(message => {
      if (message?.id === id) { clearTimeout(expire); off(); resolve(message); }
    });
    const expire = setTimeout(() => { off(); resolve(null); }, 5000);
    bridge.post({ v: 10, id, cmd });
  }), { id: "candidate-smoke-updates", cmd });
}
