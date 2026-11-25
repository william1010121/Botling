import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, parse } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { applyV4CandidateGuard, V4_CANDIDATE_APP_ID } from "../../src/main-v3/paths";
import { botlingdLaunchSpec, serverPaths } from "../../src/main-v3/server-client";
import { desktop, tempDir } from "../helpers";

const requireConfig = createRequire(import.meta.url);

it("requires an explicit local candidate profile and refuses a misspelt or conflicting profile", async () => {
  const packageScript = pathToFileURL(join(desktop, "scripts", "package.mjs"));
  const { resolveBuilderConfigPath, runPackage } = await import(packageScript.href);
  expect(resolveBuilderConfigPath(["--v4", "--dir"], desktop)).toBe(join(desktop, "electron-builder.v4.config.cjs"));
  expect(resolveBuilderConfigPath(["--v3", "--dir"], desktop)).toBe(join(desktop, "electron-builder.v3.config.cjs"));
  expect(resolveBuilderConfigPath(["--dir"], desktop)).toBe(join(desktop, "electron-builder.config.cjs"));
  expect(() => resolveBuilderConfigPath(["--4"], desktop)).toThrow("Unrecognized packaging option.");
  expect(() => resolveBuilderConfigPath(["--v3", "--v4"], desktop)).toThrow("Choose one packaging profile.");
  await expect(runPackage(["--v4"])).rejects.toThrow("requires a local --dir build");
  vi.stubEnv("BOTLING_RELEASE_BUILD", "1");
  try {
    await expect(runPackage(["--v4", "--dir"])).rejects.toThrow("requires a local --dir build");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("stamps the candidate without publishing or changing the V3 updater profile", () => {
  const filename = join(desktop, "electron-builder.v4.config.cjs");
  const v3 = requireConfig(join(desktop, "electron-builder.v3.config.cjs"));
  const config = requireConfig(filename);
  expect(config).toMatchObject({
    appId: V4_CANDIDATE_APP_ID, productName: "Botling 4 Candidate", publish: null,
    extraMetadata: { main: "out/main-v3/main.cjs", appId: V4_CANDIDATE_APP_ID, version: "4.0.0-alpha.1", botlingV4Candidate: true },
    electronFuses: { runAsNode: false }, mac: { identity: "-", notarize: false },
  });
  expect(v3.publish[0].channel).toBe("v3");
  expect(v3.extraMetadata.botlingV4Candidate).toBeUndefined();
  vi.stubEnv("BOTLING_V4_VERSION", "3.2.3");
  delete requireConfig.cache[filename];
  try {
    expect(() => requireConfig(filename)).toThrow("must be a 4.x.y");
  } finally {
    delete requireConfig.cache[filename];
    vi.unstubAllEnvs();
  }
});

it("isolates the default candidate paths and removes inherited V3 routes", () => {
  const root = tempDir("v4-paths");
  const appData = join(root, "app-data");
  try {
    mkdirSync(appData);
    const v3 = join(appData, "Botling 3");
    const env: Record<string, string | undefined> = {
      BOTLING_DATA_DIR: v3, BOTLING_APP_DATA_DIR: v3, BOTLING_SERVER_DATA_DIR: join(v3, "server"),
      BOTLING_SERVER_SOCKET: join(v3, "server", "botlingd.sock"), BOTLING_UPDATE_CHANNEL: "v3", BOTLING_SERVER_PORT: "8744",
    };
    const candidate = join(appData, "Botling 4 Candidate");
    expect(applyV4CandidateGuard({ root, env, appData })).toBe(candidate);
    expect(env).toEqual({
      BOTLING_DATA_DIR: candidate, BOTLING_APP_DATA_DIR: candidate, BOTLING_SERVER_DATA_DIR: join(candidate, "server"),
      BOTLING_SERVER_PORT: "0",
    });
    const paths = serverPaths(env);
    expect(paths.socket).toBe(join(candidate, "server", "botlingd.sock"));
    const launch = botlingdLaunchSpec(env, paths, { packaged: true });
    expect(launch.env.BOTLING_SERVER_PORT).toBe("0");
    expect(launch.env.BOTLING_SERVER_SOCKET).toBeUndefined();
    applyV4CandidateGuard({ root, env: launch.env, appData });
    expect(serverPaths(launch.env)).toEqual(paths);
    expect(() => applyV4CandidateGuard({ root, appData, env: { BOTLING_V4_CANDIDATE_DIR: "relative" } })).toThrow("must be absolute");
    expect(() => applyV4CandidateGuard({ root, appData, env: { BOTLING_V4_CANDIDATE_DIR: join(v3, "child") } })).toThrow("separate data folder");
    expect(() => applyV4CandidateGuard({ root, appData, env: { BOTLING_V4_CANDIDATE_DIR: appData } })).toThrow("separate data folder");
    expect(() => applyV4CandidateGuard({ root, appData, env: { BOTLING_V4_CANDIDATE_DIR: parse(root).root } })).toThrow("separate data folder");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("refuses alternate spellings of uncreated protected directories", () => {
  const root = tempDir("v4-uncreated");
  try {
    const parent = join(root, "actual");
    const alias = join(root, "alias");
    mkdirSync(parent);
    symlinkSync(parent, alias, "dir");
    const appData = join(parent, "Application Support");
    for (const candidate of [
      join(alias, "Application Support", "Botling 3", "server"),
      join(alias, "Application Support"),
      join(alias, ".data-v3", "server"),
    ]) {
      expect(() => applyV4CandidateGuard({
        root: parent, appData, env: { BOTLING_V4_CANDIDATE_DIR: candidate },
      })).toThrow("separate data folder");
    }
    const safe = join(alias, "Application Support", "candidate");
    expect(applyV4CandidateGuard({ root: parent, appData, env: { BOTLING_V4_CANDIDATE_DIR: safe } })).toBe(safe);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "darwin")("protects an uncreated V3 directory through the macOS /tmp alias", () => {
  const root = mkdtempSync("/tmp/v4-path-");
  try {
    const actual = realpathSync.native(root);
    expect(actual).not.toBe(root);
    const appData = join(actual, "Application Support");
    const candidate = join("/tmp", basename(root), "Application Support", "Botling 3");
    expect(() => applyV4CandidateGuard({
      root: actual, appData, env: { BOTLING_V4_CANDIDATE_DIR: candidate },
    })).toThrow("separate data folder");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("refuses a candidate descendant which aliases the V3 server folder", () => {
  const root = tempDir("v4-alias");
  try {
    const appData = join(root, "app-data");
    const candidate = join(root, "candidate");
    const old = join(appData, "Botling 3", "server");
    mkdirSync(old, { recursive: true });
    mkdirSync(candidate);
    symlinkSync(old, join(candidate, "server"), "dir");
    expect(() => applyV4CandidateGuard({ root, appData, env: { BOTLING_V4_CANDIDATE_DIR: candidate } })).toThrow("separate data folder");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
