// The app tools each coordinator gets, pinned byte for byte (provider-layer plan, step 1). The goldens in
// test/fixtures/app-tools/ are what the three engines were given before the tools came from one registry: Claude's
// in-process MCP server, the agy bridge (its constant and what a bridge with workers lists), and Codex's dynamic tools.
// Codex's are fixed when a coordinator thread starts: any change to them changes MANAGED_TOOL_SIGNATURE and restarts
// incompatible Codex coordinator threads, so the signature's hash is pinned too. Change a golden only on purpose.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PIPELINE_TOOLS } from "../../src/core/pipeline-runner/tools";
import { workerAppTools } from "../../src/core/app-tools/registry";
import { CLAUDE_APP_TOOLS } from "../../src/core/agent/claude-workers";
import { AGY_APP_TOOLS, AgyMcpBridge } from "../../src/core/agent/agy-mcp";
import { MANAGED_TOOLS, MANAGED_TOOL_SIGNATURE } from "../../src/core/agent/codex";

const golden = (name: string) => readFileSync(join(__dirname, "../fixtures/app-tools", `${name}.json`), "utf8");
const pretty = (value: unknown) => JSON.stringify(value, null, 1) + "\n";
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

describe("app tools, byte for byte", () => {
  it("only coordinators can discover models, with exactly one engine parameter", () => {
    for (const engine of ["claude", "agy", "codex"] as const) {
      expect(workerAppTools(engine).map(tool => tool.name)).not.toContain("app_list_models");
    }
    for (const tools of [CLAUDE_APP_TOOLS, AGY_APP_TOOLS, MANAGED_TOOLS]) {
      expect(tools.find(tool => tool.name === "app_list_models")?.inputSchema).toEqual({
        type: "object", properties: { engine: { type: "string", enum: ["claude", "codex", "agy"] } },
        required: ["engine"], additionalProperties: false,
      });
    }
  });
  it("Claude's MCP tools", () => {
    expect(pretty(CLAUDE_APP_TOOLS)).toBe(golden("claude"));
  });
  it("agy's worker tools, and what a bridge with workers lists (worker providers)", () => {
    expect(pretty(AGY_APP_TOOLS)).toBe(golden("agy"));
    // All three worker providers use the same handoff schema.
    const handoff = AGY_APP_TOOLS.find((tool) => tool.name === "app_handoff")!;
    expect(handoff.description).not.toMatch(/codex/i);
    expect((handoff.inputSchema as any).properties.engine.enum).toEqual(["claude", "codex", "agy"]);
    expect((handoff.inputSchema as any).properties.model).toEqual({ type: "string" });
    expect((handoff.inputSchema as any).properties.effort).toEqual({ type: "string", enum: ["low", "medium", "high", "xhigh", "max"] });
    const cwd = mkdtempSync(join(tmpdir(), "botling-app-tools-"));
    dirs.push(cwd);
    mkdirSync(join(cwd, "private-profile"));
    const bridge = new AgyMcpBridge(cwd, join(cwd, "private-profile"), async () => ({}));
    // A bridge with workers lists exactly the agy tools: one golden (the bridge file was a byte copy of it).
    expect(pretty(bridge.tools)).toBe(golden("agy"));
  });
  it("Claude's app_routines description holds the short routines detail (within 1,500 characters); Claude's app_component_usage does not teach <show>", () => {
    const routines = CLAUDE_APP_TOOLS.find((tool) => tool.name === "app_routines")!;
    expect(routines.description.length).toBeLessThanOrEqual(1_500);
    expect(routines.description).toContain(".bot/routines.cron");
    expect(routines.description).toContain("@once Alert");
    const description = (tools: readonly { name?: unknown }[], name: string) => (tools.find((tool) => tool.name === name) as unknown as { description: string }).description;
    expect(description(MANAGED_TOOLS, "app_routines")).not.toContain(".bot/routines.cron");
    expect(description(CLAUDE_APP_TOOLS, "app_component_usage")).not.toContain("<show");
    // agy's and Codex's forms keep their words (Codex's managed-tool signature is pinned, and a change restarts every Codex thread).
    for (const tools of [AGY_APP_TOOLS, MANAGED_TOOLS]) expect(description(tools, "app_component_usage")).toContain('needs only <show name="name"></show>');
  });
  it("advertises app_read only to Codex coordinators", () => {
    for (const engine of ["claude", "agy", "codex"] as const) {
      expect(workerAppTools(engine).map((tool) => tool.name)).not.toContain("app_read");
    }
    expect(CLAUDE_APP_TOOLS.map((tool) => tool.name)).not.toContain("app_read");
    expect(AGY_APP_TOOLS.map((tool) => tool.name)).not.toContain("app_read");
    expect(MANAGED_TOOLS.map((tool) => tool.name)).toContain("app_read");
  });
  it("limits pipeline coordination to coordinators of each engine", () => {
    for (const engine of ["claude", "agy", "codex"] as const) {
      for (const tool of PIPELINE_TOOLS) expect(workerAppTools(engine).map(entry => entry.name)).not.toContain(tool);
    }
    for (const tools of [AGY_APP_TOOLS, CLAUDE_APP_TOOLS, MANAGED_TOOLS]) {
      expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining([...PIPELINE_TOOLS]));
    }
  });

  it("limits the pipeline ACP bridge to paths read through the approved workspace", async () => {
    const root = mkdtempSync(join(tmpdir(), "botling-pipeline-acp-"));
    dirs.push(root);
    const cwd = join(root, "workspace");
    const profile = join(root, "profile");
    mkdirSync(cwd);
    mkdirSync(profile);
    writeFileSync(join(cwd, "source.txt"), "read me");
    const bridge = new AgyMcpBridge(cwd, profile, undefined, undefined, undefined, undefined, undefined,
      [], undefined, undefined, undefined, true);
    expect(bridge.tools.map(tool => tool.name)).toEqual(["app_read"]);
    expect(await bridge.invoke("app_read", { path: "source.txt" })).toEqual({ text: "read me", next_offset: null });
    await expect(bridge.invoke("app_read", { path: "../profile" })).rejects.toThrow("approved workspace");
    await expect(bridge.invoke("run_command", { command: "false" })).rejects.toThrow("Unsupported tool");
    await expect(bridge.invoke("write_file", { path: "source.txt", content: "changed" })).rejects.toThrow("Unsupported tool");
  });

  it("Codex's dynamic tools and their signature", () => {
    expect(pretty(MANAGED_TOOLS)).toBe(golden("codex"));
    expect(MANAGED_TOOL_SIGNATURE).toBe(JSON.stringify(JSON.parse(golden("codex"))));
    expect(createHash("sha256").update(MANAGED_TOOL_SIGNATURE).digest("hex")).toBe("2619c41c9fae218217a613b3d55fbbf7684949d5491f257135d89cb6302fe00f");
  });
});
