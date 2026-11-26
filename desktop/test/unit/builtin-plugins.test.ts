// First-party plugins (plugin-platform.md §3.4, step M11): desktop/builtin-plugins/ is built into
// out/builtin-plugins/ and shipped beside app.asar. The registry reads them before the library, as 1.x's
// `builtIns` root: listed first, on until you turn them off, never pending, and a library plugin of the same
// name replaces one. ccb-latex goes through the ordinary web-part path, botling.cards brings the web preview
// card, botling.design keeps /design in the / menu as words, and botling.chat-extras brings image groups, the
// fold of a long message and paste chips to the chat page.
import { beforeAll, describe, expect, it } from "vitest";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { desktop, tempDir } from "../helpers";
import { checkPlugin } from "../../src/core/plugins/manifest";
import { appCommandScript } from "../../src/core/plugins/app-command";
import { PluginRegistry } from "../../src/core/plugins/registry";
import { MemorySecretStore } from "../../src/core/plugins/secrets";
import { commandSurfaces } from "../../src/core/plugins/commands";
import { prepareLibrary } from "../../src/core/maintainer";
import { moveSettingsToPlugins, readSettings, writeSettings } from "../../src/core/settings";
import { pluginGuide } from "../../src/core/maintainer-text";
import { checkReport } from "../../src/core/plugins/check-report";
import { agentContributions } from "../../src/core/plugins/agent-contributions";
import { claudePluginName } from "../../src/core/plugins/engine-skills";
import { ComponentLibrary } from "../../src/core/components/library";
import { OLDER_PREVIEW_ABOUTS, OLDER_PREVIEW_TEMPLATES, PREVIEW_ABOUT, PREVIEW_TEMPLATE } from "../../src/core/components/builtins";
import { keybindingsOf, runsInHost, slashMenu } from "../../src/renderer/plugin-commands";
import type { PluginsView } from "../../src/contract";

let built = "";
beforeAll(async () => {
  const { buildBuiltinPlugins } = await import(join(desktop, "build-builtin-plugins.mjs"));
  built = await buildBuiltinPlugins({ outdir: join(tempDir("builtin-build"), "builtin-plugins") });
}, 60_000);

const registry = (library: string, builtIns: string | null = built) => new PluginRegistry(library, join(library, "..", "plugins.json"), new MemorySecretStore(), builtIns);
const card = (root: string) => join(root, "plugins", "ccb-components", "components", "網頁預覽卡片");

