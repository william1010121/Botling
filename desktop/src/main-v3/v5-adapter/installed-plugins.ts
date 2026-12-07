// Installed v3 packages live in the selected profile. Their approvals are owned by this adapter.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Command, PluginView } from "../../contract";
import { stateFile } from "../../core/state-file";
import { fail, ok, type Answer } from "./answer";
import { openInside, readCompatPlugin, WEB_BYTES } from "./plugin-compat";
import { readBuiltinPlugins, type BuiltinScan } from "./plugins-bridge";

type Grant = Extract<Command, { type: "plugin.grant" }>;
type Asks = NonNullable<PluginView["asks"]>;
const saved = z.array(z.strictObject({ name: z.string(), hash: z.string().regex(/^[a-f0-9]{64}$/) })).max(200);

export class InstalledPlugins {
  readonly dir: string;
  private readonly state;

  constructor(profile: string, private readonly reserved: () => ReadonlySet<string>) {
    this.dir = join(profile, "plugins");
    this.state = stateFile({
      path: join(profile, "v5-adapter", "installed-plugin-grants.json"), dataDir: profile,
      schema: saved, fallback: () => [], onCorrupt: "fallback",
    });
  }

  scan(): BuiltinScan {
    if (!lstatSync(this.dir, { throwIfNoEntry: false })?.isDirectory()) return { plugins: [], broken: [] };
    const scan = readBuiltinPlugins(this.dir);
    return { ...scan, plugins: scan.plugins.filter(({ name }) => !this.reserved().has(name)) };
  }

  asks(name: string): Asks | null {
    if (this.reserved().has(name) || !lstatSync(this.dir, { throwIfNoEntry: false })?.isDirectory()) return null;
    const manifest = readCompatPlugin(this.dir, name);
    if (typeof manifest === "string" || (!manifest.host && !manifest.web)) return null;
    try {
      const codeHash = packageHash(join(this.dir, name));
      const reads = manifest.permissions.map((permission) => `plugin capability: ${permission.slice(0, 160)}`);
      if (manifest.host) reads.unshift("native code with your OS account's file, process and network access");
      return { codeHash, tier: manifest.host ? "write" : "read", reads, requests: [] };
    } catch { return null; }
  }

  approvedHash(name: string): string | undefined {
    const hash = this.state.read().find((row) => row.name === name)?.hash;
    return hash !== undefined && this.asks(name)?.codeHash === hash ? hash : undefined;
  }

  approved(name: string): boolean { return this.approvedHash(name) !== undefined; }

  decide(cmd: Grant): Answer | null {
    const asks = this.asks(cmd.plugin);
    if (!asks) return null;
    if (asks.codeHash !== cmd.codeHash) return fail("conflict", "The installed plugin changed. Review its new permission request.");
    const rows = this.state.read();
    const others = rows.filter(({ name }) => name !== cmd.plugin);
    if (cmd.tier === "none") {
      if (cmd.reads.length || cmd.requests.length) return fail("bad_request", "Revocation carries no permissions.");
      if (rows.length !== others.length) this.state.write(others);
      return ok({});
    }
    if (cmd.tier !== asks.tier || cmd.requests.length || JSON.stringify(cmd.reads) !== JSON.stringify(asks.reads)) {
      return fail("forbidden", "The approval must match the installed plugin's permission request.");
    }
    if (rows.length === others.length && rows.length >= 200) return fail("conflict", "The installed plugin approval list is full.");
    if (!rows.some(({ name, hash }) => name === cmd.plugin && hash === cmd.codeHash)) {
      this.state.write([...others, { name: cmd.plugin, hash: cmd.codeHash }]);
    }
    return ok({});
  }
}

/** Grant changes to executable assets (including helpers) independently of the installed version string. */
function packageHash(root: string): string {
  const hash = createHash("sha256");
  let remaining = 32 * 1024 * 1024;
  let entries = 0;
  const visit = (parts: string[]) => {
    const path = join(root, ...parts);
    const stat = lstatSync(path);
    if (++entries > 2_000 || parts.length > 24) throw new Error("Plugin package is too large.");
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        if (name.startsWith(".")) continue;
        visit([...parts, name]);
      }
      return;
    }
    if (!stat.isFile() || stat.nlink !== 1 || /[\\]/.test(parts.join("/"))) throw new Error("Plugin package contains an unsafe file.");
    const file = openInside(root, parts, Math.min(remaining, WEB_BYTES, stat.size));
    if (!file.ok || !file.bytes) throw new Error("Plugin package changed while read.");
    remaining -= file.size;
    hash.update(JSON.stringify([parts, file.size])).update(file.bytes);
  };
  visit([]);
  return hash.digest("hex");
}
