// Single ESM loader boundary for the prebundled t3-agent-kit runtime (`out/t3/t3-providers.mjs`).
// Compiled as CJS by desktop/build.mjs (target: node22), esbuild preserves `await import(href)` verbatim.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as T3Providers from "../../../../vendor/t3/t3-providers";

export type T3ProvidersModule = typeof T3Providers;

export interface LoadT3ProvidersOptions {
  /** Root build output directory containing `t3/t3-providers.mjs` (e.g. `desktop/out` or `app.asar/out`). */
  outDir?: string;
  /** Explicit path to a bundle file (skips search order when set). */
  bundlePath?: string;
  /** Calling module directory override (defaults to `__dirname`). */
  fromDir?: string;
  /** Whether to fall back to `desktop/vendor/t3/t3-providers.mjs` for unbundled test runs (default true). */
  fallbackToVendor?: boolean;
  /** Injectable dynamic importer for deterministic tests. */
  importer?: (href: string) => Promise<T3ProvidersModule>;
}

const moduleCache = new Map<string, Promise<T3ProvidersModule>>();

/** Resolves the single-file ESM `t3-providers.mjs` bundle path, failing closed if absent. */
export function resolveT3BundlePath(options: LoadT3ProvidersOptions = {}): string {
  if (options.bundlePath) {
    const explicit = resolve(options.bundlePath);
    if (!existsSync(explicit)) throw new Error(`t3-providers bundle not found: ${explicit}`);
    return explicit;
  }

  const fromDir = options.fromDir ? resolve(options.fromDir) : __dirname;
  const candidates: string[] = [];
  if (options.outDir) candidates.push(join(resolve(options.outDir), "t3", "t3-providers.mjs"));
  candidates.push(join(fromDir, "..", "t3", "t3-providers.mjs"));
  candidates.push(join(fromDir, "t3", "t3-providers.mjs"));
  if (options.fallbackToVendor !== false) {
    candidates.push(resolve(fromDir, "..", "..", "..", "..", "vendor", "t3", "t3-providers.mjs"));
  }

  const unique = [...new Set(candidates)];
  for (const candidate of unique) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`t3-providers bundle not found (checked: ${unique.join(", ")})`);
}

/** Clears the cached module promises (for tests). */
export function resetT3ProvidersCache(): void {
  moduleCache.clear();
}

/** Lazily loads and caches `t3-providers.mjs` via runtime dynamic ESM `import()`. */
export function loadT3Providers(options: LoadT3ProvidersOptions = {}): Promise<T3ProvidersModule> {
  const resolved = resolveT3BundlePath(options);
  const existing = moduleCache.get(resolved);
  if (existing) return existing;

  const href = pathToFileURL(resolved).href;
  const load = options.importer ?? ((url: string) => import(url) as Promise<T3ProvidersModule>);
  const pending = Promise.resolve()
    .then(() => load(href))
    .catch((error: unknown) => {
      moduleCache.delete(resolved);
      throw error;
    });
  moduleCache.set(resolved, pending);
  return pending;
}
