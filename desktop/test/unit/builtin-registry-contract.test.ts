// Built-in and library roots here are private to each test. The shipping inventory
// and the real plugin payloads are checked in builtin-plugins and plugin-kernel-goldens.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ComponentLibrary } from "../../src/core/components/library";
import { PluginRegistry } from "../../src/core/plugins/registry";
import { MemorySecretStore } from "../../src/core/plugins/secrets";
import { tempDir } from "../helpers";

function webPlugin(root: string, name: string) {
  const folder = join(root, name);
  mkdirSync(join(folder, "dist/fonts"), { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({
    name, version: "1.0.0", engines: { ccb: "^2.0.0" },
    ccb: { web: "dist/web.js", styles: ["dist/web.css"], contributes: { components: "cards" } },
  }));
  writeFileSync(join(folder, "dist/web.js"), "export function activate() {}");
  writeFileSync(join(folder, "dist/web.css"), ".card { color: blue; }");
  writeFileSync(join(folder, "dist/fonts/card.woff2"), "fixture font");
  mkdirSync(join(folder, "cards/sample"), { recursive: true });
  writeFileSync(join(folder, "cards/sample/template.html"), "<p>Default</p>");
}

function fixture() {
  const dir = tempDir("builtin-registry");
  const built = join(dir, "builtin");
  const library = join(dir, "plugins");
  const open = () => new PluginRegistry(library, join(dir, "plugins.json"), new MemorySecretStore(), built);
  webPlugin(built, "zed");
  return { built, library, open };
}

it("lists built-ins before the library and runs exactly one library copy at the same version", () => {
  const { built, library, open } = fixture();
  webPlugin(built, "beta");
  webPlugin(library, "aaa");
  const registry = open();
  expect(registry.problems).toEqual({});
  expect(registry.plugins.map(p => [p.manifest.name, p.builtIn, p.enabled])).toEqual([
    ["beta", true, true], ["zed", true, true], ["aaa", false, true],
  ]);
  webPlugin(library, "zed");
  const replaced = open();
  expect(replaced.plugin("zed")).toMatchObject({ folder: join(library, "zed"), replacesBuiltIn: "1.0.0", builtIn: false });
  expect(replaced.webSpecs().map(spec => [spec.name, spec.builtIn])).toEqual([
    ["beta", true], ["aaa", undefined], ["zed", undefined],
  ]);
});

it("serves enabled web parts, styles and font assets and persists the disabled state", () => {
  const { open } = fixture();
  const registry = open();
  const checkWeb = (plugins: PluginRegistry) => {
    expect(plugins.webSpecs()).toMatchObject([{ name: "zed", source: "export function activate() {}", styles: ["dist/web.css"] }]);
    expect(plugins.webFile("zed", "dist/web.css")?.type).toBe("text/css; charset=utf-8");
    expect(plugins.webFile("zed", "dist/fonts/card.woff2")?.type).toBe("font/woff2");
    expect(plugins.webFile("zed", "package.json")).toBeNull();
  };
  checkWeb(registry);
  registry.setEnabled("zed", false);
  const reopened = open();
  expect(reopened.plugin("zed")?.enabled).toBe(false);
  expect(reopened.webSpecs()).toEqual([]);
  expect(reopened.webFile("zed", "dist/web.css")).toBeNull();
  expect(reopened.webFile("zed", "dist/fonts/card.woff2")).toBeNull();
  reopened.setEnabled("zed", true);
  checkWeb(reopened);
});

it("resolves a local card before the enabled built-in component folder", () => {
  const { built, library, open } = fixture();
  const registry = open();
  expect(registry.builtInComponentFolders()).toEqual([join(built, "zed/cards")]);
  const own = join(library, "ccb-components/components");
  const cards = new ComponentLibrary(() => [own, ...registry.builtInComponentFolders()]);
  expect(cards.names).toEqual(["sample"]);
  expect(cards.template("sample")).toBe("<p>Default</p>");
  mkdirSync(join(own, "sample"), { recursive: true });
  writeFileSync(join(own, "sample/template.html"), "<p>Mine</p>");
  cards.rescan();
  expect(cards.template("sample")).toBe("<p>Mine</p>");
  registry.setEnabled("zed", false);
  expect(registry.builtInComponentFolders()).toEqual([]);
});