describe("the built-in plugins as shipped", () => {
  it("are ccb-latex, botling.board, botling.cards, botling.catchup, botling.chat-extras, botling.component-studio, botling.deps, botling.design, botling.dev, botling.git, botling.note, botling.orchestration, botling.pin-area, botling.report, botling.routines, botling.terminal, botling.usage and botling.whiteboard, each passing the plugin check without its sources", () => {
    expect(readdirSync(built).sort()).toEqual(["botling.board", "botling.cards", "botling.catchup", "botling.chat-extras", "botling.component-studio", "botling.deps", "botling.design", "botling.dev", "botling.git", "botling.note", "botling.orchestration", "botling.pin-area", "botling.report", "botling.routines", "botling.terminal", "botling.usage", "botling.whiteboard", "ccb-latex"]);
    for (const name of readdirSync(built)) {
      expect(checkPlugin(join(built, name), "builtIn"), name).toEqual([]);
      for (const left of ["src", "test", "build.json"]) expect(existsSync(join(built, name, left)), `${name}/${left}`).toBe(false);
    }
    expect(existsSync(join(built, "ccb-latex", "dist", "web.js"))).toBe(true);
    for (const part of ["dist/host.mjs", "dist/web.js", "catchup.css"]) expect(existsSync(join(built, "botling.catchup", part)), part).toBe(true);
    for (const part of ["dist/web.js", "dist/board.css"]) expect(existsSync(join(built, "botling.board", part)), part).toBe(true);
    expect(readdirSync(join(built, "ccb-latex", "dist", "fonts")).some((font) => font.endsWith(".woff2"))).toBe(true);
  });

  it("embeds the host KaTeX WOFF2 fonts in Note's web bundle", () => {
    const web = readFileSync(join(built, "botling.note/dist/web.js"), "utf8");
    const fonts = join(desktop, "node_modules/katex/dist/fonts");
    const files = readdirSync(fonts).filter(name => name.endsWith(".woff2"));
    expect(files).toContain("KaTeX_Main-Regular.woff2");
    for (const name of files) {
      expect(web.includes(readFileSync(join(fonts, name)).toString("base64")), name).toBe(true);
    }
  });

  it("bring botling.report: the report command, its guide as the report skill, and the licence notices beside the command", () => {
    const folder = join(built, "botling.report");
    for (const file of ["report.cjs", "NOTICE", "THIRD_PARTY_LICENSES.txt", "skills/report/SKILL.md", "skills/report/report-blocks.md"]) expect(existsSync(join(folder, file)), file).toBe(true);
    expect(readFileSync(join(folder, "skills", "report", "report-blocks.md"), "utf8")).toBe(readFileSync(new URL("../../docs/report-blocks.md", import.meta.url), "utf8"));
    expect(readFileSync(join(folder, "skills", "report", "SKILL.md"), "utf8")).toMatch(/^---\nname: report\ndescription: ".+"\n---\n/);
    const notices = readFileSync(join(folder, "THIRD_PARTY_LICENSES.txt"), "utf8");
    expect(notices).toMatch(/^katex [\d.]+ — MIT$/m);
    expect(notices).toContain("Eclipse Public License - v 2.0");
    expect(appCommandScript(built, "--render-report")).toBe(join(folder, "report.cjs"));
  });

  it("bring the web preview card the app seeded into the library until now, unchanged", () => {
    const folder = join(built, "botling.cards", "components", "網頁預覽卡片");
    expect(readFileSync(join(folder, "template.html"), "utf8")).toBe(PREVIEW_TEMPLATE);
    expect(readFileSync(join(folder, "about.md"), "utf8")).toBe(PREVIEW_ABOUT);
  });
});

