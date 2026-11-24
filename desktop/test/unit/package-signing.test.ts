import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(here, "../..");
const v2ConfigPath = join(desktopRoot, "electron-builder.config.cjs");
const v3ConfigPath = join(desktopRoot, "electron-builder.v3.config.cjs");
const packageScriptPath = join(desktopRoot, "scripts/package.mjs");

const req = createRequire(import.meta.url);

interface SigningDecision {
  mode: "explicit" | "local-certificate" | "adhoc";
  detectedIdentity: string | null;
  envPatch: Record<string, string | null>;
}

interface PackageSigningModule {
  DEFAULT_SIGN_TEAM_ID: string;
  parseDeveloperIdIdentity: (output: unknown, teamId?: unknown) => string | null;
  toElectronBuilderCscName: (identity: unknown) => string | null;
  findMacCodeSigningIdentities: (
    timeoutMs?: number,
    spawn?: (cmd: string, args: string[], opts: Record<string, unknown>) => {
      status?: number | null;
      stdout?: unknown;
      error?: Error;
    } | null,
  ) => string | null;
  resolveMacSigningEnv: (
    env?: Record<string, string | undefined>,
    options?: {
      platform?: NodeJS.Platform;
      findIdentities?: () => string | null;
    },
  ) => SigningDecision;
}

const pkgMod = (await import(pathToFileURL(packageScriptPath).href)) as PackageSigningModule;

const ENV_KEYS = [
  "CSC_LINK",
  "CSC_NAME",
  "CSC_IDENTITY_AUTO_DISCOVERY",
  "BOTLING_SIGN_TEAM_ID",
  "CI",
  "APPLE_API_KEY",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER",
  "APPLE_ID",
  "APPLE_APP_SPECIFIC_PASSWORD",
  "APPLE_TEAM_ID",
  "APPLE_KEYCHAIN",
  "APPLE_KEYCHAIN_PROFILE",
] as const;

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

function clearSigningAndNotaryEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
}

function loadFreshConfig(configPath: string): Record<string, any> {
  delete req.cache[v2ConfigPath];
  delete req.cache[v3ConfigPath];
  return req(configPath);
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  delete req.cache[v2ConfigPath];
  delete req.cache[v3ConfigPath];
});

