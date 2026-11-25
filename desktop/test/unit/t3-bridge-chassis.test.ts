// Botling 4 Phase 1B-1: vendored t3 bundle, build plumbing, engineBackend flag, loader.ts, and claude-history.ts.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Core } from "../../src/core/server";
import {
  engineBackends,
  engineBackendStamp,
  launchSettings,
} from "../../src/core/settings";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import { Layout } from "../../src/core/store/workspace";
import {
  loadT3Providers,
  resetT3ProvidersCache,
  resolveT3BundlePath,
  type T3ProvidersModule,
} from "../../src/core/agent/t3-bridge/loader";
import {
  CLAUDE_HISTORY_METHODS,
  runClaudeHistory,
  runClaudeHistoryCli,
  sanitizeClaudeHistoryError,
  validateClaudeHistoryArgs,
} from "../../src/core/agent/t3-bridge/claude-history";
import { tempDir } from "../helpers";

const desktopRoot = resolve(__dirname, "../..");
const repoRoot = resolve(desktopRoot, "..");
const vendorDir = join(desktopRoot, "vendor", "t3");
const req = createRequire(import.meta.url);

function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

afterEach(() => {
  resetT3ProvidersCache();
  vi.restoreAllMocks();
});

describe("Phase 1B-1 vendored t3 bundle, MANIFEST, sync script, and build plumbing", () => {
  it("tracks desktop/vendor/t3/t3-providers.mjs + .d.ts + MANIFEST.json with matching SHA-256 and byte count", () => {
    const manifestPath = join(vendorDir, "MANIFEST.json");
    const mjsPath = join(vendorDir, "t3-providers.mjs");
    const dtsPath = join(vendorDir, "t3-providers.d.ts");

    expect(existsSync(manifestPath)).toBe(true);
    expect(existsSync(mjsPath)).toBe(true);
    expect(existsSync(dtsPath)).toBe(true);

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      repo: string;
      branch: string;
      commit: string;
      upstreamCommit: string;
      mjsSha256: string;
      dtsSha256: string;
      mjsBytes: number;
    };
    expect(manifest.repo).toBe("william1010121/t3-agent-kit");
    expect(manifest.branch).toBe("local/botling-claude-port-discovery");
    expect(manifest.commit).toBe("b799991b926ae52892d8233df156ec8295c50bed");
    expect(manifest.upstreamCommit).toBe("c198f73b3766090e02cace1a8b14f439f9fc63b6");
    expect(manifest.mjsSha256).toBe(sha256File(mjsPath));
    expect(manifest.dtsSha256).toBe(sha256File(dtsPath));
    expect(manifest.mjsBytes).toBe(statSync(mjsPath).size);

    const tracked = execFileSync("git", ["-C", repoRoot, "ls-files", "desktop/vendor/t3/"], { encoding: "utf8" })
      .trim()
      .split("\n")
      .filter(Boolean)
      .sort();
    expect(tracked).toEqual([
      "desktop/vendor/t3/MANIFEST.json",
      "desktop/vendor/t3/t3-providers.d.ts",
      "desktop/vendor/t3/t3-providers.mjs",
    ]);
  });

  it("excludes desktop/vendor/ from check-lines.mjs so the vendored bundle never trips the 800-line gate", async () => {
    const mod = (await import("../../scripts/check-lines.mjs" as string)) as {
      isProductFile: (p: string) => boolean;
    };
    expect(mod.isProductFile("desktop/vendor/t3/t3-providers.mjs")).toBe(false);
    expect(mod.isProductFile("desktop/vendor/t3/t3-providers.d.ts")).toBe(false);
    expect(mod.isProductFile("desktop/src/core/agent/t3-bridge/loader.ts")).toBe(true);
  });

  it("sync-t3-bundle.mjs deterministically copies files, writes MANIFEST.json, and fails closed when inputs are missing", () => {
    const syncScript = join(desktopRoot, "scripts", "sync-t3-bundle.mjs");
    const src = tempDir("sync-t3-src");
    const dst = tempDir("sync-t3-dst");
    mkdirSync(join(src, "dist"), { recursive: true });
    writeFileSync(join(src, "dist", "t3-providers.mjs"), "export const ok = 1;\n");
    writeFileSync(join(src, "dist", "t3-providers.d.ts"), "export declare const ok: number;\n");
    writeFileSync(join(src, "upstream.json"), JSON.stringify({ commit: "deadbeef".repeat(5) }));

    const okRes = spawnSync(
      process.execPath,
      [
        syncScript,
        "--from",
        src,
        "--to",
        dst,
        "--commit",
        "12345678".repeat(5),
        "--branch",
        "feat/test",
      ],
      { encoding: "utf8" },
    );
    expect(okRes.status, okRes.stderr).toBe(0);
    const written = JSON.parse(readFileSync(join(dst, "MANIFEST.json"), "utf8")) as Record<string, unknown>;
    expect(written).toEqual({
      repo: "william1010121/t3-agent-kit",
      branch: "feat/test",
      commit: "12345678".repeat(5),
      upstreamCommit: "deadbeef".repeat(5),
      mjsSha256: sha256File(join(src, "dist", "t3-providers.mjs")),
      dtsSha256: sha256File(join(src, "dist", "t3-providers.d.ts")),
      mjsBytes: Buffer.byteLength("export const ok = 1;\n"),
    });

    const missing = tempDir("sync-t3-missing");
    const failRes = spawnSync(process.execPath, [syncScript, "--from", missing, "--to", dst], { encoding: "utf8" });
    expect(failRes.status).not.toBe(0);
  });

  it("places out/t3/t3-providers.mjs ONCE during build without duplicating in core/server/main-v3 and includes it in electron-builder configs (L-028)", () => {
    const outMjs = join(desktopRoot, "out", "t3", "t3-providers.mjs");
    expect(existsSync(outMjs)).toBe(true);
    const manifest = JSON.parse(readFileSync(join(vendorDir, "MANIFEST.json"), "utf8")) as { mjsSha256: string };
    expect(sha256File(outMjs)).toBe(manifest.mjsSha256);

    for (const dir of ["core", "server", "main-v3"]) {
      expect(existsSync(join(desktopRoot, "out", dir, "t3-providers.mjs")), dir).toBe(false);
    }

    for (const cfgFile of ["electron-builder.config.cjs", "electron-builder.v3.config.cjs"]) {
      const cfg = req(join(desktopRoot, cfgFile)) as { files: string[] };
      expect(cfg.files, cfgFile).toContain("out/**/*");
      expect(cfg.files.some((pattern) => pattern.includes("!out/t3")), cfgFile).toBe(false);
    }
  });
});

