// The app's developer mode (settings.json, read at each scan that finds a push) is what lets a pushed built-in plugin run: the core hands
// it to the plugins (CorePluginWorld.pluginOptions().developerMode), and a core with the mode off runs the build's own copy.
import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Core } from "../../src/core/server";
import { writeSettings } from "../../src/core/settings";
import { Layout } from "../../src/core/store/workspace";
import { placeOverride } from "../../scripts/push-builtin-plugin.mjs";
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

it("uses a valid pushed agent command's guide and skills in a running core, then restores both when Developer mode turns off", async () => {
  const appData = tempDir("pushed-command");
  const dir = join(appData, "server");
  const builtIns = join(appData, "shipped");
  const docs = "skills/pages/guide.md";
  const writePlugin = (root: string, message: string) => {
    const folder = join(root, "acme.pages");
    mkdirSync(join(folder, "skills", "pages"), { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({
      name: "acme.pages", version: "1.0.0", engines: { ccb: "^2.0.0" },
      ccb: { contributes: { skills: "skills", agentCommands: [{ id: "acme.pages.make", script: "make-page.cjs", flag: "--make-page", docs }] } },
    }));
    writeFileSync(join(folder, "make-page.cjs"), `// ${message}\n`);
    writeFileSync(join(folder, docs), message);
    writeFileSync(join(folder, "skills", "pages", "SKILL.md"), `---\nname: pages\ndescription: ${message}\n---\n`);
    return folder;
  };
  writePlugin(builtIns, "shipped");
  mkdirSync(dir, { recursive: true });
  writeSettings(Layout.settings(dir), { developerMode: true });
  const made = new Core({
    dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
    plugins: { node: null, hostScript: "", sealer: null, builtIns },
  });
  const command = made.plugins.agentCommands()[0]!;
  expect(made.skillPlace(command.plugin, join(builtIns, "acme.pages", "skills"), false)).toBe(join(builtIns, "acme.pages", "skills"));
  expect(existsSync(join(dir, "plugin-guides", "acme.pages"))).toBe(false);
  const guide = made.commandGuide(command);
  expect(readFileSync(guide, "utf8")).toBe("shipped");
  placeOverride({ built: writePlugin(join(appData, "rebuilt"), "pushed"), name: "acme.pages", root: join(dir, "builtin-overrides") });
  made.scanComponents();
  expect(readFileSync(guide, "utf8")).toBe("pushed");
  const skillRoot = join(dir, "plugin-guides", "acme.pages", "skills");
  expect(made.agentWiring().skillRoots).toContain(skillRoot);
  expect(readFileSync(join(skillRoot, "pages", "SKILL.md"), "utf8")).toContain("description: pushed");

  made.changeSetting({ key: "developerMode", value: false });
  expect(readFileSync(guide, "utf8")).toBe("shipped");
});
