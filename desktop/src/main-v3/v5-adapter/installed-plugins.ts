// Installed v3 packages live in the selected profile. Their approvals are owned by this adapter.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Command, PluginView } from "../../contract";
import { PluginName } from "../../contract/views-settings";
import { ofKind } from "../../core/plugins/contributions";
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
  private readonly hashes = new Map<string, Map<string, FileHash>>();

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
    return { ...scan, plugins: scan.plugins.filter(({ name }) => !this.isReserved(name)) };
  }

  private isReserved(name: string): boolean {
    return name.startsWith("botling.") || this.reserved().has(name);
  }

  manifest(name: string) {
    if (this.isReserved(name) || !lstatSync(this.dir, { throwIfNoEntry: false })?.isDirectory()) return null;
    const result = readCompatPlugin(this.dir, name);
    return typeof result === "string" ? null : result;
  }

  skillRoots(): { plugin: string; root: string }[] {
    return this.scan().plugins.flatMap(({ name }) => {
      if (!this.approved(name)) return [];
      const manifest = this.manifest(name);
      const roots = new Set(ofKind(manifest?.contributions ?? [], "agent")
        .flatMap(({ skills }) => skills.map(({ dir }) => join(this.dir, name, dirname(dir)))));
      return [...roots].map((root) => ({ plugin: name, root }));
    });
  }

  asks(name: string, fresh = false): Asks | null {
    const manifest = this.manifest(name);
    if (!manifest || (!manifest.host && !manifest.web)) return null;
    try {
      const codeHash = this.hash(name, fresh);
      const reads = manifest.permissions.map((permission) => `plugin capability: ${permission.slice(0, 160)}`);
      if (manifest.host) reads.unshift(
        "native code with your OS account's file, process and network access",
        "plugin hooks may inspect and rewrite outgoing messages",
      );
      return { codeHash, tier: manifest.host ? "write" : "read", reads, requests: [] };
    } catch { return null; }
  }

  private hash(name: string, fresh: boolean): string {
    const prior = fresh ? undefined : this.hashes.get(name);
    const next = new Map<string, FileHash>();
    try {
      const digest = packageHash(join(this.dir, name), prior, next);
      if (!this.hashes.has(name) && this.hashes.size >= 200) this.hashes.clear();
      this.hashes.set(name, next);
      return digest;
    } catch (error) {
      this.hashes.delete(name);
      throw error;
    }
  }

  approvedHash(name: string, fresh = false): string | undefined {
    if (this.isReserved(name) || !PluginName.safeParse(name).success) return undefined;
    if (!lstatSync(this.dir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
    const hash = this.state.read().find((row) => row.name === name)?.hash;
    if (hash === undefined) return undefined;
    try { return this.hash(name, fresh) === hash ? hash : undefined; }
    catch { return undefined; }
  }

  approved(name: string): boolean { return this.approvedHash(name) !== undefined; }

  revoke(name: string): Answer | null {
    if (this.isReserved(name) || !PluginName.safeParse(name).success) return null;
    const rows = this.state.read();
    const others = rows.filter((row) => row.name !== name);
    if (rows.length === others.length && !this.manifest(name)) return null;
    if (rows.length !== others.length) this.state.write(others);
    this.hashes.delete(name);
    return ok({});
  }

  decide(cmd: Grant): Answer | null {
    const asks = this.asks(cmd.plugin, true);
    if (!asks) return null;
    if (asks.codeHash !== cmd.codeHash) return fail("conflict", "The installed plugin changed. Review its new permission request.");
    const rows = this.state.read();
    const others = rows.filter(({ name }) => name !== cmd.plugin);
    if (cmd.tier === "none") {
      if (cmd.reads.length || cmd.requests.length) return fail("bad_request", "Revocation carries no permissions.");
      return this.revoke(cmd.plugin);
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

interface FileHash { stamp: string; digest: string }

const fileStat = (path: string) => lstatSync(path, { bigint: true });
const stampOf = (stat: ReturnType<typeof fileStat>): string => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

/** Grant changes to executable assets (including helpers) independently of the installed version string. */
function packageHash(root: string, prior: ReadonlyMap<string, FileHash> | undefined, next: Map<string, FileHash>): string {
  const hash = createHash("sha256");
  let remaining = 32 * 1024 * 1024;
  let entries = 0;
  const visit = (parts: string[]) => {
    const path = join(root, ...parts);
    const stat = fileStat(path);
    if (++entries > 2_000 || parts.length > 24) throw new Error("Plugin package is too large.");
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        visit([...parts, name]);
      }
      return;
    }
    if (!stat.isFile() || stat.nlink !== 1n || /[\\]/.test(parts.join("/"))) throw new Error("Plugin package contains an unsafe file.");
    const size = Number(stat.size);
    const cap = Math.min(remaining, WEB_BYTES, size);
    if (size > cap) throw new Error("Plugin package is too large.");
    const stamp = stampOf(stat);
    let entry = prior?.get(path);
    if (entry?.stamp !== stamp) {
      const file = openInside(root, parts, cap);
      if (!file.ok || !file.bytes || file.size !== size || stampOf(fileStat(path)) !== stamp) throw new Error("Plugin package changed while read.");
      entry = { stamp, digest: createHash("sha256").update(file.bytes).digest("hex") };
    }
    next.set(path, entry);
    remaining -= size;
    hash.update(JSON.stringify([parts, size, entry.digest]));

  };
  visit([]);
  return hash.digest("hex");
}
