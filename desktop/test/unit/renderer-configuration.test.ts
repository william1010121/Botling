import { afterEach, expect, it } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { rendererFiles } from "../../src/main/renderer-loading";
import { readRendererConfiguration, rendererAppData, rendererConfigPath, writeRendererConfiguration } from "../../renderer-config.mjs";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "botling-renderer-config-")); roots.push(home);
  const directory = join(home, "stable-renderer"), env = { ...process.env, HOME: home,
    APPDATA: join(home, "roaming"), XDG_CONFIG_HOME: join(home, "config") };
  const appData = rendererAppData(process.platform, env, home), path = rendererConfigPath(appData);
  mkdirSync(directory);
  for (const name of ["index.html", "renderer.js", "styles.css", "chat.html", "chat.js", "chat.css", "frame.css"])
    writeFileSync(join(directory, name), "placeholder");
  const root = join(home, "installed-version-one");
  const command = (...args: string[]) => spawnSync(process.execPath, [resolve("scripts/renderer-configure.mjs"), ...args], { env, encoding: "utf8" });
  return { home, root, directory, env, appData, path, command };
}
it("renderer:configure enables, reports, and disables the saved output directory without deleting assets", () => {
  const f = fixture();
  expect(readRendererConfiguration(f.appData)).toEqual({ path: f.path });
  const enable = f.command("--enable", `--outdir=${f.directory}`);
  expect(enable.status, enable.stderr).toBe(0);
  expect(JSON.parse(readFileSync(f.path, "utf8"))).toEqual({ version: 1, enabled: true, directory: f.directory });
  expect(readRendererConfiguration(f.appData)).toEqual({ path: f.path, directory: f.directory });
  // Source/test instances keep their checkout assets unless explicitly launched with an override.
  expect(rendererFiles(f.root, false, []).directory).toBe(join(f.root, "out/renderer"));
  expect(rendererFiles(f.root, false, [`--botling-renderer-dir=${f.directory}`]).directory).toBe(f.directory);
  const status = f.command("--status");
  expect(status.status).toBe(0); expect(status.stdout).toContain(f.directory);
  const disable = f.command("--disable");
  expect(disable.status, disable.stderr).toBe(0);
  expect(readRendererConfiguration(f.appData)).toEqual({ path: f.path });
  expect(existsSync(join(f.directory, "renderer.js"))).toBe(true);
});
it("renderer build without arguments uses the explicitly configured stable output, independent of checkout output", () => {
  const f = fixture(); writeRendererConfiguration(f.appData, f.directory);
  const result = spawnSync(process.execPath, [resolve("scripts/renderer-dev.mjs")], { env: f.env, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(f.directory);
  expect(readFileSync(join(f.directory, "renderer.js"), "utf8").length).toBeGreaterThan(1000);
  expect(readFileSync(join(f.directory, "index.html"), "utf8")).toContain('<div id="root">');
});
it("renderer watch without launch arguments publishes to the saved stable output and exits without starting an app", async () => {
  const f = fixture(); writeRendererConfiguration(f.appData, f.directory);
  const watcher = spawn(process.execPath, [resolve("scripts/renderer-dev.mjs"), "--watch"], { env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(watcher, "close");
  let stdout = "", stderr = "";
  watcher.stdout.on("data", chunk => { stdout += chunk; });
  watcher.stderr.on("data", chunk => { stderr += chunk; });
  try {
    await expect.poll(() => stdout, { timeout: 5000 }).toContain(`[renderer] ready: ${f.directory}`);
    expect(stderr).toBe("");
  } finally {
    watcher.kill("SIGTERM");
    await closed;
  }
});
it("missing, malformed, unsupported and unavailable configured output warns and falls back", () => {
  const f = fixture();
  expect(readRendererConfiguration(f.appData).warning).toBeUndefined();
  mkdirSync(resolve(f.path, ".."), { recursive: true });
  for (const contents of ["{bad json", JSON.stringify({ version: 2, enabled: true, directory: f.directory }),
    JSON.stringify({ version: 1, enabled: "true", directory: f.directory }),
    JSON.stringify({ version: 1, enabled: true, directory: "relative/worktree" }),
    JSON.stringify({ version: 1, enabled: true, directory: join(f.home, "deleted-output") })]) {
    writeFileSync(f.path, contents);
    const result = readRendererConfiguration(f.appData);
    expect(result.directory).toBeUndefined();
    expect(result.warning).toBeTruthy();
  }
  writeRendererConfiguration(f.appData, f.directory);
  rmSync(join(f.directory, "chat.js"));
  const missing = readRendererConfiguration(f.appData);
  expect(missing.warning).toContain("Missing renderer asset chat.js");
  expect(missing.directory).toBeUndefined();
});
it("packaged launches ignore both a valid/malformed config and explicit CLI flags", () => {
  const f = fixture(); writeRendererConfiguration(f.appData, f.directory);
  for (const config of [readFileSync(f.path, "utf8"), "{bad json"]) {
    writeFileSync(f.path, config);
    expect(rendererFiles(f.root, true, [`--botling-renderer-dir=${f.directory}`])).toEqual({
      directory: join(f.root, "out/renderer"),
      development: false,
    });
  }
});
it("invalid enable commands preserve an existing opt-in instead of silently selecting another checkout", () => {
  const f = fixture(); writeRendererConfiguration(f.appData, f.directory);
  const before = readFileSync(f.path, "utf8");
  for (const args of [["--enable"], ["--enable", "--outdir=relative"], ["--enable", "--outdir=/nonexistent/renderer"], ["--disable", "--outdir=/nonexistent"]]) {
    expect(f.command(...args).status).not.toBe(0);
    expect(readFileSync(f.path, "utf8")).toBe(before);
  }
});
it("Node commands locate the same platform app-data root as the native loader", () => {
  expect(rendererAppData("darwin", {}, "/home/dev")).toBe("/home/dev/Library/Application Support");
  expect(rendererAppData("linux", { XDG_CONFIG_HOME: "/custom/config" }, "/home/dev")).toBe("/custom/config");
  expect(rendererAppData("linux", {}, "/home/dev")).toBe("/home/dev/.config");
  expect(rendererAppData("win32", { APPDATA: "/custom/roaming" }, "/home/dev")).toBe("/custom/roaming");
});