describe("Phase 1B-1 per-engine feature flag (engineBackend)", () => {
  it("defaults to legacy everywhere and parses global or per-engine settings strictly (CS-01)", () => {
    expect(engineBackends({}, { env: {}, packaged: false })).toEqual({
      claude: "legacy",
      codex: "legacy",
      agy: "legacy",
    });
    expect(engineBackends({ engineBackend: "t3" }, { env: {}, packaged: false })).toEqual({
      claude: "t3",
      codex: "t3",
      agy: "t3",
    });
    expect(engineBackends({ engineBackend: "legacy" }, { env: {}, packaged: false })).toEqual({
      claude: "legacy",
      codex: "legacy",
      agy: "legacy",
    });
    expect(engineBackends({ engineBackend: { agy: "t3", codex: "legacy" } }, { env: {}, packaged: false })).toEqual({
      claude: "legacy",
      codex: "legacy",
      agy: "t3",
    });

    // Fail closed on invalid values, inherited prototype keys, and prototype-key names.
    const inherited = Object.create({ agy: "t3", claude: "t3" }) as Record<string, unknown>;
    expect(engineBackends({ engineBackend: inherited }, { env: {}, packaged: false })).toEqual({
      claude: "legacy",
      codex: "legacy",
      agy: "legacy",
    });
    const protoPayload = JSON.parse('{"__proto__":{"agy":"t3"},"constructor":"t3","toString":"t3","agy":"invalid","codex":123}') as Record<string, unknown>;
    expect(engineBackends({ engineBackend: protoPayload }, { env: {}, packaged: false })).toEqual({
      claude: "legacy",
      codex: "legacy",
      agy: "legacy",
    });
    for (const bad of ["unknown", "constructor", "__proto__", 1, true, null, ["t3"]]) {
      expect(engineBackends({ engineBackend: bad }, { env: {}, packaged: false })).toEqual({
        claude: "legacy",
        codex: "legacy",
        agy: "legacy",
      });
    }
  });

  it("honors BOTLING_ENGINE_BACKEND only when unpackaged and ignores it when packaged (L-013)", () => {
    expect(
      engineBackends({}, { env: { BOTLING_ENGINE_BACKEND: "t3" }, packaged: false }),
    ).toEqual({ claude: "t3", codex: "t3", agy: "t3" });

    expect(
      engineBackends(
        { engineBackend: { claude: "t3" } },
        { env: { BOTLING_ENGINE_BACKEND: '{"agy":"t3"}' }, packaged: false },
      ),
    ).toEqual({ claude: "t3", codex: "legacy", agy: "t3" });

    expect(
      engineBackends({}, { env: { BOTLING_ENGINE_BACKEND: "agy=t3,codex=t3,bad=t3,claude=bogus" }, packaged: false }),
    ).toEqual({ claude: "legacy", codex: "t3", agy: "t3" });

    // Malformed env fails closed without throwing.
    for (const bad of ["bogus", "{not-json", '{"constructor":"t3","__proto__":{"agy":"t3"}}', "[]"]) {
      expect(
        engineBackends({}, { env: { BOTLING_ENGINE_BACKEND: bad }, packaged: false }),
      ).toEqual({ claude: "legacy", codex: "legacy", agy: "legacy" });
    }

    // Packaged mode strictly ignores BOTLING_ENGINE_BACKEND.
    expect(
      engineBackends({}, { env: { BOTLING_ENGINE_BACKEND: "t3" }, packaged: true }),
    ).toEqual({ claude: "legacy", codex: "legacy", agy: "legacy" });
    expect(
      engineBackends(
        { engineBackend: { agy: "t3" } },
        { env: { BOTLING_ENGINE_BACKEND: "legacy" }, packaged: true },
      ),
    ).toEqual({ claude: "legacy", codex: "legacy", agy: "t3" });
  });

  it("exposes engineBackends via launchSettings and triggers deferred head restart via pluginStamp", async () => {
    expect(launchSettings({}).engineBackends).toEqual({ claude: "legacy", codex: "legacy", agy: "legacy" });
    expect(launchSettings({ engineBackend: { agy: "t3" } }).engineBackends).toEqual({
      claude: "legacy",
      codex: "legacy",
      agy: "t3",
    });
    expect(engineBackendStamp({ engineBackend: { agy: "t3" } }, ["claude", "agy"], { env: {}, packaged: false })).toEqual([
      "engine-backend:agy=t3",
      "engine-backend:claude=legacy",
    ]);

    const dataDir = tempDir("engine-backend-core");
    const core = new Core({
      dataDir,
      headConfig() {
        throw new Error("No agent allowed");
      },
      emit() {},
      deferStartup: true,
      routineTickMs: 0,
      componentScanMs: 0,
      waitingScanMs: 0,
      watchMs: 0,
      quitTidyMs: 0,
    });
    const mainBot = core.bots.get(MAIN_BOT_ID)!;
    try {
      const beforeStamp = mainBot.options.pluginStamp!();
      expect(beforeStamp).toContain("engine-backend:claude=legacy");

      mainBot.headRun.loadedPluginStamp = beforeStamp;
      mainBot.head = { running: true } as never;

      // Flipping an inactive engine does not change this Claude-only bot's stamp or request restart.
      writeFileSync(Layout.settings(dataDir), JSON.stringify({ engineBackend: { codex: "t3" } }));
      expect(mainBot.options.pluginStamp!()).toEqual(beforeStamp);
      mainBot.reloadPlugins();
      expect(mainBot.restartPending).toBe(false);

      // Flipping the active engine changes pluginStamp and queues a deferred head restart.
      writeFileSync(Layout.settings(dataDir), JSON.stringify({ engineBackend: { claude: "t3" } }));
      const afterStamp = mainBot.options.pluginStamp!();
      expect(afterStamp).toContain("engine-backend:claude=t3");
      expect(afterStamp).not.toContain("engine-backend:claude=legacy");
      mainBot.reloadPlugins();
      expect(mainBot.restartPending).toBe(true);
      expect(mainBot.restartForPluginsOnly).toBe(true);

      // Reverting back drops the plugins-only pending restart.
      writeFileSync(Layout.settings(dataDir), JSON.stringify({ engineBackend: { claude: "legacy" } }));
      expect(mainBot.options.pluginStamp!()).toEqual(beforeStamp);
      mainBot.reloadPlugins();
      expect(mainBot.restartPending).toBe(false);
    } finally {
      mainBot.head = null;
      await core.shutdown();
    }
  });
});

