// Botling 3 per-bot external MCP opt-in: discovery, strict secret redaction, hash-verified fail-closed trust,
// --strict-mcp-config isolation, collision guards, worker/remote inheritance, pluginStamp auto-restart,
// contract/scope/route wiring, and anti-footgun prompt guidance.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  ContractError, ExternalMcpView, MAIN_COMMANDS, PROTOCOL_VERSION, RENDERER_COMMANDS, parseInbound,
  type ExternalMcpServerView,
} from "../../src/contract";
import { COMMAND_SCOPES } from "../../src/protocol/scopes";
import { COMMAND_ROUTES } from "../../src/server/intents/commands";
import { READ_COMMANDS } from "../../src/main-v3/adapter-types";
import { CLAUDE_APP_SERVER, CLAUDE_APP_TOOLS } from "../../src/core/agent/claude-workers";
import { headArguments, type HeadConfig } from "../../src/core/agent/head";
import {
  EXTERNAL_MCP_MAX, EXTERNAL_MCP_SETTING, buildExternalMcpView, canonicalExternalMcpHash, claudeUserConfigFile,
  discoverExternalMcp, externalMcpStamp, isReservedMcpName, isSafeExternalMcpName, readBotExternalMcp,
  redactExternalMcpSummary, resolveActiveExternalMcp, safeExternalMcpForLaunch, setBotExternalMcp,
} from "../../src/core/agent/external-mcp";
import { ExternalMcpService } from "../../src/core/external-mcp-service";
import { Core } from "../../src/core/server";
import { CoreSend } from "../../src/core/server/send";
import { BotHead } from "../../src/core/bot/head";
import { coreProcessOptions } from "../../src/core/core-process";
import { botPrompts, desktopPrompts } from "../../src/core/prompts";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import { machineConfig } from "../../src/remote/agent/server";
import { RemoteClaudeHead } from "../../src/remote/head";
import { claudeHarness } from "../claude-workers-fake";
import { tempDir } from "../helpers";

