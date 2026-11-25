// Local unpacked candidate smoke. BOTLING_PACKAGED_PROFILE=v4 and BOTLING_TEST_ALLOW_FOCUS=1 select it.
import { spawn, spawnSync } from "node:child_process";
import { extractFile, listPackage } from "@electron/asar";
import { FuseV1Options, getCurrentFuseWire } from "@electron/fuses";
import { expect, test } from "@playwright/test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mainBotOf, ScriptClient, testRoot } from "../botlingd-harness";
import { desktop, until } from "../helpers";

const product = "Botling 4 Candidate";
const appId = "io.github.william1010121.Botling4Candidate";
const version = process.env.BOTLING_V4_VERSION || "4.0.0-alpha.1";
const appBundle = process.env.BOTLING_PACKAGED_APP ?? join(desktop, "dist", "v4", "mac-arm64", `${product}.app`);
const binary = join(appBundle, "Contents", "MacOS", product);

test.skip(process.platform !== "darwin", "The local candidate smoke currently uses the macOS bundle.");
test("the local V4 candidate owns its metadata, bundle, and isolated server", async () => {
  const resources = join(appBundle, "Contents", "Resources");
  expect(existsSync(binary), "build --v4 --dir or set BOTLING_PACKAGED_APP").toBe(true);
  const asar = join(resources, "app.asar");
  const pkg = JSON.parse(extractFile(asar, "package.json").toString());
  expect(pkg).toMatchObject({ appId, version, main: "out/main-v3/main.cjs", botlingV4Candidate: true });
  expect(existsSync(join(resources, "app-update.yml"))).toBe(false);
  expect(listPackage(asar)).toContain("/out/t3/t3-providers.mjs");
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
