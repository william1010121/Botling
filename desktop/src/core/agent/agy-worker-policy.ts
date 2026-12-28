import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { obj, str, type Obj } from "./agy-acp-wire";
import { z } from "zod";

// What an app-managed Antigravity WORKER may do. The head (main chat) is not governed here: it keeps `ACP_TOOLS` (agy-acp-wire.ts) and
// its own `agyBypassPermissions` choice. Everything that decides a worker's permission mode and native tool inventory is in
// this file, so going back is one constant each.

/**
 * A worker runs in Antigravity's Full permission ("yolo", the same negotiated mode as the Settings switch) unless the user
 * chose otherwise: settings.json `agyBypassPermissions` is the user's one choice for Antigravity, and an explicit boolean there
 * (`false` = ask for approval) wins for workers too. Unset: this default. Set to false to go back to "workers follow the head".
 * The runtime must still confirm the mode (AgyAcpProtocol.verifyMode); when it refuses, no task is submitted.
 */
export const AGY_WORKERS_FULL_BY_DEFAULT = true;

/**
 * A worker in Full permission also gets Antigravity's own read, search, web, image and write tools (`AGY_WORKER_NATIVE_TOOLS`,
 * `AGY_WORKER_NATIVE_WRITE_TOOLS`). Set to false and a worker's inventory is `finish` only again, as the head's. Approval-mode
 * workers never get them.
 */
export const AGY_WORKER_NATIVE_TOOLS_ENABLED = true;

/**
 * Built-in names the pinned ACP 1.4.3 server knows (`BuiltinTools` values, exact match; an unknown name is logged and skipped):
 * run_command, view_file, create_file, edit_file, list_directory, search_directory, find_file, ask_question, invoke_subagent
 * (`start_subagent` is its deprecated alias), run_workflow, generate_image, search_web, read_url_content, schedule, finish.
 * Kept off for workers, whatever the mode:
 * - run_command: its subprocess stays alive when the ACP server's group is killed (evidence/agy-acp/native-exit-failure.json);
 *   the bridge's own run_command has the process-group cancel on Stop and the process ledger;
 * - invoke_subagent / start_subagent: a native subagent's own tool allowlist and cleanup are unproven (docs/agy-engine.md), and
 *   a worker never delegates (the app's workers are the delegation path, with a Stop button);
 * - ask_question: a worker has no one to ask (app_notify_owner is its channel); the protocol answers it as cancelled and the
 *   turn then counts a denied permission;
 * - run_workflow, schedule: not asked for, and a workflow or timer outlives the run.
 */
export const AGY_WORKER_NATIVE_TOOLS: readonly string[] = ["view_file", "list_directory", "search_directory", "find_file", "search_web", "read_url_content", "generate_image"];

/** Native write tools allowed for a worker in Full permission. */
export const AGY_WORKER_NATIVE_WRITE_TOOLS: readonly string[] = ["create_file", "edit_file"];

/** The builtin inventory a worker session starts with (`_meta.antigravity.enabledTools`). `finish` is always on. */
export function agyWorkerEnabledTools(options: { full: boolean }): string[] {
  const base = ["finish"];
  if (!AGY_WORKER_NATIVE_TOOLS_ENABLED || !options.full) return base;
  return [...base, ...AGY_WORKER_NATIVE_TOOLS, ...AGY_WORKER_NATIVE_WRITE_TOOLS];
}

/**
 * The permission mode a worker starts in, asked as each one starts (so a change in Settings reaches the next worker without
 * restarting the coordinator). `workerBypassPermissions` is the app's answer (bot/head.ts, from the launch settings); without
 * it (a test, another host) the worker follows its head as before. An answer that cannot be read is approval mode.
 */
export function agyWorkerBypass(config: { bypassPermissions?: boolean; workerBypassPermissions?: () => boolean }): boolean {
  if (!config.workerBypassPermissions) return config.bypassPermissions === true;
  try { return config.workerBypassPermissions() === true; } catch { return false; }
}

/** Built-in read/search/web/image tools allowed for an ACP 1.5.x worker in Full permission (adds 1.5.x `read_file`). */
export const AGY_15_WORKER_NATIVE_READ_TOOLS: readonly string[] = ["read_file", ...AGY_WORKER_NATIVE_TOOLS];

/** Built-in write tools allowed for an ACP 1.5.x worker in Full permission (adds 1.5.x `write_file`). */
export const AGY_15_WORKER_NATIVE_WRITE_TOOLS: readonly string[] = ["write_file", ...AGY_WORKER_NATIVE_WRITE_TOOLS];

/**
 * Exact built-in tool names allowed under ACP 1.5.x for a session (head or worker).
 * Default-deny: native shell (`run_command`), native subagents/swarm (`invoke_subagent`, `define_subagent`,
 * `manage_subagents`, `send_message`, `swarm`), workflows, schedules and interactive prompts are NEVER included.
 */
