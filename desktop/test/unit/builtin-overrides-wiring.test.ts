// The app's developer mode (settings.json, read at each scan that finds a push) is what lets a pushed built-in plugin run: the core hands
// it to the plugins (CorePluginWorld.pluginOptions().developerMode), and a core with the mode off runs the build's own copy.
import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Core } from "../../src/core/server";
import { writeSettings } from "../../src/core/settings";
import { Layout } from "../../src/core/store/workspace";
import { placeOverride } from "../../scripts/push-builtin-plugin.mjs";
import { runBuildReportCommand } from "../../src/main-v3/report-cli";
import { tempDir } from "../helpers";

function core(settings: Record<string, unknown> | null) {
  const dir = tempDir("overrides-wiring");
  mkdirSync(dir, { recursive: true });
  if (settings) writeSettings(Layout.settings(dir), settings);
  const made = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit: () => {}, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
  return { dir, made, options: () => (made as any).corePluginWorld.pluginOptions() };
}

describe("the developer mode the core gives its plugins", () => {
  it("is off with no settings file, off when settings say so, on when settings say so, and read again at each ask", async () => {
    expect(core(null).options().developerMode()).toBe(false);
    expect(core({ developerMode: false }).options().developerMode()).toBe(false);
    const on = core({ developerMode: true });
    expect(on.options().developerMode()).toBe(true);
    writeSettings(Layout.settings(on.dir), { developerMode: false });
    expect(on.options().developerMode()).toBe(false);
    writeFileSync(Layout.settings(on.dir), "{ not json");
    expect(on.options().developerMode()).toBe(false);
  });
});

it("uses a valid pushed report command and its guide in a running core, then restores both when Developer mode turns off", async () => {
  const appData = tempDir("pushed-report");
  const dir = join(appData, "server");
  const builtIns = join(appData, "shipped");
  const docs = "skills/report/guide.md";
  const writeReport = (root: string, message: string) => {
    const folder = join(root, "botling.report");
    mkdirSync(join(folder, "skills", "report"), { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({
      name: "botling.report", version: "1.0.0", engines: { ccb: "^2.0.0" },
      ccb: { contributes: { skills: "skills", agentCommands: [{ id: "botling.report.build", script: "build-report.cjs", flag: "--build-report", docs }] } },
    }));
    writeFileSync(join(folder, "build-report.cjs"), `exports.runCli = (_, io) => { io.stdout(${JSON.stringify(message)}); return 0; };`);
    writeFileSync(join(folder, docs), message);
    writeFileSync(join(folder, "skills", "report", "SKILL.md"), `---\nname: report\ndescription: ${message}\n---\n`);
    return folder;
  };
  writeReport(builtIns, "shipped");
  mkdirSync(dir, { recursive: true });
  writeSettings(Layout.settings(dir), { developerMode: true });
  const made = new Core({
    dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
    plugins: { node: null, hostScript: "", sealer: null, builtIns },
  });
  const command = made.plugins.agentCommands()[0]!;
  expect(made.skillPlace(command.plugin, join(builtIns, "botling.report", "skills"), false)).toBe(join(builtIns, "botling.report", "skills"));
  expect(existsSync(join(dir, "plugin-guides", "botling.report"))).toBe(false);
  const guide = made.commandGuide(command);
  const run = async (env: NodeJS.ProcessEnv = { BOTLING_APP_DATA_DIR: appData }) => {
    let out = "";
    expect(await runBuildReportCommand([], builtIns, env, { stdout: (s) => { out += s; }, stderr: () => {} })).toBe(0);
    return out;
  };
  expect(await run()).toBe("shipped");
  expect(readFileSync(guide, "utf8")).toBe("shipped");
  placeOverride({ built: writeReport(join(appData, "rebuilt"), "pushed"), name: "botling.report", root: join(dir, "builtin-overrides") });
  expect(await run()).toBe("pushed");
  expect(await run({ BOTLING_SERVER_DATA_DIR: dir, BOTLING_APP_DATA_DIR: join(appData, "other") })).toBe("pushed");
  made.scanComponents();
  expect(readFileSync(guide, "utf8")).toBe("pushed");
  const skillRoot = join(dir, "plugin-guides", "botling.report", "skills");
  expect(made.agentWiring().skillRoots).toContain(skillRoot);
  expect(readFileSync(join(skillRoot, "report", "SKILL.md"), "utf8")).toContain("description: pushed");

  made.changeSetting({ key: "developerMode", value: false });
  expect(await run()).toBe("shipped");
  expect(readFileSync(guide, "utf8")).toBe("shipped");
});
