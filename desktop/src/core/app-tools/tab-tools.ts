import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { TabRow } from "../../contract/tabs";
import type { ToolCaller } from "../bot-tools";
import type { TabToolDeclaration } from "../plugins/tab-declarations";
import { tabInputValidator } from "../plugins/tab-declarations";
import { stateFile } from "../state-file";
import type { McpTool } from "./registry";

export type TabToolName = `tab_${string}`;
export const isTabTool = (name: string): name is TabToolName => name.startsWith("tab_");
export type TabMcpTool = McpTool & { workers?: boolean; effect?: TabToolDeclaration["effect"] };

interface OfferedTool {
  owner: string;
  row: TabRow;
  plugin: string;
  revision: string;
  declaration: TabToolDeclaration;
}
interface TabToolsOptions {
  offered(botId: string): OfferedTool[];
  installed(plugin: string): boolean;
  invoke(tool: OfferedTool, args: Record<string, unknown>, context: TabToolContext): Promise<unknown>;
}

export interface TabToolContext {
  tabId: string;
  botId: string;
  owner: string;
  config: NonNullable<TabRow["config"]>;
  caller: ToolCaller;
}

const GrantRows = z.array(z.tuple([z.string(), z.string()]));
const MAX_INPUT = 64 * 1024;
const MAX_RESULT = 30_000;

export class TabTools {
  private readonly grants;
  private readonly pending = new Map<string, Promise<boolean>>();

  constructor(dataDir: string, private readonly options: TabToolsOptions) {
    this.grants = stateFile({
      path: join(dataDir, "tab-tool-grants.json"), schema: GrantRows,
      fallback: () => [], onCorrupt: "fallback",
    });
  }

  private inventory(botId: string, caller: ToolCaller) {
    const inventory = new Map<TabToolName, OfferedTool>();
    const tools = this.options.offered(botId).sort((a, b) =>
      a.plugin.localeCompare(b.plugin) || a.row.id.localeCompare(b.row.id));
    for (const tool of tools) {
      const base: TabToolName = `tab_${tool.declaration.name}`;
      const name: TabToolName = inventory.has(base)
        ? `${base}_${createHash("sha256").update(tool.plugin).update(tool.row.id).digest("hex").slice(0, 12)}`
        : base;
      if (inventory.has(name)) continue;
      inventory.set(name, tool);
    }
    if (caller === "worker") {
      for (const [name, tool] of inventory) if (!tool.declaration.workers || tool.declaration.effect !== "read") inventory.delete(name);
    }
    return inventory;
  }

  forBot(botId: string): TabMcpTool[] {
    return [...this.inventory(botId, "coordinator")].map(([name, { declaration }]) => ({
      name, description: declaration.description, inputSchema: declaration.inputSchema, effect: declaration.effect,
      ...(declaration.workers ? { workers: true } : {}),
    }));
  }

  stamp(botId: string): string | undefined {
    const entries = [...this.inventory(botId, "coordinator")];
    return entries.length ? createHash("sha256").update(JSON.stringify(entries)).digest("hex") : undefined;
  }

  async call(botId: string, name: TabToolName, args: Record<string, unknown>, caller: ToolCaller,
    current: () => boolean, approve: (label: string) => Promise<boolean>): Promise<unknown> {
    const find = () => current() ? this.inventory(botId, caller).get(name) : undefined;
    const tool = find();
    if (!tool) throw new Error("This tab tool is unavailable to this bot.");
    const signature = JSON.stringify(tool);
    const recheck = () => {
      if (JSON.stringify(find()) !== signature) throw new Error("The tab binding or plugin changed during this call.");
    };
    const validator = tabInputValidator(tool.declaration.inputSchema);
    if (!args || Array.isArray(args) || typeof args !== "object" ||
        Buffer.byteLength(JSON.stringify(args)) > MAX_INPUT || !validator?.safeParse(args).success) {
      throw new Error("The tab tool input does not match its schema or exceeds 64 KiB.");
    }
    if (tool.declaration.effect === "write") {
      const label = `Allow ${JSON.stringify(tool.declaration.name)} from ${JSON.stringify(tool.plugin)} to change files or data?`;
      const installed = this.options.installed(tool.plugin);
      const key = JSON.stringify([tool.plugin, tool.revision]);
      const remember = () => {
        const rows = this.grants.read();
        if (!rows.some(([plugin, revision]) => plugin === tool.plugin && revision === tool.revision)) {
          this.grants.write([...rows.filter(([plugin]) => plugin !== tool.plugin), [tool.plugin, tool.revision]]);
        }
      };
      if (!installed) {
        if (!await approve(label)) throw new Error("The tab tool write was declined.");
        recheck();
      } else if (!this.grants.read().some(row => JSON.stringify(row) === key)) {
        let answer = this.pending.get(key);
        if (!answer) {
          answer = approve(label).finally(() => { this.pending.delete(key); });
          this.pending.set(key, answer);
        }
        if (!await answer) throw new Error("The tab tool write was declined.");
        recheck();
        if (!this.options.installed(tool.plugin)) throw new Error("The plugin’s installation changed during approval.");
        remember();
      }
    }
    recheck();
    let result: unknown;
    try {
      result = await this.options.invoke(tool, args, {
        tabId: tool.row.id, botId, owner: tool.owner, config: tool.row.config ?? {}, caller,
      });
    } catch { throw new Error("The plugin could not complete the tab tool."); }
    recheck();
    const json = JSON.stringify(result ?? null);
    if (Buffer.byteLength(json) <= MAX_RESULT) return result ?? null;
    // Slice the escaped JSON, then count its bytes again as the returned strings.
    let size = 7_000;
    while (size > 0) {
      const excerpt = { truncated: true, head: json.slice(0, size), tail: json.slice(-size) };
      if (Buffer.byteLength(JSON.stringify(excerpt)) <= MAX_RESULT) return excerpt;
      size = Math.floor(size / 2);
    }
    return { truncated: true };
  }
}

/** The engine sees only MCP fields. Worker eligibility and effect stay in Botling. */
export function tabMcpTools(tools: readonly TabMcpTool[] | undefined, worker = false): McpTool[] {
  return (tools ?? []).filter(tool => !worker || tool.workers && tool.effect === "read")
    .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}