describe("parseDeveloperIdIdentity", () => {
  it("returns the valid Developer ID Application identity for default team FR6FXUQLQH", () => {
    const output = [
      '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Apple Development: Sheng-Wei Kuo (FR6FXUQLQH)"',
      '  2) 1111111111111111111111111111111111111111 "Developer ID Installer: Sheng-Wei Kuo (FR6FXUQLQH)"',
      '  3) 2222222222222222222222222222222222222222 "Developer ID Application: Other Org (ZZZZZZZZZZ)"',
      '  4) A1B2C3D4E5F6789012345678901234567890ABCD "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)"',
      "     4 valid identities found",
    ].join("\n");

    expect(pkgMod.DEFAULT_SIGN_TEAM_ID).toBe("FR6FXUQLQH");
    expect(pkgMod.parseDeveloperIdIdentity(output)).toBe(
      "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)",
    );
  });

  it("supports CRLF output, parentheses in org names, and custom teamId override", () => {
    const output = [
      '  1) A1B2C3D4E5F6789012345678901234567890ABCD "Developer ID Application: Acme Corp (Taiwan) (CUSTOM1234)"',
      "     1 valid identities found",
    ].join("\r\n");

    expect(pkgMod.parseDeveloperIdIdentity(output)).toBeNull();
    expect(pkgMod.parseDeveloperIdIdentity(output, " CUSTOM1234 ")).toBe(
      "Developer ID Application: Acme Corp (Taiwan) (CUSTOM1234)",
    );
  });

  it("ignores REVOKED, CSSMERR_TP_CERT_EXPIRED, untrusted, and missing-extension entries", () => {
    const onlyInvalid = [
      '  1) 1111111111111111111111111111111111111111 "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)" (CSSMERR_TP_CERT_EXPIRED)',
      '  2) 2222222222222222222222222222222222222222 "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)" (REVOKED)',
      '  3) 3333333333333333333333333333333333333333 "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)" (CSSMERR_TP_CERT_REVOKED)',
      '  4) 4444444444444444444444444444444444444444 "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)" (CSSMERR_TP_NOT_TRUSTED)',
      '  5) 5555555555555555555555555555555555555555 "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)" (Missing required extension)',
      "     0 valid identities found",
    ].join("\n");

    expect(pkgMod.parseDeveloperIdIdentity(onlyInvalid)).toBeNull();

    const invalidThenValid = [
      onlyInvalid,
      '  6) ABCDEF0123456789ABCDEF0123456789ABCDEF01 "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)"',
    ].join("\n");

    expect(pkgMod.parseDeveloperIdIdentity(invalidThenValid)).toBe(
      "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)",
    );
  });

  it("returns null for 0 valid identities, non-Developer-ID certs, other teams, and malformed inputs", () => {
    expect(pkgMod.parseDeveloperIdIdentity("     0 valid identities found\n")).toBeNull();
    expect(pkgMod.parseDeveloperIdIdentity("")).toBeNull();
    expect(pkgMod.parseDeveloperIdIdentity(null)).toBeNull();
    expect(pkgMod.parseDeveloperIdIdentity(undefined)).toBeNull();

    const nonMatching = [
      '  1) A1B2C3D4E5F6789012345678901234567890ABCD "Apple Development: Sheng-Wei Kuo (FR6FXUQLQH)"',
      '  2) A1B2C3D4E5F6789012345678901234567890ABCD "Mac Developer: Sheng-Wei Kuo (FR6FXUQLQH)"',
      '  3) A1B2C3D4E5F6789012345678901234567890ABCD "3rd Party Mac Developer Application: Sheng-Wei Kuo (FR6FXUQLQH)"',
      '  4) A1B2C3D4E5F6789012345678901234567890ABCD "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH) extra"',
      '  5) A1B2C3D4E5F6789012345678901234567890ABCD "Developer ID Application:  (FR6FXUQLQH)"',
      '  6) A1B2C3D4E5F6789012345678901234567890ABCD "Developer ID Application: Sheng-Wei\x1b[31mKuo (FR6FXUQLQH)"',
      '  7) A1B2C3D4E5F6789012345678901234567890ABCD "Developer ID Application: Developer ID Installer: Foo (FR6FXUQLQH)"',
      '  8) SHORT_HASH "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)"',
    ].join("\n");

    expect(pkgMod.parseDeveloperIdIdentity(nonMatching)).toBeNull();

    const validLine =
      '  1) A1B2C3D4E5F6789012345678901234567890ABCD "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)"';
    expect(pkgMod.parseDeveloperIdIdentity(validLine, "")).toBeNull();
    expect(pkgMod.parseDeveloperIdIdentity(validLine, "FR6.*")).toBeNull();
    expect(pkgMod.parseDeveloperIdIdentity(validLine, "../bad")).toBeNull();
    expect(pkgMod.parseDeveloperIdIdentity(validLine, 12345)).toBeNull();
  });
});

describe("toElectronBuilderCscName", () => {
  it("strips the Developer ID Application prefix so electron-builder accepts CSC_NAME", () => {
    const cscName = pkgMod.toElectronBuilderCscName(
      "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)",
    );
    expect(cscName).toBe("Sheng-Wei Kuo (FR6FXUQLQH)");

    // Verify directly against electron-builder's own prefix list (checkPrefix throws InvalidConfigurationError).
    const { appleCertificatePrefixes } = req("app-builder-lib/out/codeSign/macCodeSign") as {
      appleCertificatePrefixes: string[];
    };
    expect(Array.isArray(appleCertificatePrefixes)).toBe(true);
    expect(appleCertificatePrefixes).toContain("Developer ID Application:");
    for (const prefix of appleCertificatePrefixes) {
      expect(cscName?.startsWith(prefix)).toBe(false);
    }
  });

  it("returns null for non-Developer-ID strings, empty subjects, or nested Apple prefixes", () => {
    expect(pkgMod.toElectronBuilderCscName(null)).toBeNull();
    expect(pkgMod.toElectronBuilderCscName("Sheng-Wei Kuo (FR6FXUQLQH)")).toBeNull();
    expect(pkgMod.toElectronBuilderCscName("Developer ID Application:   ")).toBeNull();
    expect(
      pkgMod.toElectronBuilderCscName("Developer ID Application: Developer ID Installer: Foo (FR6FXUQLQH)"),
    ).toBeNull();
  });
});

