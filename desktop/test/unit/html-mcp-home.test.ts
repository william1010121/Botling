// The Gemini app connection (core/outside-mcp) writes `~/.local/bin/botling-html-mcp` and `~/.local/share/botling/html-mcp.json`
// and removes the json when Botling quits. Only the real app may do that in the real home: a test that starts a Core or a
// botlingd must never write or remove those files there (it would break the running app's connection). `HOME` is pointed at
// a temp "real home" here (os.homedir() reads it), so a write that went to the real home shows up in that folder.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { coreProcessOptions } from "../../src/core/core-process";
import { htmlMcpPaths } from "../../src/core/outside-mcp/install";
import { OutsideMcpService } from "../../src/core/outside-mcp/service";
import { Core } from "../../src/core/server";
import { Botlingd } from "../../src/server/botlingd";
import { botlingdEnv, htmlMcpHomeFor, testRoot } from "../botlingd-harness";
import { desktop, fakeCli, tempDir, until } from "../helpers";

const parts = (env: Record<string, string>, dataDir: string) =>
  ({ env, dataDir, outDir: join(dataDir, "unused-out"), emit() {}, log() {}, node: null, sealer: null, app: null });
const FAKE = { BOTLING_AGENT: "fake", BOTLING_FAKE_CLI: fakeCli };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** A temp folder standing in for the real home (HOME), with nothing under it yet. */
function fakeRealHome(): string {
  const home = tempDir("html-mcp-real-home");
  vi.stubEnv("HOME", home);
  return home;
}

describe("the Gemini app connection's home", () => {
  it("coreProcessOptions names the real home only for the real app; BOTLING_HTML_MCP_HOME wins; a fake agent or a swap's self-check gets none", () => {
    const home = fakeRealHome();
    const dataDir = tempDir("html-mcp-options");
    expect(coreProcessOptions(parts({ BOTLING_AGENT: "claude" }, dataDir)).htmlMcpHome).toBe(home);
    expect(coreProcessOptions(parts({ BOTLING_AGENT: "claude", BOTLING_CORE_PROBE: "1" }, dataDir)).htmlMcpHome).toBeUndefined();
    expect(coreProcessOptions(parts(FAKE, dataDir)).htmlMcpHome).toBeUndefined();
    expect(coreProcessOptions(parts({ ...FAKE, BOTLING_HTML_MCP_HOME: "/tmp/elsewhere" }, dataDir)).htmlMcpHome).toBe("/tmp/elsewhere");
    expect(coreProcessOptions(parts({ BOTLING_AGENT: "claude", BOTLING_HTML_MCP_HOME: "/tmp/elsewhere" }, dataDir)).htmlMcpHome).toBe("/tmp/elsewhere");
  });

  it("a Core a test builds (no htmlMcpHome) starts no connection, and its quit removes nothing from the real home", async () => {
    const home = fakeRealHome();
    // A json the running app wrote: a test's Core must leave it alone.
    const real = htmlMcpPaths(home);
    mkdirSync(real.shareDir, { recursive: true });
    writeFileSync(real.config, "{\"port\":1}\n");
    const sync = vi.spyOn(OutsideMcpService.prototype, "sync");
    const dataDir = tempDir("html-mcp-core");
    const core = new Core({ ...coreProcessOptions(parts({ ...FAKE, BOTLING_QUIT_TIDY_MS: "0" }, dataDir)), plugins: null });
    cleanups.push(() => core.shutdown().catch(() => {}));
    expect(core.activated).toBe(true);
    expect(sync).not.toHaveBeenCalled();
    await core.shutdown();
    expect(existsSync(real.config)).toBe(true);
    expect(existsSync(real.shim)).toBe(false);
  });

  it("a harness-started botlingd writes the connection under its temp home and removes it at stop; the real home stays untouched", async () => {
    const home = fakeRealHome();
    const root = testRoot("html-mcp-home");
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    const temp = htmlMcpPaths(htmlMcpHomeFor(dataDir));
    const real = htmlMcpPaths(home);
    const untouched = () => [real.config, real.shim, real.shareDir].filter((path) => existsSync(path));
    const daemon = await Botlingd.start({ env: botlingdEnv(dataDir), outDir: join(desktop, "out"), log: () => {} });
    let stopped = false;
    cleanups.push(async () => { if (!stopped) await daemon.stop(); });
    await until(() => existsSync(temp.config), { what: "html-mcp.json under the harness's temp home" });
    expect(existsSync(temp.shim)).toBe(true);
    expect(untouched()).toEqual([]);
    await daemon.stop();
    stopped = true;
    expect(existsSync(temp.config)).toBe(false);
    expect(untouched()).toEqual([]);
  }, 60_000);
});
