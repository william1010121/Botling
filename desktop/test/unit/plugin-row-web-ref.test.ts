// M7-09a: the `plugin:<name>` row names the plugin's web bundle by one content reference (`files.web`, Q-M7-C3).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PluginRegistry } from "../../src/core/plugins/registry";
import { MemorySecretStore } from "../../src/core/plugins/secrets";
import { PluginRow, TABLE_ROW_CHARS, TableRow } from "../../src/protocol/table-rows";
import { PLUGIN_BUNDLE_MAX_BYTES, pluginWebRef, readWebBundle } from "../../src/server/content/plugin-bundle";
import { PluginHashCache, installedFromRegistry, reconcilePluginRows } from "../../src/server/replica/plugin-rows";
import { ownTableStream, readRowBody } from "../../src/server/replica/tables";
import { tempDir } from "../helpers";
import { memoryStore } from "./server-slots-harness";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function scratch(prefix: string): string {
  const dir = tempDir(prefix);
  dirs.push(dir);
  return dir;
}

const sha = (bytes: Uint8Array | string) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function writePlugin(root: string, name: string, web: string | null, permissions: string[] = ["messages"]): string {
  const folder = join(root, name);
  mkdirSync(join(folder, "dist"), { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({
    name, version: "1.0.0", engines: { ccb: "^2.0.0" },
    ccb: { permissions, ...(web === null ? {} : { web: "dist/web.js" }) },
  }));
  if (web !== null) writeFileSync(join(folder, "dist", "web.js"), web);
  return folder;
}

function setup(plugins: Record<string, string | null>) {
  const dir = scratch("plugin-web-ref");
  const builtIns = join(dir, "builtins");
  const library = join(dir, "plugins");
  mkdirSync(builtIns, { recursive: true });
  mkdirSync(library, { recursive: true });
  const folders: Record<string, string> = {};
  for (const [name, web] of Object.entries(plugins)) folders[name] = writePlugin(builtIns, name, web);
  const registry = new PluginRegistry(library, join(dir, "plugins.json"), new MemorySecretStore(), builtIns);
  const bundlesDir = join(dir, "plugin-bundles");
  const cache = new PluginHashCache({ bundlesDir });
  const { db, writer } = memoryStore();
  const stream = ownTableStream(db);
  const sync = async (now = 1_000) => writer.submit((tx) => reconcilePluginRows(tx, stream, cache.read(registry.plugins), now));
  const row = (name: string) => readRowBody(db, stream, `plugin:${name}`) as PluginRow | null;
  return { dir, folders, registry, bundlesDir, cache, db, writer, stream, sync, row };
}

describe("M7-09a: the plugin row names its web bundle by content reference", () => {
  it("carries files.web whose bytes hash to the ref, and the bytes are the web part", async () => {
    const code = "export function activate() { return 'alpha ✓'; }\n";
    const s = setup({ "botling.alpha": code });
    await s.sync();
    const row = s.row("botling.alpha")!;
    const ref = pluginWebRef(row.files)!;
    expect(ref).toBe(sha(code));
    expect(row.files).toEqual({ web: ref });
    const bytes = readWebBundle(s.bundlesDir, ref)!;
    expect(sha(bytes)).toBe(ref);
    expect(bytes.toString("utf8")).toBe(code);
    // The same through the import path's reader.
    expect(installedFromRegistry(s.registry.plugins, { bundlesDir: s.bundlesDir })[0]!.files).toEqual({ web: ref });
    await s.writer.close();
  });

  it("is accepted by a 3.0-era reader (today's PluginRow and TableRow parse) and stays far under TABLE_ROW_CHARS", async () => {
    // The largest bundle (5 MB) makes the row no larger: it holds one reference, never the bytes.
    const big = "x".repeat(PLUGIN_BUNDLE_MAX_BYTES);
    const s = setup({ "botling.big": big, "botling.small": "export {};\n" });
    await s.sync();
    for (const name of ["botling.big", "botling.small"]) {
      const row = s.row(name)!;
      expect(row.files).toBeDefined();
      expect(PluginRow.safeParse(row).success).toBe(true);
      expect(TableRow.safeParse({ key: `plugin:${name}`, rev: 1, body: row }).success).toBe(true);
      expect(JSON.stringify(row).length).toBeLessThan(TABLE_ROW_CHARS / 8);
    }
    await s.writer.close();
  });

  it("writes no files for a plugin without a web part, or with a bundle over the cap", async () => {
    const s = setup({ "botling.none": null, "botling.huge": "y".repeat(PLUGIN_BUNDLE_MAX_BYTES + 1) });
    await s.sync();
    expect(s.row("botling.none")).not.toBeNull();
    expect(Object.hasOwn(s.row("botling.none")!, "files")).toBe(false);
    expect(Object.hasOwn(s.row("botling.huge")!, "files")).toBe(false);
    expect(existsSync(s.bundlesDir) ? readdirSync(s.bundlesDir) : []).toEqual([]);
    await s.writer.close();
  });

  it("never reads a web part outside the plugin folder", () => {
    const s = setup({ "botling.link": "export {};\n" });
    const outside = join(s.dir, "outside.js");
    writeFileSync(outside, "secret();\n");
    rmSync(join(s.folders["botling.link"]!, "dist", "web.js"));
    // A link out of the folder is skipped (checked on the real path).
    symlinkSync(outside, join(s.folders["botling.link"]!, "dist", "web.js"));
    s.registry.rescan();
    const inputs = s.cache.read(s.registry.plugins);
    expect(inputs.find((input) => input.name === "botling.link")?.files).toBeUndefined();
  });

  it("an edit of the web part changes the ref, rewrites the row once and drops the old bundle", async () => {
    const s = setup({ "botling.edit": "export const v = 1;\n" });
    await s.sync(1_000);
    const first = pluginWebRef(s.row("botling.edit")!.files)!;
    const again = await s.sync(2_000);
    expect(again.written).toBe(0);
    writeFileSync(join(s.folders["botling.edit"]!, "dist", "web.js"), "export const v = 2;\n");
    s.registry.rescan();
    const second = await s.sync(3_000);
    expect(second.written).toBe(1);
    const next = pluginWebRef(s.row("botling.edit")!.files)!;
    expect(next).toBe(sha("export const v = 2;\n"));
    expect(next).not.toBe(first);
    expect(existsSync(join(s.bundlesDir, first.slice(7)))).toBe(false);
    expect(readWebBundle(s.bundlesDir, next)).not.toBeNull();
    await s.writer.close();
  });

  it("pluginWebRef takes only { web: 'sha256:<64 hex>' }", () => {
    const ref = sha("a");
    expect(pluginWebRef({ web: ref })).toBe(ref);
    for (const bad of [undefined, null, "x", [], {}, { web: 1 }, { web: "sha256:abc" }, { web: ref.toUpperCase() }, JSON.parse('{"__proto__":{"web":"' + ref + '"}}')]) {
      expect(pluginWebRef(bad)).toBeNull();
    }
  });
});

describe("M7-09a: the row file stays a plain read of the bundle", () => {
  it("readWebBundle refuses a reference that is not sha256:<64 hex> (never a path from other text)", () => {
    const dir = scratch("plugin-bundle-ref");
    writeFileSync(join(dir, "secret"), "x");
    for (const ref of ["../secret", "sha256:../secret", "secret", `sha256:${"a".repeat(63)}`, `sha256:${"A".repeat(64)}`]) {
      expect(readWebBundle(dir, ref)).toBeNull();
    }
    expect(readFileSync(join(dir, "secret"), "utf8")).toBe("x");
  });
});