describe("findMacCodeSigningIdentities", () => {
  it("invokes /usr/bin/security find-identity -v -p codesigning with a timeout", () => {
    const spawn = vi.fn().mockReturnValue({
      status: 0,
      stdout: '  1) A1B2C3D4E5F6789012345678901234567890ABCD "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)"\n',
    });

    const out = pkgMod.findMacCodeSigningIdentities(3000, spawn);
    expect(out).toContain("Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)");
    expect(spawn).toHaveBeenCalledWith(
      "/usr/bin/security",
      ["find-identity", "-v", "-p", "codesigning"],
      {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
  });

  it("returns null on timeout error, non-zero exit, missing stdout, null result, or throw", () => {
    expect(
      pkgMod.findMacCodeSigningIdentities(1000, () => ({
        status: null,
        stdout: "",
        error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }),
      })),
    ).toBeNull();
    expect(
      pkgMod.findMacCodeSigningIdentities(1000, () => ({ status: 1, stdout: "error" })),
    ).toBeNull();
    expect(
      pkgMod.findMacCodeSigningIdentities(1000, () => ({ status: 0, stdout: null })),
    ).toBeNull();
    expect(pkgMod.findMacCodeSigningIdentities(1000, () => null)).toBeNull();
    expect(
      pkgMod.findMacCodeSigningIdentities(1000, () => {
        throw new Error("spawn failed");
      }),
    ).toBeNull();
  });
});

describe("resolveMacSigningEnv", () => {
  const validSecurityOutput = [
    '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Apple Development: Sheng-Wei Kuo (FR6FXUQLQH)"',
    '  2) A1B2C3D4E5F6789012345678901234567890ABCD "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)"',
    "     2 valid identities found",
  ].join("\n");

  it("respects explicit CSC_LINK or CSC_NAME without probing Keychain", () => {
    const findIdentities = vi.fn(() => validSecurityOutput);

    expect(
      pkgMod.resolveMacSigningEnv({ CSC_LINK: "base64-p12" }, { platform: "darwin", findIdentities }),
    ).toEqual({ mode: "explicit", detectedIdentity: null, envPatch: {} });

    expect(
      pkgMod.resolveMacSigningEnv(
        { CSC_NAME: "Sheng-Wei Kuo (FR6FXUQLQH)" },
        { platform: "darwin", findIdentities },
      ),
    ).toEqual({ mode: "explicit", detectedIdentity: null, envPatch: {} });

    expect(findIdentities).not.toHaveBeenCalled();
  });

  it("does not probe Keychain when CSC_IDENTITY_AUTO_DISCOVERY=false, CI=true/1, or non-darwin", () => {
    const findIdentities = vi.fn(() => validSecurityOutput);

    expect(
      pkgMod.resolveMacSigningEnv(
        { CSC_IDENTITY_AUTO_DISCOVERY: "false" },
        { platform: "darwin", findIdentities },
      ),
    ).toEqual({
      mode: "adhoc",
      detectedIdentity: null,
      envPatch: { CSC_IDENTITY_AUTO_DISCOVERY: "false" },
    });

    for (const ci of ["true", "1"]) {
      expect(
        pkgMod.resolveMacSigningEnv({ CI: ci }, { platform: "darwin", findIdentities }),
      ).toEqual({
        mode: "adhoc",
        detectedIdentity: null,
        envPatch: { CSC_IDENTITY_AUTO_DISCOVERY: "false" },
      });
    }

    for (const platform of ["linux", "win32"] as const) {
      expect(pkgMod.resolveMacSigningEnv({}, { platform, findIdentities })).toEqual({
        mode: "adhoc",
        detectedIdentity: null,
        envPatch: { CSC_IDENTITY_AUTO_DISCOVERY: "false" },
      });
    }

    expect(findIdentities).not.toHaveBeenCalled();
  });

  it("sets CSC_NAME when a valid local Developer ID cert is found on darwin without mutating input env", () => {
    const inputEnv: Record<string, string | undefined> = { CI: "false" };
    const findIdentities = vi.fn(() => validSecurityOutput);

    const decision = pkgMod.resolveMacSigningEnv(inputEnv, {
      platform: "darwin",
      findIdentities,
    });

    expect(findIdentities).toHaveBeenCalledTimes(1);
    expect(decision).toEqual({
      mode: "local-certificate",
      detectedIdentity: "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)",
      envPatch: { CSC_NAME: "Sheng-Wei Kuo (FR6FXUQLQH)" },
    });
    expect(inputEnv.CSC_NAME).toBeUndefined();
    expect(inputEnv.CSC_IDENTITY_AUTO_DISCOVERY).toBeUndefined();
  });

  it("allows overriding the expected team ID via BOTLING_SIGN_TEAM_ID", () => {
    const output =
      '  1) A1B2C3D4E5F6789012345678901234567890ABCD "Developer ID Application: Other Co (TEAM999999)"\n';
    const findIdentities = vi.fn(() => output);

    expect(
      pkgMod.resolveMacSigningEnv(
        { BOTLING_SIGN_TEAM_ID: "TEAM999999" },
        { platform: "darwin", findIdentities },
      ),
    ).toEqual({
      mode: "local-certificate",
      detectedIdentity: "Developer ID Application: Other Co (TEAM999999)",
      envPatch: { CSC_NAME: "Other Co (TEAM999999)" },
    });

    // Blank BOTLING_SIGN_TEAM_ID falls back to FR6FXUQLQH (and does not match TEAM999999).
    expect(
      pkgMod.resolveMacSigningEnv(
        { BOTLING_SIGN_TEAM_ID: "   " },
        { platform: "darwin", findIdentities },
      ),
    ).toEqual({
      mode: "adhoc",
      detectedIdentity: null,
      envPatch: { CSC_IDENTITY_AUTO_DISCOVERY: "false" },
    });
  });

  it("falls back safely to ad-hoc when no cert matches or security command fails/throws", () => {
    expect(
      pkgMod.resolveMacSigningEnv(
        {},
        { platform: "darwin", findIdentities: () => "     0 valid identities found\n" },
      ),
    ).toEqual({
      mode: "adhoc",
      detectedIdentity: null,
      envPatch: { CSC_IDENTITY_AUTO_DISCOVERY: "false" },
    });

    expect(
      pkgMod.resolveMacSigningEnv({}, { platform: "darwin", findIdentities: () => null }),
    ).toEqual({
      mode: "adhoc",
      detectedIdentity: null,
      envPatch: { CSC_IDENTITY_AUTO_DISCOVERY: "false" },
    });

    expect(
      pkgMod.resolveMacSigningEnv(
        {},
        {
          platform: "darwin",
          findIdentities: () => {
            throw new Error("security timed out");
          },
        },
      ),
    ).toEqual({
      mode: "adhoc",
      detectedIdentity: null,
      envPatch: { CSC_IDENTITY_AUTO_DISCOVERY: "false" },
    });
  });
});