export function agy15AllowedTools(options: { worker: boolean; full: boolean }): string[] {
  // ACP 1.5.27 routes both roles through the session's Botling MCP bridge, which gates each tool.
  const base = ["finish", "call_mcp_tool"];
  if (!options.worker) return [...base, "read_file"];
  if (!AGY_WORKER_NATIVE_TOOLS_ENABLED || !options.full) return base;
  return [...base, ...AGY_15_WORKER_NATIVE_READ_TOOLS, ...AGY_15_WORKER_NATIVE_WRITE_TOOLS];
}

/** ACP sessions register only the Botling MCP server. Older versions expose its tools by prefixed name. */
export function extractBotlingToolName(name: string, title = "", input?: Obj): string {
  if (name === "call_mcp_tool") return str(input?.ToolName);
  for (const raw of [name, title]) {
    if (!raw) continue;
    if (raw.startsWith("mcp_botling_")) return raw.slice("mcp_botling_".length);
    if (raw.startsWith("Run mcp_botling_")) return raw.slice("Run mcp_botling_".length);
    if (raw.startsWith("botling_")) return raw.slice("botling_".length);
  }
  return "";
}

const escapeRegexChar = (ch: string) => ch.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");

/**
 * Build a pure RE2-compatible regex matching every tool name NOT in `exact` and NOT starting with any of `prefixes`.
 * Used in ACP 1.5.x `PreToolUse` hook matchers so unauthorized built-ins (including any future built-in tools) are
 * hard-denied before execution without shell argument parsing or injection surface.
 */
export function denyToolsMatcher(exact: readonly string[], prefixes: readonly string[]): string {
  interface Node { end: boolean; prefix: boolean; children: Map<string, Node> }
  const node = (): Node => ({ end: false, prefix: false, children: new Map() });
  const root = node();
  const insert = (str: string, kind: "end" | "prefix") => {
    let cur = root;
    for (const ch of str) {
      let next = cur.children.get(ch);
      if (!next) { next = node(); cur.children.set(ch, next); }
      cur = next;
    }
    cur[kind] = true;
  };
  for (const s of exact) insert(s, "end");
  for (const p of prefixes) insert(p, "prefix");
  const build = (cur: Node): string | null => {
    if (cur.prefix) return null;
    const parts: string[] = [];
    if (!cur.end) parts.push("$");
    const keys = [...cur.children.keys()].sort();
    if (keys.length === 0) {
      parts.push(".+");
    } else {
      parts.push(`[^${keys.map(escapeRegexChar).join("")}].*`);
      for (const ch of keys) {
        const sub = build(cur.children.get(ch)!);
        if (sub !== null) parts.push(`${escapeRegexChar(ch)}(?:${sub})`);
      }
    }
    return parts.join("|");
  };
  const body = build(root);
  return body === null ? "^$" : `^(?:${body})$`;
}

/**
 * Profile `config/hooks.json` written for ACP 1.5.x sessions. Enforces Botling's Head (native read_file for preview images)
 * and Worker (allowlisted read/write only in Full permission; never shell/subagent/swarm) policy
 * via `PreToolUse` before any tool can execute.
 */
export function buildAgy15PolicyHooks(options: { worker: boolean; full: boolean }): Record<string, unknown> {
  const allowed = agy15AllowedTools(options);
  const reason = options.worker
    ? "Blocked by Botling worker policy: use Botling MCP tools (no native shell, subagents, or unauthorized writes)."
    : "Blocked by Botling coordinator policy: use Botling MCP tools and native read_file. Shell commands, writes and native subagents are disabled.";
  const payload = JSON.stringify({ decision: "deny", reason });
  return {
    "botling-policy": {
      PreToolUse: [
        {
          matcher: denyToolsMatcher(allowed, ["mcp_botling_"]),
          hooks: [
            {
              type: "command",
              command: `printf '%s\\n' '${payload.replace(/'/g, "'\\''")}'`,
              timeout: 5,
            },
          ],
        },
      ],
    },
  };
}

export const ACP_VERSION_14 = "1.4.3";
export const AGY_15_TEAM_ID = "EQHXZ8M8AV";

/** True when `command` targets the Antigravity 1.5.x single Go binary (`agy`) rather than legacy 1.4.3 `agy_acp_server.par`. */
export const isAgy15Command = (command: string): boolean => basename(command) === "agy";

/**
 * Classify an ACP `initialize` `agentInfo`: `"1.4"` is the pinned legacy server, `"1.5"` the standalone `agy` line
 * (every 1.x from 1.5 on: agy updates itself, so no single minor is pinned), `null` anything else.
 */