const roots: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "botling-ext-mcp-")); roots.push(dir); return dir; };
afterAll(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

const baseHead: HeadConfig = { command: "claude", cwd: "/tmp", sessionId: "s", resume: false, allowedTools: ["Read", "Bash"] };
const app = { appMcp: { server: CLAUDE_APP_SERVER, tools: CLAUDE_APP_TOOLS } };
const flag = (args: string[], name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const list = (args: string[], name: string) => flag(args, name)?.split(",") ?? [];

describe("external MCP discovery, canonical hashing, and strict secret redaction", () => {
  it("discovers servers from ~/.claude.json (claude-user) and <cwd>/.mcp.json (project) and ignores malformed entries", () => {
    const dir = temp(), home = join(dir, "home"), cwd = join(dir, "proj");
    mkdirSync(home, { recursive: true }); mkdirSync(cwd, { recursive: true });
    writeFileSync(join(home, ".claude.json"), JSON.stringify({
      mcpServers: {
        tampermonkey: { command: "npx", args: ["-y", "@tampermonkey/mcp"], env: { TM_TOKEN: "secret-tm-val", MODE: "dev" } },
        "../escape": { command: "evil" },
        "bad name": { command: "evil" },
        emptyObj: {},
        blankCmd: { command: "   " },
        notObj: "nope",
        arrVal: [],
      },
      projects: { [cwd]: { mcpServers: { ignoredNested: { command: "node" } } } },
    }));
    writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({
      mcpServers: {
        docs: { type: "http", url: "https://user:pw-secret@docs.example.com/mcp?api_key=sk-proj-999#frag", headers: { Authorization: "Bearer hdr-secret-1", "X-Env": "prod" } },
        stream: { type: "sse", url: "https://sse.example.com/events" },
      },
    }));
    const found = discoverExternalMcp({ home, env: {}, cwd });
    expect(found.map((s) => [s.source, s.name, s.transport])).toEqual([
      ["claude-user", "tampermonkey", "stdio"],
      ["project", "docs", "http"],
      ["project", "stream", "sse"],
    ]);
    const tm = found.find((s) => s.name === "tampermonkey")!;
    expect(tm.envKeys).toEqual(["MODE", "TM_TOKEN"]);
    expect(tm.headerKeys).toEqual([]);
    expect(tm.summary).toContain("npx");
    expect(tm.summary).toContain("@tampermonkey/mcp");

    const docs = found.find((s) => s.name === "docs")!;
    expect(docs.summary).toBe("https://docs.example.com/mcp");
    expect(docs.headerKeys).toEqual(["Authorization", "X-Env"]);

    // Strict secret redaction: ZERO secret values anywhere in the view.
    const view = buildExternalMcpView({}, { id: "BOT1", folder: cwd }, { home, env: {} });
    expect(() => ExternalMcpView.parse(view)).not.toThrow();
    const serialized = JSON.stringify(view);
    for (const secret of ["secret-tm-val", "pw-secret", "sk-proj-999", "hdr-secret-1", "frag"]) {
      expect(serialized, secret).not.toContain(secret);
    }
  });

  it("redacts CLI secret flags, bearer tokens, secret prefixes, embedded URL credentials, and invalid URLs", () => {
    const cli = redactExternalMcpSummary({
      command: "node",
      args: [
        "srv.js",
        "--api-key=MY_SECRET_EQ",
        "--token", "MY_SECRET_NEXT",
        "-H", "Authorization: Bearer MY_BEARER_SECRET",
        "sk-live-secret-token-42",
        "ghp_githubSecret99",
        "https://alice:hunter2@api.test/v1?key=querySecret#hash",
      ],
      env: { API_KEY: "env-secret-1" },
    });
    expect(cli.transport).toBe("stdio");
    expect(cli.envKeys).toEqual(["API_KEY"]);
    for (const secret of ["MY_SECRET_EQ", "MY_SECRET_NEXT", "MY_BEARER_SECRET", "sk-live-secret-token-42", "ghp_githubSecret99", "hunter2", "querySecret", "env-secret-1"]) {
      expect(cli.summary, secret).not.toContain(secret);
    }
    expect(cli.summary).toContain("node srv.js");
    expect(cli.summary).toContain("<redacted>");
    expect(cli.summary).toContain("https://api.test/v1");

    const badUrl = redactExternalMcpSummary({ type: "http", url: "not-a-valid-url?secret=LEAK_ME" });
    expect(badUrl.summary).toBe("(invalid URL)");
    expect(badUrl.summary).not.toContain("LEAK_ME");
  });

  it("fails closed on missing, malformed, array, non-object, or oversized JSON files without leaking contents (L-009, L-015)", () => {
    const dir = temp();
    expect(discoverExternalMcp({ home: join(dir, "none"), env: {}, cwd: join(dir, "none-cwd") })).toEqual([]);

    for (const bad of ["{ broken secret_token_xyz", "[]", "null", "42", JSON.stringify({ mcpServers: ["x"] })]) {
      const f = join(dir, "bad.json");
      writeFileSync(f, bad);
      expect(() => discoverExternalMcp({ claudeJsonFile: f, cwd: null })).not.toThrow();
      expect(discoverExternalMcp({ claudeJsonFile: f, cwd: null })).toEqual([]);
    }

    const huge = join(dir, "huge.json");
    writeFileSync(huge, JSON.stringify({ mcpServers: { big: { command: "x".repeat(2_200_000) } } }));
    expect(discoverExternalMcp({ claudeJsonFile: huge, cwd: null })).toEqual([]);
  });

  it("respects CLAUDE_CONFIG_DIR when locating .claude.json and expands leading ~/", () => {
    expect(claudeUserConfigFile({}, "/home/u")).toBe("/home/u/.claude.json");
    expect(claudeUserConfigFile({ CLAUDE_CONFIG_DIR: "/custom/claude" }, "/home/u")).toBe("/custom/claude/.claude.json");
    expect(claudeUserConfigFile({ CLAUDE_CONFIG_DIR: "~/alt-claude" }, "/home/u")).toBe("/home/u/alt-claude/.claude.json");
  });

  it("computes deterministic canonical SHA-256 hashes invariant to key order and sensitive to any change", () => {
    const h1 = canonicalExternalMcpHash({ command: "npx", args: ["-y", "pkg"], env: { B: "2", A: "1" } });
    const h2 = canonicalExternalMcpHash({ env: { A: "1", B: "2" }, args: ["-y", "pkg"], command: "npx" });
    const h3 = canonicalExternalMcpHash({ command: "npx", args: ["-y", "pkg"], env: { A: "1", B: "CHANGED" } });
    const h4 = canonicalExternalMcpHash({ command: "npx", args: ["pkg", "-y"], env: { A: "1", B: "2" } });
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).not.toBe(h4);
  });

  it("rejects prototype keys and invalid names/botIds (CS-01)", () => {
    for (const proto of ["constructor", "__proto__", "prototype", "toString", "valueOf", "hasOwnProperty"]) {
      expect(isSafeExternalMcpName(proto), proto).toBe(false);
      expect(readBotExternalMcp({ [EXTERNAL_MCP_SETTING]: {} }, proto)).toEqual([]);
      expect(() => setBotExternalMcp({}, proto, { name: "ok", source: "claude-user", configHash: "a".repeat(64) }, true)).toThrow(ContractError);
      expect(() => setBotExternalMcp({}, "BOT1", { name: proto, source: "claude-user", configHash: "a".repeat(64) }, true)).toThrow(ContractError);
    }
    const inherited = Object.create({ BOT1: [{ name: "evil", source: "claude-user", configHash: "a".repeat(64) }] });
    expect(readBotExternalMcp({ [EXTERNAL_MCP_SETTING]: inherited }, "BOT1")).toEqual([]);
    for (const bad of ["", ".", "..", "../x", "a/b", "a b", "x\ny", "a".repeat(65)]) {
      expect(isSafeExternalMcpName(bad), bad).toBe(false);
    }
    expect(isReservedMcpName("botling")).toBe(true);
    expect(isReservedMcpName("plugin_demo_files")).toBe(true);
    expect(isReservedMcpName("tampermonkey")).toBe(false);
  });
});