describe("electron-builder config with local CSC_NAME (no notary credentials)", () => {
  it("enables Developer ID signing, hardenedRuntime, entitlements, and dmg.sign while keeping notarize false", () => {
    clearSigningAndNotaryEnv();
    const decision = pkgMod.resolveMacSigningEnv(process.env, {
      platform: "darwin",
      findIdentities: () =>
        '  1) A1B2C3D4E5F6789012345678901234567890ABCD "Developer ID Application: Sheng-Wei Kuo (FR6FXUQLQH)"\n',
    });
    expect(decision.mode).toBe("local-certificate");
    Object.assign(process.env, decision.envPatch);
    expect(process.env.CSC_NAME).toBe("Sheng-Wei Kuo (FR6FXUQLQH)");

    const expectedEntitlements = join(desktopRoot, "build", "entitlements.mac.plist");
    for (const configPath of [v2ConfigPath, v3ConfigPath]) {
      const cfg = loadFreshConfig(configPath);
      expect(cfg.mac.identity).toBeUndefined();
      expect(cfg.mac.signIgnore).toBeUndefined();
      expect(cfg.mac.hardenedRuntime).toBe(true);
      expect(cfg.mac.entitlements).toBe(expectedEntitlements);
      expect(cfg.mac.entitlementsInherit).toBe(expectedEntitlements);
      expect(cfg.mac.notarize).toBe(false);
      expect(cfg.dmg.sign).toBe(true);
    }
  });

  it("keeps ad-hoc signing when no certificate is present", () => {
    clearSigningAndNotaryEnv();
    const decision = pkgMod.resolveMacSigningEnv(process.env, {
      platform: "darwin",
      findIdentities: () => "     0 valid identities found\n",
    });
    expect(decision.mode).toBe("adhoc");
    Object.assign(process.env, decision.envPatch);
    expect(process.env.CSC_NAME).toBeUndefined();
    expect(process.env.CSC_IDENTITY_AUTO_DISCOVERY).toBe("false");

    for (const configPath of [v2ConfigPath, v3ConfigPath]) {
      const cfg = loadFreshConfig(configPath);
      expect(cfg.mac.identity).toBe("-");
      expect(cfg.mac.hardenedRuntime).toBe(false);
      expect(cfg.mac.entitlements).toBeUndefined();
      expect(cfg.mac.entitlementsInherit).toBeUndefined();
      expect(cfg.mac.notarize).toBe(false);
      expect(cfg.dmg.sign).toBe(false);
    }
  });
});