describe("Phase 1B-1 t3-bridge/loader.ts", () => {
  it("resolves outDir/t3/t3-providers.mjs first, falls back to sibling/vendor, and fails closed when missing", () => {
    const customOut = tempDir("t3-loader-out");
    mkdirSync(join(customOut, "t3"), { recursive: true });
    const fakeBundle = join(customOut, "t3", "t3-providers.mjs");
    writeFileSync(fakeBundle, "export const sentinel = true;\n");
    expect(resolveT3BundlePath({ outDir: customOut })).toBe(fakeBundle);

    const siblingRoot = tempDir("t3-loader-sib");
    mkdirSync(join(siblingRoot, "t3"), { recursive: true });
    mkdirSync(join(siblingRoot, "server"), { recursive: true });
    const siblingBundle = join(siblingRoot, "t3", "t3-providers.mjs");
    writeFileSync(siblingBundle, "export const sentinel = true;\n");
    expect(resolveT3BundlePath({ fromDir: join(siblingRoot, "server") })).toBe(siblingBundle);

    // Falls back to vendored bundle when unbundled.
    expect(resolveT3BundlePath({ fromDir: join(desktopRoot, "src", "core", "agent", "t3-bridge") })).toBe(
      join(vendorDir, "t3-providers.mjs"),
    );

    const empty = tempDir("t3-loader-empty");
    expect(() => resolveT3BundlePath({ outDir: empty, fromDir: empty, fallbackToVendor: false })).toThrow(
      /t3-providers bundle not found/,
    );
  });

  it("dynamically imports out/t3/t3-providers.mjs, exposes expected exports, caches the promise, and does not poison cache on error", async () => {
    const firstPromise = loadT3Providers({ outDir: join(desktopRoot, "out") });
    const secondPromise = loadT3Providers({ outDir: join(desktopRoot, "out") });
    expect(secondPromise).toBe(firstPromise);

    const mod: T3ProvidersModule = await firstPromise;
    expect(typeof mod.openClaudeSdkQuery).toBe("function");
    expect(typeof mod.createClaudeSdkMcpServer).toBe("function");
    expect(typeof mod.makeClaudeAdapterV2).toBe("function");
    expect(mod.layerClaudeQueryRunner).toBeDefined();
    expect(mod.layerClaudePortDiscovery).toBeDefined();
    expect(typeof mod.makeCodexAdapterV2).toBe("function");
    expect(typeof mod.makeAntigravityAdapterV2).toBe("function");
    expect(typeof mod.runClaudeHistoryWorker).toBe("function");
    expect(mod.Effect).toBeDefined();

    // Failed dynamic import must evict from cache so a subsequent retry succeeds.
    const fakeDir = tempDir("t3-loader-retry");
    mkdirSync(join(fakeDir, "t3"), { recursive: true });
    const retryFile = join(fakeDir, "t3", "t3-providers.mjs");
    writeFileSync(retryFile, "export const placeholder = 1;\n");
    let attempts = 0;
    const importer = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("boom-load");
      return mod;
    });
    await expect(loadT3Providers({ bundlePath: retryFile, importer })).rejects.toThrow("boom-load");
    const retryPromise = loadT3Providers({ bundlePath: retryFile, importer });
    await expect(retryPromise).resolves.toBe(mod);
    expect(importer).toHaveBeenCalledTimes(2);
  });
});