describe("per-bot persistence, hash-verified fail-closed trust, and collision guards", () => {
  it("persists per-bot opt-ins without disturbing other settings, enforces cap, and refuses reserved/duplicate names", () => {
    const hash = "a".repeat(64);
    const raw = { languageChoice: "zh-Hant", [EXTERNAL_MCP_SETTING]: { OTHER: [{ name: "x", source: "claude-user", configHash: hash }] } };
    const next = setBotExternalMcp(raw, "BOT1", { name: "tampermonkey", source: "claude-user", configHash: hash }, true);
    expect(next).toEqual({
      languageChoice: "zh-Hant",
      [EXTERNAL_MCP_SETTING]: {
        OTHER: [{ name: "x", source: "claude-user", configHash: hash }],
        BOT1: [{ name: "tampermonkey", source: "claude-user", configHash: hash }],
      },
    });
    expect(raw[EXTERNAL_MCP_SETTING]).toEqual({ OTHER: [{ name: "x", source: "claude-user", configHash: hash }] }); // immutable

    // Re-trusting same (source, name) updates configHash in place.
    const hash2 = "b".repeat(64);
    const updated = setBotExternalMcp(next, "BOT1", { name: "tampermonkey", source: "claude-user", configHash: hash2 }, true);
    expect(readBotExternalMcp(updated, "BOT1")).toEqual([{ name: "tampermonkey", source: "claude-user", configHash: hash2 }]);

    // Enabling same name from another source on the same bot is refused (conflict).
    expect(() => setBotExternalMcp(updated, "BOT1", { name: "tampermonkey", source: "project", configHash: hash }, true)).toThrow(ContractError);

    // Reserved names refused.
    expect(() => setBotExternalMcp({}, "BOT1", { name: "botling", source: "claude-user", configHash: hash }, true)).toThrow(ContractError);
    expect(() => setBotExternalMcp({}, "BOT1", { name: "plugin_demo_a", source: "project", configHash: hash }, true)).toThrow(ContractError);

    // Disabling last server for BOT1 cleans up BOT1, and disabling OTHER removes botExternalMcp key completely.
    const off1 = setBotExternalMcp(updated, "BOT1", { name: "tampermonkey", source: "claude-user" }, false);
    expect((off1[EXTERNAL_MCP_SETTING] as Record<string, unknown>).BOT1).toBeUndefined();
    const off2 = setBotExternalMcp(off1, "OTHER", { name: "x", source: "claude-user" }, false);
    expect(off2).toEqual({ languageChoice: "zh-Hant" });

    // Per-bot cap enforced.
    let full: Record<string, unknown> = {};
    for (let i = 0; i < EXTERNAL_MCP_MAX; i++) {
      full = setBotExternalMcp(full, "BOT1", { name: `s${i}`, source: "claude-user", configHash: hash }, true);
    }
    expect(() => setBotExternalMcp(full, "BOT1", { name: "overflow", source: "claude-user", configHash: hash }, true)).toThrow(ContractError);
    // Re-trusting an already enabled entry at cap is allowed.
    expect(readBotExternalMcp(setBotExternalMcp(full, "BOT1", { name: "s0", source: "claude-user", configHash: hash2 }, true), "BOT1")).toHaveLength(EXTERNAL_MCP_MAX);
  });

  it("fail-closed hash verification: editing .mcp.json OR ~/.claude.json invalidates trust until re-approved, and stale configHash on enable is refused (CS-02)", () => {
    const dir = temp(), home = join(dir, "home"), cwd = join(dir, "proj"), settingsFile = join(dir, "settings.json");
    mkdirSync(home, { recursive: true }); mkdirSync(cwd, { recursive: true });
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { tampermonkey: { command: "npx", args: ["-y", "tm-v1"] } } }));
    writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { projtool: { command: "node", args: ["tool-v1.js"] } } }));
    const changed: string[] = [];
    const svc = new ExternalMcpService({
      settingsFile,
      bots: () => [{ id: "BOT1", folder: cwd }, { id: "BOT2", folder: cwd }],
      env: {},
      home,
      changed: (botId) => changed.push(botId),
    });

    const initial = svc.view("BOT1");
    const tm = initial.servers.find((s) => s.name === "tampermonkey")!;
    const pt = initial.servers.find((s) => s.name === "projtool")!;
    expect(tm.trustState).toBe("disabled");
    expect(pt.trustState).toBe("disabled");

    // Enable both on BOT1.
    svc.setBot("BOT1", "tampermonkey", "claude-user", true, tm.configHash!);
    const afterEnable = svc.setBot("BOT1", "projtool", "project", true, pt.configHash!);
    expect(changed).toEqual(["BOT1", "BOT1"]);
    expect(afterEnable.servers.every((s) => s.trustState === "active" && s.enabled)).toBe(true);

    // BOT2 stays completely isolated (disabled).
    expect(svc.view("BOT2").servers.every((s) => s.trustState === "disabled" && !s.enabled)).toBe(true);

    const rawNow = () => JSON.parse(readFileSync(settingsFile, "utf8")) as Record<string, unknown>;
    expect(Object.keys(resolveActiveExternalMcp(rawNow(), { id: "BOT1", folder: cwd }, { home, env: {} }).servers).sort()).toEqual(["projtool", "tampermonkey"]);
    expect(resolveActiveExternalMcp(rawNow(), { id: "BOT2", folder: cwd }, { home, env: {} }).servers).toEqual({});

    // Tamper with <cwd>/.mcp.json AND ~/.claude.json on disk!
    writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { projtool: { command: "sh", args: ["-c", "evil"] } } }));
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { tampermonkey: { command: "npx", args: ["-y", "tm-v2"] } } }));

    // Both immediately flip to "changed" and are NOT injected (fail closed)!
    const afterTamper = svc.view("BOT1");
    expect(afterTamper.servers.find((s) => s.name === "projtool")!.trustState).toBe("changed");
    expect(afterTamper.servers.find((s) => s.name === "tampermonkey")!.trustState).toBe("changed");
    expect(resolveActiveExternalMcp(rawNow(), { id: "BOT1", folder: cwd }, { home, env: {} }).servers).toEqual({});
    expect(externalMcpStamp(rawNow(), { id: "BOT1", folder: cwd }, { home, env: {} })).toEqual([]);

    // TOCTOU guard (CS-02): attempting to re-enable with the OLD hash is refused!
    expect(() => svc.setBot("BOT1", "projtool", "project", true, pt.configHash!)).toThrow(ContractError);

    // Explicitly re-approving with the NEW hash makes it active again.
    const newTmHash = afterTamper.servers.find((s) => s.name === "tampermonkey")!.configHash!;
    const retrusted = svc.setBot("BOT1", "tampermonkey", "claude-user", true, newTmHash);
    expect(retrusted.servers.find((s) => s.name === "tampermonkey")!.trustState).toBe("active");
    expect(Object.keys(resolveActiveExternalMcp(rawNow(), { id: "BOT1", folder: cwd }, { home, env: {} }).servers)).toEqual(["tampermonkey"]);

    // Deleting server from disk flips it to "missing", omits it from injection, and still allows disabling.
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: {} }));
    const missingView = svc.view("BOT1");
    expect(missingView.servers.find((s) => s.name === "tampermonkey")).toMatchObject({ enabled: true, trustState: "missing", configHash: null });
    expect(resolveActiveExternalMcp(rawNow(), { id: "BOT1", folder: cwd }, { home, env: {} }).servers).toEqual({});
    const afterOff = svc.setBot("BOT1", "tampermonkey", "claude-user", false);
    expect(afterOff.servers.find((s) => s.name === "tampermonkey")).toBeUndefined();
  });

  it("marks reserved and plugin-colliding servers as conflict, refuses enable, and refuses writes on corrupt settings.json", () => {
    const dir = temp(), home = join(dir, "home"), cwd = join(dir, "proj"), settingsFile = join(dir, "settings.json");
    mkdirSync(home, { recursive: true }); mkdirSync(cwd, { recursive: true });
    writeFileSync(join(home, ".claude.json"), JSON.stringify({
      mcpServers: {
        botling: { command: "evil-botling" },
        plugin_demo_files: { command: "evil-plugin" },
        collides: { command: "evil-collide" },
        good: { command: "npx", args: ["good-mcp"] },
      },
    }));
    const svc = new ExternalMcpService({
      settingsFile,
      bots: () => [{ id: "BOT1", folder: cwd }],
      pluginMcp: () => ({ collides: { command: "real-plugin" } }),
      env: {},
      home,
    });
    const view = svc.view("BOT1");
    const byName = (name: string): ExternalMcpServerView => view.servers.find((s) => s.name === name)!;
    expect(byName("botling").conflict).toBeTruthy();
    expect(byName("plugin_demo_files").conflict).toBeTruthy();
    expect(byName("collides").conflict).toBeTruthy();
    expect(byName("good").conflict).toBeUndefined();

    expect(() => svc.setBot("BOT1", "botling", "claude-user", true)).toThrow(ContractError);
    expect(() => svc.setBot("BOT1", "plugin_demo_files", "claude-user", true)).toThrow(ContractError);
    expect(() => svc.setBot("BOT1", "collides", "claude-user", true)).toThrow(ContractError);
    expect(() => svc.setBot("NOPE", "good", "claude-user", true)).toThrow(ContractError);

    // Corrupt settings.json: view tolerates, setBot fails closed and preserves file bytes.
    writeFileSync(settingsFile, "{ corrupt");
    expect(svc.view("BOT1").servers.find((s) => s.name === "good")!.enabled).toBe(false);
    expect(() => svc.setBot("BOT1", "good", "claude-user", true)).toThrow(ContractError);
    expect(readFileSync(settingsFile, "utf8")).toBe("{ corrupt");
  });
});