describe("the registry with built-in plugins", () => {
  it("lists them first and on, marked built in; off stays off; a library plugin of the same name and version replaces one", () => {
    const dir = tempDir("builtin-registry");
    const library = join(dir, "plugins");
    mkdirSync(join(library, "aaa", "dist"), { recursive: true });
    writeFileSync(join(library, "aaa", "package.json"), JSON.stringify({ name: "aaa", version: "1.0.0", engines: { ccb: "^2.0.0" }, ccb: { web: "dist/web.js" } }));
    writeFileSync(join(library, "aaa", "dist", "web.js"), "export function activate() {}");
    const plugins = registry(library);
    expect(plugins.plugins.map((plugin) => [plugin.manifest.name, plugin.builtIn, plugin.enabled])).toEqual([
      ["botling.board", true, true], ["botling.cards", true, true], ["botling.catchup", true, true], ["botling.chat-extras", true, true], ["botling.component-studio", true, true], ["botling.deps", true, true], ["botling.design", true, true], ["botling.dev", true, true], ["botling.git", true, true], ["botling.note", true, true], ["botling.orchestration", true, true], ["botling.pin-area", true, true], ["botling.report", true, true], ["botling.routines", true, true], ["botling.terminal", true, true], ["botling.usage", true, true], ["botling.whiteboard", true, true], ["ccb-latex", true, true], ["aaa", false, true],
    ]);
    expect(plugins.problems).toEqual({});
    plugins.setEnabled("ccb-latex", false);
    expect(plugins.webSpecs().map((spec) => spec.name)).toEqual(["botling.board", "botling.catchup", "botling.chat-extras", "botling.component-studio", "botling.deps", "botling.git", "botling.note", "botling.pin-area", "botling.routines", "botling.terminal", "botling.usage", "botling.whiteboard", "aaa"]);
    expect(registry(library).plugin("ccb-latex")!.enabled).toBe(false);
    // Only a plugin that ships with Botling is told so (the chat page lends it its own parts); a library plugin of the same name is not.
    expect(plugins.webSpecs().map((spec) => [spec.name, spec.builtIn === true])).toEqual([
      ["botling.board", true], ["botling.catchup", true], ["botling.chat-extras", true], ["botling.component-studio", true], ["botling.deps", true], ["botling.git", true], ["botling.note", true], ["botling.pin-area", true], ["botling.routines", true], ["botling.terminal", true], ["botling.usage", true], ["botling.whiteboard", true], ["aaa", false],
    ]);
    plugins.setEnabled("ccb-latex", true);
    // Maintainer copies a built-in plugin into the library to change it: that copy (the same version or newer, plugin-versions.test.ts) is the one that runs.
    cpSync(join(built, "ccb-latex"), join(library, "ccb-latex"), { recursive: true });
    const replaced = registry(library);
    expect(replaced.plugin("ccb-latex")).toMatchObject({ builtIn: false, folder: join(library, "ccb-latex"), replacesBuiltIn: "1.0.0" });
    expect(replaced.plugins.filter((plugin) => plugin.manifest.name === "ccb-latex")).toHaveLength(1);
    expect(replaced.webSpecs().find((spec) => spec.name === "ccb-latex")!.builtIn).toBeUndefined();
  });

  it.each(["botling.catchup", "botling.chat-extras"])("restores %s web assets when enabled again", (name) => {
    const library = join(tempDir("chat-plugin-toggle"), "plugins");
    const plugins = registry(library);
    const original = plugins.webSpecs().find(spec => spec.name === name);
    expect(original?.source).toContain("activate");
    expect(original?.styles.length).toBeGreaterThan(0);
    plugins.setEnabled(name, false);
    const reopened = registry(library);
    expect(reopened.webSpecs().some(spec => spec.name === name)).toBe(false);
    reopened.setEnabled(name, true);
    expect(reopened.webSpecs().find(spec => spec.name === name)).toEqual(original);
  });

  it("runs botling.chat-extras' web part with its stylesheet, and the paste limits settings.json had", () => {
    const dir = tempDir("builtin-chat-extras");
    const plugins = registry(join(dir, "plugins"));
    const extras = () => registry(join(dir, "plugins")).webSpecs().find((spec) => spec.name === "botling.chat-extras")!;
    expect(extras()).toMatchObject({ styles: ["dist/chat-extras.css"], settings: { "botling.chat-extras.pasteCollapseChars": 1000, "botling.chat-extras.pasteCollapseLines": 15 } });
    expect(extras().source).toContain("activate");
    expect(plugins.webFile("botling.chat-extras", "dist/chat-extras.css")?.type).toBe("text/css; charset=utf-8");
    expect(readFileSync(join(built, "botling.chat-extras", "dist", "chat-extras.css"), "utf8")).toContain(".image-gallery");
    const file = join(dir, "settings.json");
    writeSettings(file, { pasteCollapseChars: 0, pasteCollapseLines: 40 });
    moveSettingsToPlugins(file, (plugin, key, value) => plugins.set(plugin, key, value));
    expect(extras().settings).toEqual({ "botling.chat-extras.pasteCollapseChars": 0, "botling.chat-extras.pasteCollapseLines": 40 });
    expect(readSettings(file)).toEqual({});
  });

  it("runs ccb-latex's web part in the chat page by the library's path: its stylesheet, the fonts beside it, its Mod+Shift+M", () => {
    const plugins = registry(join(tempDir("builtin-latex"), "plugins"));
    const latex = plugins.webSpecs().find((spec) => spec.name === "ccb-latex")!;
    expect(latex).toMatchObject({ styles: ["dist/katex.min.css"], settings: { "ccb-latex.preview": true, "ccb-latex.copyTeX": true }, commands: [{ id: "ccb-latex.insert", title: "Insert inline formula" }] });
    expect(latex.source).toContain("activate");
    expect(plugins.webFile("ccb-latex", "dist/katex.min.css")?.type).toBe("text/css; charset=utf-8");
    const font = readdirSync(join(built, "ccb-latex", "dist", "fonts"))[0]!;
    expect(plugins.webFile("ccb-latex", `dist/fonts/${font}`)?.type).toBe("font/woff2");
    expect(plugins.webFile("ccb-latex", "package.json")).toBeNull();
    expect(commandSurfaces(plugins.contributions()).keybindings).toContainEqual({ command: "ccb-latex.insert", key: "Mod+Shift+M", plugin: "ccb-latex", title: "Insert inline formula" });
  });

  it("gives the component library botling.cards' folder after the library's own, so a copy there still wins", () => {
    const dir = tempDir("builtin-components");
    const plugins = registry(join(dir, "plugins"));
    expect(plugins.builtInComponentFolders()).toEqual([join(built, "botling.cards", "components")]);
    const own = join(dir, "plugins", "ccb-components", "components");
    const library = new ComponentLibrary(() => [own, ...plugins.builtInComponentFolders()]);
    expect(library.names).toEqual(["inline-chart", "inline-report-block", "網頁預覽卡片"]);
    expect(library.template("網頁預覽卡片")).toBe(PREVIEW_TEMPLATE);
    mkdirSync(join(own, "網頁預覽卡片"), { recursive: true });
    writeFileSync(join(own, "網頁預覽卡片", "template.html"), "<p>Mine</p>");
    library.rescan();
    expect(library.template("網頁預覽卡片")).toBe("<p>Mine</p>");
    plugins.setEnabled("botling.cards", false);
    expect(plugins.builtInComponentFolders()).toEqual([]);
  });
});