describe("Phase 1B-1 t3-bridge/claude-history.ts", () => {
  it("validates allowed methods, sessionId, and JSON options strictly (CS-01, L-015)", () => {
    expect([...CLAUDE_HISTORY_METHODS]).toEqual(["forkSession", "getSessionMessages", "getSubagentMessages"]);
    expect(validateClaudeHistoryArgs(["getSessionMessages", "sess-1"])).toEqual({
      method: "getSessionMessages",
      sessionId: "sess-1",
      rawOptions: "{}",
    });
    expect(validateClaudeHistoryArgs(["forkSession", "sess-2", '{"limit":5}'])).toEqual({
      method: "forkSession",
      sessionId: "sess-2",
      rawOptions: '{"limit":5}',
    });

    for (const badMethod of [undefined, "", "constructor", "__proto__", "toString", "deleteSession"]) {
      expect(() => validateClaudeHistoryArgs([badMethod as string, "sess-1", "{}"])).toThrow(
        "Invalid Claude history method.",
      );
    }
    for (const badSession of [undefined, "", "   ", "bad\nsess", "bad\x00sess"]) {
      expect(() => validateClaudeHistoryArgs(["forkSession", badSession as string, "{}"])).toThrow(
        "Claude history session id is required.",
      );
    }
    for (const badOpts of ["[1,2]", "null", "123", '"hello"', "{bad sk-secret-token-999999999}"]) {
      let caught = "";
      try {
        validateClaudeHistoryArgs(["forkSession", "sess-1", badOpts]);
      } catch (err) {
        caught = (err as Error).message;
      }
      expect(caught).toBe("Invalid Claude history options JSON.");
      expect(caught).not.toContain("sk-secret-token-999999999");
    }
  });

  it("captures stdout from runClaudeHistoryWorker, returns JSON cleanly, and redacts secrets on error (L-015)", async () => {
    const worker = vi.fn(async (method: string | undefined, sessionId: string | undefined, rawOptions: string | undefined) => {
      process.stdout.write(JSON.stringify({ method, sessionId, options: JSON.parse(rawOptions ?? "{}") }));
    });
    const out = await runClaudeHistory(["getSessionMessages", "sess-42", '{"limit":10}'], { worker });
    expect(JSON.parse(out)).toEqual({
      method: "getSessionMessages",
      sessionId: "sess-42",
      options: { limit: 10 },
    });

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const okCode = await runClaudeHistoryCli(["forkSession", "sess-42", "{}"], {
      worker,
      writeStdout: (s) => stdoutChunks.push(s),
      writeStderr: (s) => stderrChunks.push(s),
    });
    expect(okCode).toBe(0);
    expect(stderrChunks).toEqual([]);
    expect(JSON.parse(stdoutChunks.join(""))).toMatchObject({ method: "forkSession", sessionId: "sess-42" });

    // Worker throws an error containing a secret token and newlines: stderr must be one clean redacted line.
    const secret = "sk-ant-api03-SUPERSECRETVALUE123456";
    const failingWorker = vi.fn(async () => {
      throw new Error(`upstream failed\nwith token ${secret} and Bearer topsecret999`);
    });
    const errOut: string[] = [];
    const errErr: string[] = [];
    const failCode = await runClaudeHistoryCli(["getSubagentMessages", "sess-42", '{"agentId":"a1"}'], {
      worker: failingWorker,
      writeStdout: (s) => errOut.push(s),
      writeStderr: (s) => errErr.push(s),
    });
    expect(failCode).toBe(1);
    expect(errOut).toEqual([]);
    const stderrText = errErr.join("");
    expect(stderrText).toContain("claude-history:");
    expect(stderrText).not.toContain(secret);
    expect(stderrText).not.toContain("topsecret999");
    expect(stderrText.trim()).not.toContain("\n");

    expect(sanitizeClaudeHistoryError(new Error("raw opts: " + '{"dir":"/secret"}'), '{"dir":"/secret"}')).not.toContain(
      '{"dir":"/secret"}',
    );
  });
});