export function isSupportedAcpServer(agentInfo: unknown): "1.4" | "1.5" | null {
  if (!agentInfo || typeof agentInfo !== "object") return null;
  const info = agentInfo as { name?: unknown; version?: unknown };
  if (info.name === "antigravity-acp" && info.version === ACP_VERSION_14) return "1.4";
  const version = z.string().safeParse(info.version).data;
  const minor = info.name === "Antigravity ACP Server" && version !== undefined ? /^1\.(\d+)\.\d+/.exec(version)?.[1] : undefined;
  return minor !== undefined && Number(minor) >= 5 ? "1.5" : null;
}

/** What Botling needs a standalone `agy` server to advertise: resume, the HTTP tool bridge, images and its instructions. */
const ACP_NEEDED_CAPABILITIES: readonly (readonly [string, (capabilities: Obj) => unknown])[] = [
  ["loadSession", (c) => c.loadSession],
  ["mcpCapabilities.http", (c) => obj(c.mcpCapabilities).http],
  ["promptCapabilities.image", (c) => obj(c.promptCapabilities).image],
  ["systemPrompt.append", (c) => obj(obj(obj(c._meta).antigravity).systemPrompt).append],
];

/** Whether Botling may use the server that answered `initialize`; refused: what was found, for the user. */
export function checkAcpServer(init: Obj): { version: "1.4" | "1.5" } | { found: string } {
  const version = isSupportedAcpServer(init.agentInfo);
  const info = obj(init.agentInfo);
  // Outside text: one short clean line.
  const clean = (v: unknown) => str(v).replace(/[^\w .()-]/g, "?").slice(0, 60);
  const found = [info.name === "Antigravity ACP Server" ? "" : clean(info.name), clean(info.version)].filter(Boolean).join(" ") || "?";
  if (init.protocolVersion !== 1) return { found: `${found} (ACP protocol ${clean(String(init.protocolVersion))})` };
  if (!version) return { found };
  const missing = version === "1.4" ? [] : ACP_NEEDED_CAPABILITIES.filter(([, read]) => read(obj(init.agentCapabilities)) !== true).map(([name]) => name);
  return missing.length ? { found: `${found} (missing ${missing.join(", ")})` } : { version };
}

/** CLI arguments for launching the ACP server: `agy acp --gemini-dir ... --app-data-dir antigravity-acp` for 1.5.x, `[]` for 1.4.3. */
export function agySpawnArgs(command: string, home: string, addDirs: readonly string[] = []): string[] {
  if (!isAgy15Command(command)) return [];
  return ["acp", "--gemini-dir", home, "--app-data-dir", "antigravity-acp", ...addDirs.flatMap((dir) => ["--add-dir", dir])];
}

/**
 * Locate `botling-agy-file-helper` for an Antigravity runtime.
 * Prefers a sibling next to `command` (1.4.3 managed dir or custom bundle); for a standalone 1.5.x `agy` binary
 * (such as `~/.local/bin/agy`), also checks Botling's managed runtime directories.
 */
export function resolveAgyFileHelper(command: string, homeDir = homedir()): string {
  const sibling = join(dirname(command), "botling-agy-file-helper");
  if (existsSync(sibling)) return sibling;
  if (isAgy15Command(command)) {
    const base = join(homeDir, "Library/Application Support/Botling/runtimes/antigravity");
    for (const candidate of [join(base, "helper", "botling-agy-file-helper"), join(base, "1.4.3", "botling-agy-file-helper")]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return sibling;
}

/** Verify that an ACP 1.5.x `agy` binary is signed by Google LLC (`TeamIdentifier=EQHXZ8M8AV`, `Identifier=cli`). Never executes the binary. */
export function verifyAgy15Signature(path: string) {
  const res = spawnSync("/usr/bin/codesign", ["-dv", "--verbose=2", path], { encoding: "utf8", timeout: 10_000 });
  const info = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  if (res.status !== 0 || !info.includes(`TeamIdentifier=${AGY_15_TEAM_ID}`) || !info.includes("Identifier=cli")) {
    throw new Error("ACP 1.5.x binary is not signed by Google LLC; no process started.");
  }
}

/**
 * Client-side permission disposition for ACP 1.5.x (where wire mode stays "default" because mode=yolo was removed).
 * Returns "allow" (auto-approve), "deny" (hard-block unauthorized native tool), or "ask" (the bot answers: a saved rule, else the approval card).
 */
export function agy15PermissionAction(params: {
  toolName: string; botlingName: string; autoApp: boolean; isLocalBridge: boolean;
  worker: boolean; full: boolean; fullPermissionActive: boolean;
}): "allow" | "deny" | "ask" {
  if (params.botlingName) {
    if (params.autoApp || (params.fullPermissionActive && params.isLocalBridge)) return "allow";
    return "ask";
  }
  const allowed = agy15AllowedTools({ worker: params.worker, full: params.full });
  if (!params.toolName || !allowed.includes(params.toolName)) return "deny";
  return params.fullPermissionActive && (params.worker || params.toolName === "read_file") ? "allow" : "ask";
}
