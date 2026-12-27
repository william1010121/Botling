import { HtmlPreviewOutput, previewChatHtml } from "../../src/core/app-tools/html-preview";
// The app tools each coordinator gets, pinned byte for byte (provider-layer plan, step 1). The goldens in
// test/fixtures/app-tools/ are what the three engines were given before the tools came from one registry: Claude's
// in-process MCP server, the agy bridge (its constant and what a bridge with workers lists), and Codex's dynamic tools.
// Codex's are fixed when a coordinator thread starts: any change to them changes MANAGED_TOOL_SIGNATURE and restarts
// incompatible Codex coordinator threads, so the signature's hash is pinned too. Change a golden only on purpose.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { appTools, workerAppTools } from "../../src/core/app-tools/registry";
import { CLAUDE_APP_TOOLS } from "../../src/core/agent/claude-workers";
import { AGY_APP_TOOLS, AgyMcpBridge } from "../../src/core/agent/agy-mcp";
import { MANAGED_TOOLS, MANAGED_TOOL_SIGNATURE } from "../../src/core/agent/codex";
import { isBotTool } from "../../src/core/bot-tools";

const golden = (name: string) => readFileSync(join(__dirname, "../fixtures/app-tools", `${name}.json`), "utf8");
const pretty = (value: unknown) => JSON.stringify(value, null, 1) + "\n";
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

