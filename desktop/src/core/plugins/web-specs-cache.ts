// Cached `plugins.web` assembly and version stamp for PluginRegistry / Plugins.
// Avoids re-reading ~8.6 MB of plugin web bundles from disk and re-sending unchanged code over the wire.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ResultOf, WebPluginSpecView } from "../../contract";
import type { JSONValue } from "./manifest";
import type { InstalledPlugin, WebSpec } from "./registry";

export interface WebSpecsHost {
  readonly plugins: readonly InstalledPlugin[];
  readonly disabled: readonly string[];
  readonly lastGood: ReadonlyMap<string, WebSpec>;
  readonly lastSent: Map<string, WebSpec>;
  resolvedSettings(plugin: InstalledPlugin): Record<string, JSONValue>;
}

interface CachedWebSpecs {
  signature: string;
  version: number;
  hash: string;
  specs: WebSpec[];
  views: WebPluginSpecView[];
  /** Each view's content key, hashed at the first `byRef` ask. */
  refs?: string[];
}

/** `sha256:` of the bytes a view's source is as UTF-8: the key its web bundle is kept under (server/content/plugin-bundle.ts). */
const sourceRef = (source: string) => `sha256:${createHash("sha256").update(source).digest("hex")}`;

/** The entry's views as one ask wants them: whole, or (`need` given: a `byRef` ask) with a source only for the refs in it. */
function viewsFor(entry: CachedWebSpecs, need: ReadonlySet<string> | undefined): ResultOf<"plugins.web">["specs"] {
  if (!need) return [...entry.views];
  const refs = (entry.refs ??= entry.views.map((view) => sourceRef(view.source)));
  return entry.views.map((view, index) => {
    const ref = refs[index]!;
    return { ...view, ...(need.has(ref) ? {} : { source: "" }), sourceRef: ref };
  });
}

function toViews(specs: readonly WebSpec[]): WebPluginSpecView[] {
  return specs.slice(0, 100).map((spec) => ({
    name: spec.name,
    version: spec.version.slice(0, 100),
    source: spec.source.slice(0, 5_000_000),
    styles: spec.styles
      .slice(0, 20)
      .map((style) => `botling-chat://chat/plugin-files/${spec.name}/${style.split("/").map(encodeURIComponent).join("/")}`),
    settings: spec.settings,
    ...(spec.builtIn ? { builtIn: true } : {}),
    commands: spec.commands.slice(0, 100).map((command) => ({
      id: command.id.slice(0, 200),
      title: command.title.slice(0, 200),
      ...(command.key ? { key: command.key.slice(0, 40) } : {}),
    })),
  }));
}

export class WebSpecsCache {
  private version = 0;
  private cached: CachedWebSpecs | null = null;
  private prevSeq = 0;
  private readonly prevIds = new WeakMap<WebSpec, number>();

  constructor(private readonly readText: (file: string) => string = (file) => readFileSync(file, "utf8")) {}

  private prevId(spec: WebSpec): number {
    let id = this.prevIds.get(spec);
    if (id === undefined) {
      id = ++this.prevSeq;
      this.prevIds.set(spec, id);
    }
    return id;
  }

  /**
   * Stat + metadata signature of every plugin that contributes to `webSpecs()`.
   * Intentionally excludes unrelated non-web plugins so changing a non-web plugin keeps the stamp stable.
   */
  private signature(host: WebSpecsHost): string {
    const parts: string[] = [];
    for (const plugin of host.plugins) {
      const name = plugin.manifest.name;
      if (host.disabled.includes(name)) continue;
      if (plugin.failure) {
        const previous = host.lastGood.get(name);
        if (!previous) continue;
        parts.push(`prev:${name}:${this.prevId(previous)}:${JSON.stringify(host.resolvedSettings(plugin))}`);
        continue;
      }
      const web = plugin.manifest.ccb?.web;
      if (!web) continue;
      const file = join(plugin.folder, web);
      let statPart: string;
      try {
        const stat = statSync(file, { bigint: true });
        statPart = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      } catch {
        statPart = "missing";
      }
      const styles = plugin.manifest.ccb?.styles ?? [];
      const commands = plugin.manifest.ccb?.contributes?.commands ?? [];
      parts.push(
        `web:${name}:${plugin.folder}:${web}:${plugin.manifest.version}:${plugin.builtIn ? "1" : "0"}:${statPart}:`
        + `${JSON.stringify(styles)}:${JSON.stringify(commands)}:${JSON.stringify(host.resolvedSettings(plugin))}`,
      );
    }
    return parts.join("\n");
  }

  private load(host: WebSpecsHost, sig: string): CachedWebSpecs {
    if (this.cached && this.cached.signature === sig) return this.cached;
    let allRead = true;
    const specs: WebSpec[] = [];
    for (const plugin of host.plugins) {
      const name = plugin.manifest.name;
      if (host.disabled.includes(name)) continue;
      if (plugin.failure) {
        const previous = host.lastGood.get(name);
        if (previous) specs.push({ ...previous, settings: host.resolvedSettings(plugin) });
        continue;
      }
      const web = plugin.manifest.ccb?.web;
      if (!web) continue;
      let source: string;
      try { source = this.readText(join(plugin.folder, web)); } catch { allRead = false; continue; }
      const spec: WebSpec = {
        name,
        version: plugin.manifest.version,
        source,
        styles: [...(plugin.manifest.ccb?.styles ?? [])],
        settings: host.resolvedSettings(plugin),
        commands: (plugin.manifest.ccb?.contributes?.commands ?? []).map((command) => ({ ...command })),
        ...(plugin.builtIn ? { builtIn: true } : {}),
      };
      host.lastSent.set(name, spec);
      specs.push(spec);
    }
    const views = toViews(specs);
    const version = ++this.version;
    const hash = createHash("sha256").update(sig).digest("hex").slice(0, 12);
    const entry: CachedWebSpecs = { signature: sig, version, hash, specs, views };
    this.cached = allRead ? entry : null;
    return entry;
  }

  /** Raw web specs for `PluginRegistry.webSpecs()`, reusing cached disk reads while unchanged. */
  specs(host: WebSpecsHost): WebSpec[] {
    const sig = this.signature(host);
    return [...this.load(host, sig).specs];
  }

  /**
   * Wire answer for `plugins.web`: returns `{ specs: [], stamp, unchanged: true }` when `have` matches
   * the already-loaded current state; otherwise reads changed files and returns `{ specs, stamp }`.
   */
  answer(host: WebSpecsHost, epoch: string, have?: string, need?: ReadonlySet<string>): ResultOf<"plugins.web"> {
    const sig = this.signature(host);
    if (this.cached && this.cached.signature === sig) {
      const stamp = `${epoch}:${this.cached.version}:${this.cached.hash}`;
      if (have !== undefined && have === stamp) {
        return { specs: [], stamp, unchanged: true };
      }
      return { specs: viewsFor(this.cached, need), stamp };
    }
    const entry = this.load(host, sig);
    const stamp = `${epoch}:${entry.version}:${entry.hash}`;
    return { specs: viewsFor(entry, need), stamp };
  }
}