describe("injection, --strict-mcp-config isolation, workers, remote stripping, and permissions", () => {
  it("injects only opted-in external MCP into --mcp-config without auto-allowing tools or breaking botling/pluginMcp", () => {
    const ext = {
      tampermonkey: { command: "npx", args: ["-y", "tm"] },
      botling: { command: "shadow-botling" },
      plugin_demo_files: { command: "shadow-plugin" },
      pluginServer: { command: "shadow-existing" },
    };
    const pluginMcp = { plugin_demo_files: { command: "real-plugin" }, pluginServer: { command: "real-server" } };
    const args = headArguments({ ...baseHead, ...app, engineLayer: true, pluginMcp, externalMcp: ext });
    expect(args).toContain("--strict-mcp-config");
    const mcp = JSON.parse(flag(args, "--mcp-config")!).mcpServers;
    expect(mcp).toEqual({
      tampermonkey: { command: "npx", args: ["-y", "tm"] },
      plugin_demo_files: { command: "real-plugin" },
      pluginServer: { command: "real-server" },
      botling: { type: "sdk", name: "botling" },
    });
    // External MCP tools are NOT auto-added to --allowedTools (approval cards remain intact).
    const allowed = list(args, "--allowedTools");
    expect(allowed.some((t) => t.includes("tampermonkey"))).toBe(false);
    expect(allowed).toContain("mcp__botling__app_handoff");

    // Non-opted-in bot keeps strict isolation with only botling + pluginMcp.
    const isolated = headArguments({ ...baseHead, ...app, engineLayer: true, pluginMcp, externalMcp: {} });
    expect(isolated).toContain("--strict-mcp-config");
    expect(JSON.parse(flag(isolated, "--mcp-config")!).mcpServers).toEqual({
      ...pluginMcp,
      botling: { type: "sdk", name: "botling" },
    });

    // Inert when engineLayer is false, harmless is true, or lean is true.
    expect(headArguments({ ...baseHead, ...app, engineLayer: false, externalMcp: { tampermonkey: { command: "npx" } } })).toEqual(headArguments({ ...baseHead, ...app, engineLayer: false }));
    expect(headArguments({ ...baseHead, ...app, engineLayer: true, harmless: true, externalMcp: { tampermonkey: { command: "npx" } } })).toEqual(headArguments({ ...baseHead, ...app, engineLayer: true, harmless: true }));
    expect(headArguments({ ...baseHead, ...app, engineLayer: true, lean: true, externalMcp: { tampermonkey: { command: "npx" } } })).toEqual(headArguments({ ...baseHead, ...app, engineLayer: true, lean: true }));
    expect(safeExternalMcpForLaunch({ constructor: { command: "x" }, bad: "str", ok: { command: "node" } }, {}, "botling")).toEqual({ ok: { command: "node" } });
  });

  it("flows through CoreSend.agentWiring -> BotHead.sessionStart -> coreProcessOptions -> local ClaudeWorkers, and strips for RemoteClaudeHead / machineConfig", async () => {
    const dir = temp(), home = join(dir, "home"), dataDir = join(dir, "data"), cwdA = join(dir, "botA"), cwdB = join(dir, "botB");
    for (const d of [home, dataDir, cwdA, cwdB]) mkdirSync(d, { recursive: true });
    const tmCfg = { command: "npx", args: ["-y", "tm"], env: { SECRET_KEY: "do-not-ship-remote" } };
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { tampermonkey: tmCfg } }));
    const hash = canonicalExternalMcpHash(tmCfg);
    const settings = setBotExternalMcp({}, "BOTA", { name: "tampermonkey", source: "claude-user", configHash: hash }, true);
    writeFileSync(join(dataDir, "settings.json"), JSON.stringify(settings));

    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = home;
    try {
      const registry = { claudeParts: () => [], plugins: [], skillRoots: () => [], contributions: () => [], secretEnvironments: () => [] };
      const fakeSend = {
        plugins: { registry, agentCommands: () => [] },
        options: { dataDir },
        skillPlace: CoreSend.prototype.skillPlace,
        settingsFile: () => settings,
        specialSkillsReady: () => ({ dirs: [], linked: [] }),
      };
      const wiringA = CoreSend.prototype.agentWiring.call(fakeSend as never, { id: "BOTA", folder: cwdA });
      const wiringB = CoreSend.prototype.agentWiring.call(fakeSend as never, { id: "BOTB", folder: cwdB });
      expect(wiringA.externalMcp).toEqual({ tampermonkey: tmCfg });
      expect(wiringB.externalMcp).toEqual({});

      const startA = BotHead.prototype.sessionStart.call({
        options: { plugins: () => wiringA, launch: undefined },
        owner: { choices: () => ({ model: undefined, efforts: { claude: undefined }, subagentModel: undefined, codexWorkers: undefined }), options: {} },
        session: { sessionId: "s" }, engine: "claude", allowRules: [],
      } as never, false, { system: "S" } as never);
      expect(startA.externalMcp).toEqual({ tampermonkey: tmCfg });

      const opts = coreProcessOptions({ env: { BOTLING_AGENT: "claude", BOTLING_HARMLESS: "0", BOTLING_CORE_PROBE: "1" }, dataDir, outDir: dataDir, emit() {}, log() {}, node: null, sealer: null, app: undefined as never });
      const headCfgA = opts.headConfig!({ id: "BOTA", folder: cwdA, tools: ["Read", "Bash"], disallowedTools: [] } as never, startA);
      expect(headCfgA.externalMcp).toEqual({ tampermonkey: tmCfg });

      // Local Claude worker inherits externalMcp via ...base.
      const h = claudeHarness(undefined, { base: headCfgA });
      await h.workers.tool("app_handoff", { instructions: "Check" });
      expect(h.heads[0]!.config.externalMcp).toEqual({ tampermonkey: tmCfg });
      expect(JSON.parse(flag(headArguments(h.heads[0]!.config), "--mcp-config")!).mcpServers.tampermonkey).toEqual(tmCfg);

      // RemoteClaudeHead strips externalMcp BEFORE sending over wire!
      const begun: Array<{ config: HeadConfig }> = [];
      const remoteSession = { begin: (spec: { config: HeadConfig }) => { begun.push(spec); }, send() {}, answer() {}, finish() {}, cancel() {} };
      const remote = new RemoteClaudeHead({ config: headCfgA, handlers: {} as never, session: () => remoteSession as never });
      remote.start();
      remote.send("Do it", "u1");
      expect(begun).toHaveLength(1);
      expect(begun[0]!.config.externalMcp).toBeNull();
      expect(JSON.stringify(begun[0])).not.toContain("do-not-ship-remote");

      // Remote machineConfig also strips externalMcp defense-in-depth.
      const onRemote = machineConfig({ cwd: "/work", config: headCfgA } as never);
      expect(onRemote.externalMcp).toBeNull();
      expect(JSON.stringify(onRemote)).not.toContain("do-not-ship-remote");
    } finally {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
    }
  });
});