describe("the plugin library without seeded cards", () => {
  it("no longer writes the preview card; a copy an app wrote and nobody edited goes, so the built-in one shows", () => {
    const dir = tempDir("builtin-seed");
    prepareLibrary(dir);
    expect(existsSync(card(dir))).toBe(false);
    for (const template of [PREVIEW_TEMPLATE, ...OLDER_PREVIEW_TEMPLATES]) {
      mkdirSync(card(dir), { recursive: true });
      writeFileSync(join(card(dir), "template.html"), template);
      writeFileSync(join(card(dir), "about.md"), PREVIEW_ABOUT);
      prepareLibrary(dir);
      expect(existsSync(card(dir))).toBe(false);
    }
    // An install that seeded the card before the tag has the old usage text: still recognized and taken away, so the tagged shipped copy shows.
    for (const about of OLDER_PREVIEW_ABOUTS) {
      mkdirSync(card(dir), { recursive: true });
      writeFileSync(join(card(dir), "template.html"), PREVIEW_TEMPLATE);
      writeFileSync(join(card(dir), "about.md"), about);
      prepareLibrary(dir);
      expect(existsSync(card(dir))).toBe(false);
    }
  });

  it("keeps an edited copy byte for byte (its template or its usage), and anything else in its folder", () => {
    const dir = tempDir("builtin-seed-edited");
    const cases: [string, string][] = [
      [PREVIEW_TEMPLATE + "<!-- Maintainer -->", PREVIEW_ABOUT], [OLDER_PREVIEW_TEMPLATES[0]!, PREVIEW_ABOUT + "\nMore."], ["<p>My card</p>", "My own usage"],
    ];
    for (const [template, about] of cases) {
      mkdirSync(card(dir), { recursive: true });
      writeFileSync(join(card(dir), "template.html"), template);
      writeFileSync(join(card(dir), "about.md"), about);
      prepareLibrary(dir);
      expect(readFileSync(join(card(dir), "template.html"), "utf8")).toBe(template);
      expect(readFileSync(join(card(dir), "about.md"), "utf8")).toBe(about);
    }
    writeFileSync(join(card(dir), "template.html"), PREVIEW_TEMPLATE);
    writeFileSync(join(card(dir), "about.md"), PREVIEW_ABOUT);
    writeFileSync(join(card(dir), "template.prev.html"), "<p>Before</p>");
    prepareLibrary(dir);
    expect(readdirSync(card(dir))).toEqual(["template.prev.html"]);
  });

  it("tells Maintainer where the built-in plugins are (PLUGINS.md)", () => {
    const dir = tempDir("builtin-guide");
    prepareLibrary(dir, "sonnet", built);
    expect(readFileSync(join(dir, "plugins", "PLUGINS.md"), "utf8")).toBe(pluginGuide(built));
    prepareLibrary(dir);
    expect(readFileSync(join(dir, "plugins", "PLUGINS.md"), "utf8")).toBe(pluginGuide());
  });
});

