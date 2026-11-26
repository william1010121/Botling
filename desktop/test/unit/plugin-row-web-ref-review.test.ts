import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PluginRegistry } from "../../src/core/plugins/registry";
import { MemorySecretStore } from "../../src/core/plugins/secrets";
import type { PluginRow } from "../../src/protocol/table-rows";
import { pluginWebRef, readWebBundle } from "../../src/server/content/plugin-bundle";
import { PluginHashCache, reconcilePluginRows } from "../../src/server/replica/plugin-rows";
import { ownTableStream, putRow, readRowBody } from "../../src/server/replica/tables";
import { tempDir } from "../helpers";
import { memoryStore } from "./server-slots-harness";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const sha = (b: Uint8Array | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

function writePlugin(root: string, name: string, web: string): string {
  const folder = join(root, name);
  mkdirSync(join(folder, "dist"), { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name, version: "1.0.0", engines: { ccb: "^2.0.0" }, ccb: { permissions: ["messages"], web: "dist/web.js" } }));
  writeFileSync(join(folder, "dist", "web.js"), web);
  return folder;
}

async function serving(plugins: Record<string, string>) {
  const dir = tempDir("probe"); dirs.push(dir);
  const builtIns = join(dir, "builtins"); const library = join(dir, "plugins");
  mkdirSync(builtIns, { recursive: true }); mkdirSync(library, { recursive: true });
  const folders: Record<string, string> = {};
  for (const [n, w] of Object.entries(plugins)) folders[n] = writePlugin(builtIns, n, w);
  const registry = new PluginRegistry(library, join(dir, "plugins.json"), new MemorySecretStore(), builtIns);
  const bundlesDir = join(dir, "plugin-bundles");
  const cache = new PluginHashCache({ bundlesDir });
  const { db, writer } = memoryStore();
  const stream = ownTableStream(db);
  const sync = async (now = 1_000) => writer.submit((tx) => reconcilePluginRows(tx, stream, cache.read(registry.plugins), now));
  const row = (n: string) => readRowBody(db, stream, `plugin:${n}`) as PluginRow | null;
  await sync();
  const ref = (name: string) => pluginWebRef(row(name)!.files)!;
  return { dir, folders, registry, bundlesDir, writer, stream, sync, row, ref };
}

describe("local bundle retention and paths", () => {
  it("prune keeps a hash another plugin still uses; drops it when nobody does", async () => {
    const t = await serving({ "plugin-a": "same\n", "plugin-b": "same\n", "plugin-c": "other\n" });
    expect(t.ref("plugin-a")).toBe(t.ref("plugin-b"));
    const shared = t.ref("plugin-a");
    // edit A only
    writeFileSync(join(t.folders["plugin-a"]!, "dist", "web.js"), "a-new\n");
    t.registry.rescan(); await t.sync(2_000);
    expect(t.ref("plugin-a")).not.toBe(shared);
    expect(t.ref("plugin-b")).toBe(shared);
    expect(readWebBundle(t.bundlesDir, shared)).not.toBeNull();
    // now edit B too: shared goes
    writeFileSync(join(t.folders["plugin-b"]!, "dist", "web.js"), "b-new\n");
    t.registry.rescan(); await t.sync(3_000);
    expect(existsSync(join(t.bundlesDir, shared.slice(7)))).toBe(false);
    await t.writer.close();
  });

  it("ref shape: traversal / odd refs never reach a path, in ticket, url and row", async () => {
    const t = await serving({ "plugin-a": "A\n" });
    const hex = t.ref("plugin-a").slice(7);
    writeFileSync(join(t.dir, "secret"), "S");
    for (const id of [`sha256:../${"a".repeat(61)}`, `sha256:${hex}/../${hex}`, `sha256:${hex}\n`, `sha256:${hex.toUpperCase()}`, `sha256:${hex}.tmp`, `sha256:${hex} `, hex, "sha256:..%2f..%2fsecret"]) {
      expect(readWebBundle(t.bundlesDir, id)).toBeNull();
    }
    // a row (even a self-written, odd one) naming a traversal ref gives no ref
    const r = t.row("plugin-a")!;
    for (const web of ["sha256:../../secret", `sha256:${hex}/..`, `${"sha256:"}${hex}\n`]) {
      await t.writer.submit((tx) => putRow(tx, t.stream, "plugin:plugin-a", { ...r, files: { web } }));
      expect(pluginWebRef(t.row("plugin-a")!.files)).toBeNull();
    }
    await t.writer.close();
  });

});