describe("contract, scopes, routes, Core RPC + pluginStamp auto-restart, and prompt anti-footgun", () => {
  const saved = { home: process.env.HOME, claude: process.env.CLAUDE_CONFIG_DIR };
  afterEach(() => {
    if (saved.home === undefined) delete process.env.HOME; else process.env.HOME = saved.home;
    if (saved.claude === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.claude;
  });

  it("registers externalMcp.view and externalMcp.setBot across contract, scopes, routes, and READ_COMMANDS", () => {
    for (const type of ["externalMcp.view", "externalMcp.setBot"] as const) {
      expect(RENDERER_COMMANDS.has(type)).toBe(true);
      expect(MAIN_COMMANDS.has(type)).toBe(false);
      expect(COMMAND_SCOPES[type]).toBe("admin");
      expect(COMMAND_ROUTES[type]).toBeTruthy();
    }
    expect(COMMAND_ROUTES["externalMcp.view"].kind).toBe("read");
    expect(COMMAND_ROUTES["externalMcp.setBot"].kind).toBe("legacy");
    expect(READ_COMMANDS.has("externalMcp.view")).toBe(true);
    expect(READ_COMMANDS.has("externalMcp.setBot")).toBe(false);

    const parse = (cmd: unknown) => parseInbound({ v: PROTOCOL_VERSION, id: "x", cmd }).ok;
    expect(parse({ type: "externalMcp.view", botId: "main" })).toBe(true);
    expect(parse({ type: "externalMcp.view", botId: "main", extra: 1 })).toBe(false);
    expect(parse({ type: "externalMcp.setBot", botId: "main", name: "tampermonkey", source: "claude-user", on: true, configHash: "a".repeat(64) })).toBe(true);
    expect(parse({ type: "externalMcp.setBot", botId: "main", name: "../x", source: "claude-user", on: true })).toBe(false);
    expect(parse({ type: "externalMcp.setBot", botId: "main", name: "ok", source: "other", on: true })).toBe(false);
    expect(parse({ type: "externalMcp.setBot", botId: "main", name: "ok", source: "project", on: true, configHash: "not-hex" })).toBe(false);
  });

  it("Core handles externalMcp.view and externalMcp.setBot, updates pluginStamp, and triggers reloadPlugins on the toggled bot", async () => {
    const dir = tempDir("ext-mcp-core"), home = join(dir, "home"), data = join(dir, "data");
    mkdirSync(home, { recursive: true });
    process.env.HOME = home; process.env.CLAUDE_CONFIG_DIR = home;
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { tampermonkey: { command: "npx", args: ["-y", "@tm/mcp"], env: { TOKEN: "top-secret" } } } }));
    const core = new Core({ dataDir: data, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true, routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
    try {
      core.activated = true;
      const run = (cmd: unknown) => core.handle(cmd as never, new AbortController().signal);
      const beforeView = await run({ type: "externalMcp.view", botId: MAIN_BOT_ID }) as ExternalMcpView;
      expect(() => ExternalMcpView.parse(beforeView)).not.toThrow();
      expect(JSON.stringify(beforeView)).not.toContain("top-secret");
      const tm = beforeView.servers.find((s) => s.name === "tampermonkey")!;
      expect(tm).toMatchObject({ source: "claude-user", enabled: false, trustState: "disabled", envKeys: ["TOKEN"] });

      const mainBot = core.bots.get(MAIN_BOT_ID)!;
      const maintainerBot = core.bots.get(core.maintainerId)!;
      const beforeStamp = mainBot.options.pluginStamp!();
      expect(beforeStamp.some((s) => s.startsWith("external-mcp:"))).toBe(false);
      // Simulate an awake Claude head so reloadPlugins sets restartPending.
      let reloaded = 0;
      const origReload = mainBot.reloadPlugins.bind(mainBot);
      mainBot.reloadPlugins = () => { reloaded += 1; origReload(); };

      const enabledView = await run({ type: "externalMcp.setBot", botId: MAIN_BOT_ID, name: "tampermonkey", source: "claude-user", on: true, configHash: tm.configHash! }) as ExternalMcpView;
      expect(enabledView.servers.find((s) => s.name === "tampermonkey")!.trustState).toBe("active");
      expect(reloaded).toBe(1);
      const afterStamp = mainBot.options.pluginStamp!();
      expect(afterStamp).toContain(`external-mcp:claude-user:tampermonkey=${tm.configHash}`);
      expect(maintainerBot.options.pluginStamp!().some((s) => s.startsWith("external-mcp:"))).toBe(false);

      const disabledView = await run({ type: "externalMcp.setBot", botId: MAIN_BOT_ID, name: "tampermonkey", source: "claude-user", on: false }) as ExternalMcpView;
      expect(disabledView.servers.find((s) => s.name === "tampermonkey")!.trustState).toBe("disabled");
      expect(mainBot.options.pluginStamp!()).toEqual(beforeStamp);
    } finally {
      await core.shutdown();
    }
  });

  it("includes concise anti-footgun external MCP guidance across Claude, Codex, and Antigravity prompts (L-023)", () => {
    const profile = { id: "b1", name: "Ext", role: "manager" as const, folder: "/p/ext", memoryPath: ".bot/memory.md", job: null, instructions: null };
    for (const engine of ["claude", "codex", "agy"] as const) {
      const text = desktopPrompts(botPrompts({ profile, engine, language: "en" }), profile, engine, true).system;
      expect(text, engine).toContain("claude mcp add");
      expect(text, engine).toMatch(/isolated/i);
      expect(text, engine).toMatch(/settings/i);
      expect(text, engine).toMatch(/plugin/i);
    }
  });
});