describe("the / menu and keys with built-in plugins", () => {
  const view = (): PluginsView => {
    const plugins = registry(join(tempDir("builtin-menu"), "plugins"));
    return {
      plugins: plugins.plugins.map((plugin) => ({ name: plugin.manifest.name, title: plugin.manifest.name, version: "1.0.0", description: null, enabled: true, failure: null, installedFrom: null,
        permissions: [], parts: plugin.manifest.ccb?.web ? ["web"] : [], settings: [], panels: [], builtIn: plugin.builtIn,
        commands: (plugin.manifest.ccb?.contributes?.commands ?? []).map((command) => ({ id: command.id, title: command.title, registered: false })) })),
      broken: [], host: { running: true, problem: null }, secretsProblem: null, ...commandSurfaces(plugins.contributions()),
    };
  };

  it("has botling.design's /design, put in as words as before (no command runs)", () => {
    expect(slashMenu(view())).toEqual([{ name: "design", about: "Make a Claude Design and get its claude.ai link" }]);
  });

  it("keeps the built-in /design ahead of a library plugin's of the same name", () => {
    const plugins = view();
    plugins.plugins.push({ ...plugins.plugins[0]!, name: "aaa", builtIn: false });
    plugins.slash!.push({ name: "design", about: "Another", command: "aaa.design", plugin: "aaa" });
    expect(slashMenu(plugins)).toEqual([
      { name: "design", about: "Make a Claude Design and get its claude.ai link" },
      { name: "design (aaa)", about: "Another", command: "aaa.design" },
    ]);
  });

  it("binds ccb-latex's key from its manifest and runs it in the chat page, as when it was bundled", () => {
    const plugins = view();
    expect(keybindingsOf(plugins)).toContainEqual({ command: "ccb-latex.insert", key: "Mod+Shift+M", plugin: "ccb-latex", title: "Insert inline formula" });
    expect(runsInHost(plugins, "ccb-latex.insert")).toBe(false);
  });

  it("offers /design while waiting for the plugin view, and binds plugin keys only once contributed", () => {
    expect(slashMenu(null)).toEqual(slashMenu(view()));
    expect(keybindingsOf(null)).toEqual([]);
  });
});

describe("botling.routines", () => {
  it("brings the Routines button in the chat header (a `chatHeader` view), may only read and change routines (\"routines\"), and ships its program part and web part", async () => {
    const { viewSurfaces } = await import("../../src/core/plugins/views");
    const plugins = registry(join(tempDir("builtin-routines"), "plugins"));
    const routines = plugins.plugin("botling.routines")!;
    expect(routines.builtIn).toBe(true);
    expect(routines.manifest.ccb?.permissions).toEqual(["routines"]);
    const surfaces = viewSurfaces(plugins.contributions(), (name) => !!plugins.webPart(name));
    expect(surfaces.chatHeaderViews).toEqual([{ plugin: "botling.routines", id: "botling.routines.panel", title: "Routines" }]);
    for (const part of ["main.js", "ui.js"]) expect(existsSync(join(built, "botling.routines", part)), part).toBe(true);
  });
});

