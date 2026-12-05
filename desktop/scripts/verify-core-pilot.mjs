import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extractFile } from "@electron/asar";
import { tierOneCorePlugins } from "./stage-core-pilot.mjs";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.env.BOTLING_DIST_DIR || join(desktop, "dist-pilot"));
if (!process.argv.includes("--verify-only")) {
  const env = { ...process.env, BOTLING_DIST_DIR: output, CSC_IDENTITY_AUTO_DISCOVERY: "false" };
  for (const name of Object.keys(env)) {
    if (/^(CSC_|APPLE_)/.test(name) && name !== "CSC_IDENTITY_AUTO_DISCOVERY") delete env[name];
  }
  execFileSync(process.execPath, [join(desktop, "scripts/package.mjs"), "--dir", "--pilot"], { env, cwd: desktop, stdio: "inherit" });
}
const appName = "Botling Core Pilot";
const app = [process.arch === "arm64" ? "mac-arm64" : "mac", ""]
  .map((folder) => join(output, folder, appName + ".app", "Contents"))
  .find((folder) => existsSync(join(folder, "Resources", "app.asar")));
assert.ok(app, "Unpacked Core Pilot not found");
const resources = join(app, "Resources");
const archive = join(resources, "app.asar");
const pkg = JSON.parse(extractFile(archive, "package.json"));
assert.equal(pkg.main, "out/main-v3/pilot.cjs");
for (const file of [pkg.main, "out/preload/pilot.cjs", "out/pilot/index.html", "out/pilot/index.css", "out/pilot/index.js"]) {
  assert.ok(extractFile(archive, file).length, file);
}
const core = join(resources, "core-runtime");
accessSync(join(core, "bin", "node"), constants.X_OK);
accessSync(join(core, "node_modules", "drizzle-orm", "package.json"), constants.R_OK);
accessSync(join(core, "node_modules", "esbuild", "bin", "esbuild"), constants.X_OK);
assert.deepEqual(readdirSync(join(core, "plugins")).sort(), [...tierOneCorePlugins].sort());

const stdout = execFileSync(join(app, "MacOS", appName), ["--core-pilot-smoke"], {
  cwd: "/", env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME }, encoding: "utf8", timeout: 75_000,
  stdio: ["ignore", "pipe", "inherit"],
});
const result = stdout.split("\n").find((line) => line.startsWith("CORE_PILOT_SMOKE "));
assert.ok(result, "Bundled Electron renderer did not receive plugins through its preload");
assert.deepEqual(JSON.parse(result.slice("CORE_PILOT_SMOKE ".length)).map(({ pluginId }) => pluginId).sort(),
  [...tierOneCorePlugins].sort());
console.log(`Verified ${appName} (asar, standalone Node, SQLite, Unix/SSE, renderer/preload, ${tierOneCorePlugins.length} plugins and shutdown).`);