describe("app tools, byte for byte", () => {
  it("gives no engine's coordinator or worker a browser tool, and a bridge refuses a stale call of one", async () => {
    const engines = ["claude", "codex", "agy"] as const;
    const namesOf = (list: ReadonlyArray<object>): string[] => list.map(tool => (tool as { name: string }).name);
    const lists: string[][] = [
      ...engines.flatMap(engine => [namesOf(appTools(engine)), namesOf(appTools(engine, { satellites: true })), namesOf(workerAppTools(engine))]),
      namesOf(CLAUDE_APP_TOOLS), namesOf(AGY_APP_TOOLS), namesOf(MANAGED_TOOLS),
    ];
    for (const names of lists) {
      expect(names.length).toBeGreaterThan(0);
      expect(names.filter(name => name.startsWith("app_browser_"))).toEqual([]);
    }
    for (const name of ["app_browser_tabs", "app_browser_open", "app_browser_requests", "app_browser_extract"]) expect(isBotTool(name), name).toBe(false);
    const cwd = mkdtempSync(join(tmpdir(), "botling-no-browser-tools-"));
    dirs.push(cwd);
    const home = join(cwd, "private-profile");
    mkdirSync(home);
    const bridge = new AgyMcpBridge(cwd, home);
    try { await expect(bridge.invoke("app_browser_tabs", {})).rejects.toThrow("Unsupported tool."); }
    finally { await bridge.close(); }
  });

  it("advertises the same HTML attachment tool to every coordinator, including direct Antigravity", async () => {
    const name = "html_render";
    const preview = "html_preview";
    for (const inventory of [CLAUDE_APP_TOOLS, AGY_APP_TOOLS, MANAGED_TOOLS]) {
      expect(inventory.find(tool => tool.name === name)?.inputSchema).toMatchObject({
        required: ["requestId", "title"], additionalProperties: false,
        properties: { file: { type: "string" }, html: { type: "string" }, height: { type: "integer", description: expect.stringContaining("Clamped") } },
      });
      expect(inventory.find(tool => tool.name === preview)).toMatchObject({
        description: expect.stringContaining("728px"),
        inputSchema: { properties: { file: { type: "string" }, html: { type: "string" } }, additionalProperties: false },
      });
    }
    const engines = ["claude", "codex", "agy"] as const;
    for (const tool of [name, preview]) {
      const descriptions = engines.map(engine => appTools(engine).find(entry => entry.name === tool)?.description);
      // html_render is one shared form; html_preview adds one engine-only sentence (how its image arrives, CS-18).
      if (tool === name) expect(new Set(descriptions).size).toBe(1);
      for (const description of descriptions) {
        expect(description).not.toContain("KPI tiles");
        expect(description).toContain(tool === name ? "exactly one of preview, html (inline) or file" : "exactly one of html (inline) or file");
      }
    }
    const previewOf = (engine: typeof engines[number]) => appTools(engine).find(entry => entry.name === preview)!.description;
    for (const engine of engines) {
      // Every engine: the width is fixed, so no model sends a width argument (agy did: width=780, refused twice).
      expect(previewOf(engine)).toContain("The preview width is fixed at 728px; there is no width argument.");
      // Only agy gets the PNG through a file (capabilities.ts toolResultImages: false).
      expect(previewOf(engine).includes("offloaded PNG")).toBe(engine === "agy");
      // Only Codex calls it as tools.html_preview inside exec code mode.
      expect(previewOf(engine).includes("tools.html_preview")).toBe(engine === "codex");
    }
    for (const engine of engines) {
      // A worker previews (a ticket report's cards, 2026-12-15) but attaches nothing: its html_preview names no html_render (CS-18),
      // keeps the engine's own image sentence, and leaves the coordinator's form as it was.
      const workerTools = workerAppTools(engine);
      expect(workerTools.some(tool => tool.name === name)).toBe(false);
      const workerPreview = workerTools.find(tool => tool.name === preview)!;
      // The same parameters, without `copy`: a worker attaches no card to keep a copy for.
      const shared = structuredClone(appTools(engine).find(entry => entry.name === preview)!.inputSchema) as
        { properties: { data: { items: { properties: { copy?: unknown } } } } };
      expect(shared.properties.data.items.properties.copy).toBeDefined();
      delete shared.properties.data.items.properties.copy;
      expect(workerPreview.inputSchema).toEqual(shared);
      expect(workerPreview.description).not.toContain("html_render");
      expect(workerPreview.description).not.toContain("chat frame");
      expect(workerPreview.description).toContain("The preview width is fixed at 728px; there is no width argument.");
      expect(workerPreview.description).toContain("Use theme vars --fg");
      expect(workerPreview.description.includes("offloaded PNG")).toBe(engine === "agy");
      expect(workerPreview.description.includes("tools.html_preview")).toBe(engine === "codex");
      expect(previewOf(engine)).toContain("before html_render");
    }
    const cwd = mkdtempSync(join(tmpdir(), "botling-visual-tools-"));
    dirs.push(cwd);
    const home = join(cwd, "private-profile");
    mkdirSync(home);
    const bridge = new AgyMcpBridge(cwd, home, undefined, undefined, undefined, undefined, undefined,
      [], undefined, async (tool, args) => ({ tool, args }));
    const workerBridge = new AgyMcpBridge(cwd, home, undefined, undefined, undefined, undefined, undefined,
      [], undefined, async (tool, args) => ({ tool, args }), undefined, {}, [], true);
    expect(workerBridge.tools.map(tool => tool.name)).not.toContain(name);
    expect(workerBridge.tools.map(tool => tool.name)).not.toContain(preview);
    const args = { requestId: "chart", html: "<svg></svg>", title: "Chart" };
    expect(bridge.tools.map(tool => tool.name)).toContain(name);
    expect(bridge.tools.map(tool => tool.name)).toContain(preview);
    await expect(bridge.invoke(name, args)).resolves.toEqual({ tool: name, args });
  });

  it("returns Antigravity preview text and the native image block for offloading", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "botling-visual-tools-"));
    dirs.push(cwd);
    const bridge = new AgyMcpBridge(cwd, cwd, undefined, undefined, undefined, undefined, undefined,
      [], undefined, async () => new HtmlPreviewOutput(
        { png: Buffer.from("PNG fixture"), contentHeight: 382, screenshotHeight: 382 },
        { console: ["warning: labels overflow"], pageErrors: [], blockedRequests: 0 },
      ));
    const endpoint = await bridge.start();
    try {
      const response = await fetch(endpoint.url, { method: "POST", body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "html_preview", arguments: { html: "<p>Chart</p>" } },
      }) });
      const { result } = await response.json();
      expect(result.content).toEqual([
        { type: "text", text: expect.any(String) },
        { type: "image", mimeType: "image/png", data: Buffer.from("PNG fixture").toString("base64") },
      ]);
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        width: 728, contentHeight: 382, console: ["warning: labels overflow"],
      });
    } finally { await bridge.close(); }
  });

  it("html_preview over the agy bridge: an unknown argument comes back named, as an MCP error result (no Arguments unwrapping added)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "botling-visual-tools-"));
    dirs.push(cwd);
    const bridge = new AgyMcpBridge(cwd, cwd, undefined, undefined, undefined, undefined, undefined,
      [], undefined, async (_tool, args) => previewChatHtml(args, "dark", () => true));
    const endpoint = await bridge.start();
    const call = async (args: unknown) => (await (await fetch(endpoint.url, { method: "POST", body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "html_preview", arguments: args } }) })).json()).result;
    try {
      const wide = await call({ html: "<p>x</p>", width: 780 });
      expect(wide.isError).toBe(true);
      expect(wide.content[0].text).toMatch(/^unknown argument\(s\): width; html_preview takes only html/);
      const wrapped = await call({ Arguments: { html: "<p>x</p>" } });
      expect(wrapped.isError).toBe(true);
      expect(wrapped.content[0].text).toMatch(/^unknown argument\(s\): Arguments; /);
    } finally { await bridge.close(); }
  });

  it("tells every coordinator that a worker registers its own progress bar with app_progress", () => {
    for (const inventory of [CLAUDE_APP_TOOLS, AGY_APP_TOOLS, MANAGED_TOOLS]) {
      expect(inventory.find(tool => tool.name === "app_send_message")?.description).toContain("app_progress");
    }
  });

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
  it("omits retired pipeline tools from every provider and role", () => {
    for (const engine of ["claude", "agy", "codex"] as const) {
      for (const tools of [appTools(engine), workerAppTools(engine)]) {
        expect(tools.some(tool => tool.name.startsWith("app_pipeline_"))).toBe(false);
      }
    }
  });

  it("Codex's dynamic tools and their signature", () => {
    expect(pretty(MANAGED_TOOLS)).toBe(golden("codex"));
    expect(MANAGED_TOOL_SIGNATURE).toBe(JSON.stringify(JSON.parse(golden("codex"))));
    expect(createHash("sha256").update(MANAGED_TOOL_SIGNATURE).digest("hex")).toBe("09d85171a61fc0f28b91d318c769c09331c02b82db8859a3f03bb63f7120c0f0");
  });
});