describe("botling.terminal", () => {
  it("brings the Terminal panel under the chat with its toggle command and key (Mod+J), runs shells through node-pty staged beside its program part, and may only run things (\"exec\")", async () => {
    const { viewSurfaces } = await import("../../src/core/plugins/views");
    const plugins = registry(join(tempDir("builtin-terminal"), "plugins"));
    const terminal = plugins.plugin("botling.terminal")!;
    expect(terminal.builtIn).toBe(true);
    expect(terminal.manifest.ccb?.permissions).toEqual(["exec"]);
    const surfaces = viewSurfaces(plugins.contributions(), (name) => !!plugins.webPart(name));
    expect(surfaces.bottomPanels).toEqual([{ plugin: "botling.terminal", id: "botling.terminal.panel", title: "Terminal", toggle: "botling.terminal.toggle" }]);
    expect(commandSurfaces(plugins.contributions()).keybindings).toContainEqual({ command: "botling.terminal.toggle", key: "Mod+J", plugin: "botling.terminal", title: "Toggle terminal" });
    // node-pty stays outside the program part's bundle, in the plugin's own node_modules, with the shell helper executable.
    const folder = join(built, "botling.terminal");
    expect(readFileSync(join(folder, "main.js"), "utf8")).toMatch(/from\s*["']node-pty["']/);
    expect(existsSync(join(folder, "node_modules", "node-pty", "package.json"))).toBe(true);
    // The font is a file beside the program part (it hands it to the frame); the licences travel with it.
    expect(existsSync(join(folder, "assets", "MesloLGS-NF-Regular.ttf"))).toBe(true);
    expect(readdirSync(join(folder, "licenses")).sort()).toEqual(["Apache-2.0.txt", "LICENSE.txt", "README.txt", "THIRD_PARTY_LICENSES.txt"]);
    const helpers = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? helpers(join(dir, entry.name)) : entry.name === "spawn-helper" ? [join(dir, entry.name)] : []));
    for (const helper of helpers(join(folder, "node_modules", "node-pty"))) expect(statSync(helper).mode & 0o111, helper).not.toBe(0);
  });
});

describe("botling.git", () => {
  it("brings the Worktrees block (right panel) and a Worktrees page, and no Review tab of Settings, and may decide where sessions start", async () => {
    const { viewSurfaces } = await import("../../src/core/plugins/views");
    const plugins = registry(join(tempDir("builtin-git"), "plugins"));
    const git = plugins.plugin("botling.git")!;
    expect(git.builtIn).toBe(true);
    expect(git.manifest.ccb?.permissions).toEqual(["exec", "files", "bots", "sessions"]);
    const surfaces = viewSurfaces(plugins.contributions(), (name) => !!plugins.webPart(name));
    expect(surfaces.rightPanelSections).toEqual([{ plugin: "botling.git", id: "botling.git.worktrees", title: "Worktrees", forRole: "bots" }]);
    expect(surfaces.mainTabs.filter((tab) => tab.plugin === "botling.git")).toEqual([]);
    expect(surfaces.settingsSections).toContainEqual(expect.objectContaining({ plugin: "botling.git", id: "botling.git.settings", after: "developer" }));
    expect(plugins.setting("botling.git", "botling.git.enabled")).toBe(true);
    expect(plugins.setting("botling.git", "botling.git.root")).toBe("");
  });
});

describe("botling.note (built in since 2.7.0: the Note tab every download has)", () => {
  it("with an EMPTY plugin library: loads on, brings the Note tab (a mainTab for every bot), its program and web parts, and passes --check-plugin", async () => {
    const { viewSurfaces } = await import("../../src/core/plugins/views");
    const dir = tempDir("builtin-note");
    mkdirSync(join(dir, "plugins"), { recursive: true });
    expect(readdirSync(join(dir, "plugins"))).toEqual([]);
    const plugins = registry(join(dir, "plugins"));
    const note = plugins.plugin("botling.note")!;
    expect(note).toMatchObject({ builtIn: true, enabled: true, failure: null, manifest: { version: "1.19.1", engines: { ccb: "^2.6.0" }, license: "GPL-3.0-or-later" } });
    expect(note.manifest.ccb?.permissions).toEqual(["files"]);
    expect(plugins.problems).toEqual({});
    const surfaces = viewSurfaces(plugins.contributions(), (name) => !!plugins.webPart(name));
    expect(surfaces.mainTabs.filter((tab) => tab.plugin === "botling.note")).toEqual([{ plugin: "botling.note", id: "botling.note.tab", title: "Note", icon: "note.text", forRole: "any" }]);
    expect(plugins.hostSpecs(join(dir, "plugin-data")).find((spec) => spec.name === "botling.note")).toMatchObject({ main: join(built, "botling.note", "dist", "host.js") });
    expect(plugins.webPart("botling.note")!.source).toContain("activate");
    // What `Botling --check-plugin <folder>` prints for it (check-report.ts, the same code).
    // engines ^2.6.0 and nothing newer than 2.0 in its manifest: passes, with the API each contribution needs.
    expect(checkReport(join(built, "botling.note"), "builtIn")).toEqual({ code: 0, stdout: `✓ ${join(built, "botling.note")} passes the checks.\nPlugin API each contribution needs (this Botling: 2.8):\n  · view botling.note.tab (mainTab): API 2.0\n  · agent part: API 2.0\n`, stderr: "" });
    // Only what runs ships: the bundles, the manifest and the skill (src/, test/, build.json stay behind; no copy of note-cells.ts or a sync script).
    const files = (folder: string, base = folder): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(folder, entry.name), base) : [join(folder, entry.name).slice(base.length + 1)]));
    expect(files(join(built, "botling.note")).sort()).toEqual(["dist/host.js", "dist/web.js", "package.json", "skills/app-actions/SKILL.md", "skills/note/SKILL.md"]);
  });

  it("brings the note skill to every engine (botling-note:note for Claude), as the prompt's \"note skill (botling.note)\" says", () => {
    const plugins = registry(join(tempDir("builtin-note-skill"), "plugins"));
    const contributions = agentContributions(plugins);
    expect(contributions.skills.filter((skill) => skill.plugin === "botling.note")).toEqual([
      { plugin: "botling.note", name: "app-actions", dir: join(built, "botling.note", "skills", "app-actions") },
      { plugin: "botling.note", name: "note", dir: join(built, "botling.note", "skills", "note") },
    ]);
    expect(plugins.skillRoots().filter((root) => root.plugin === "botling.note")).toEqual([{ plugin: "botling.note", root: join(built, "botling.note", "skills"), claude: false }]);
    expect(claudePluginName("botling.note")).toBe("botling-note");
    expect(readFileSync(join(built, "botling.note", "skills", "note", "SKILL.md"), "utf8")).toMatch(/^---\nname: note\n/);
    // The v2 prompt layout's <actions> section points to this one (prompt architecture M4, B11): "the app-actions skill (botling.note)".
    expect(readFileSync(join(built, "botling.note", "skills", "app-actions", "SKILL.md"), "utf8")).toMatch(/^---\nname: app-actions\n/);
  });

  it("its editor follows the app's own cell rules: the bundle carries desktop/src/core/note-cells.ts, never a copy of it", () => {
    const source = join(desktop, "builtin-plugins", "botling.note");
    expect(existsSync(join(source, "src", "note-cells.ts"))).toBe(false);
    expect(existsSync(join(source, "sync-note-cells.sh"))).toBe(false);
    for (const file of ["cells.js", "branch.js", "table.js", "cardsrc.js", "ui-text.js"]) expect(readFileSync(join(source, "src", file), "utf8"), file).toContain('from "../../../src/core/note-cells.ts"');
  });
});
