// Shared Antigravity profile setup, built-in/external MCP wiring onto UnifiedMcpAggregator,
// local tool execution (preserving botling-agy-file-helper + macOS sandbox-exec + specLocked),
// and client-side ACP 1.5.x permissionDisposition. Zero Effect or t3-providers imports.
import { execFile, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { appTools, workerAppTools } from "../../app-tools/registry";
import { isBotTool, type BotToolName } from "../../bot-tools";
import { executableEnvironment } from "../../process/executable";
import { processTreeAdapter, type ManagedProcess } from "../../process/tree";
import { inSpec, shellWritesSpec, specRoots, SPEC_DENIED } from "../../spec-guard";
import type { AgyConfig } from "../agy";
import { writeAgySkills } from "../agy-acp";
import { agyWorkerRuntimeEnabled } from "../agy-capabilities";
import {
  AGY_AUTO_ALLOWED_TOOLS,
  AGY_LOCAL_TOOLS,
  AGY_OUTPUT_CAP,
  capHeadTail,
  sliceFileText,
  verifyAgyFileHelper,
} from "../agy-mcp";
import {
  agy15PermissionAction,
  buildAgy15PolicyHooks,
  extractBotlingToolName,
  resolveAgyFileHelper,
} from "../agy-worker-policy";
import { isReservedMcpName, isSafeExternalMcpName } from "../external-mcp";
import {
  PROTO_KEYS,
  canonicalJson,
  isPlainObject,
  type BuiltInToolHandler,
  type ExternalServerSpec,
  type McpToolCallResult,
  type McpToolDefinition,
} from "../mcp-aggregator";
import { normalizeFileArgs } from "../mcp-aggregator/session-policy";
import type { StreamItem } from "../stream";

const LOCAL_TOOL_NAME_SET: ReadonlySet<string> = new Set(AGY_LOCAL_TOOLS.map((t) => t.name));

/**
 * Prepares an app-owned Antigravity profile directory: writes `config/hooks.json` (`0o600`) with
 * `buildAgy15PolicyHooks`, empty `config/mcp_config.json`, OAuth settings, `trusted_workspaces.json`,
 * temp dir, and materializes plugin skills via `writeAgySkills`.
 */
export function prepareAgyProfile(
  home: string,
  cwd: string,
  options: {
    readonly worker: boolean;
    readonly full: boolean;
    readonly specLocked: boolean;
    readonly skillRoots?: readonly string[];
    readonly is15: boolean;
  },
): string {
  mkdirSync(join(home, "antigravity-acp", "tmp"), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, "config"), { recursive: true, mode: 0o700 });
  const realCwd = realpathSync(cwd);
  const hooksJson = options.is15
    ? JSON.stringify(buildAgy15PolicyHooks({ worker: options.worker, full: options.full, specLocked: options.specLocked }))
    : "{}";
  writeFileSync(join(home, "config", "hooks.json"), hooksJson, { mode: 0o600 });
  writeFileSync(join(home, "config", "mcp_config.json"), "{}", { mode: 0o600 });
  writeAgySkills(home, options.skillRoots ?? []);
  writeFileSync(join(home, "antigravity-acp", "settings.json"), JSON.stringify({ auth: { type: "oauth-personal" } }), { mode: 0o600 });
  writeFileSync(join(home, "antigravity-acp", "trusted_workspaces.json"), JSON.stringify({ trusted: [], untrusted: [realCwd] }), { mode: 0o600 });
  return realCwd;
}

/** Converts Botling's pluginMcp + externalMcp + externalMcpSpecs into validated `ExternalServerSpec[]` for UnifiedMcpAggregator. */
export function buildAgyExternalServerSpecs(
  config: Pick<AgyConfig, "pluginMcp" | "externalMcp" | "externalMcpSpecs" | "cwd">,
): ExternalServerSpec[] {
  const out: ExternalServerSpec[] = [];
  const seen = new Set<string>();

  if (Array.isArray(config.externalMcpSpecs)) {
    for (const spec of config.externalMcpSpecs) {
      if (!spec || typeof spec.name !== "string" || PROTO_KEYS.has(spec.name)) continue;
      const key = `${spec.source}:${spec.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...spec, ...(spec.cwd ? {} : { cwd: config.cwd }) });
    }
  }

  if (isPlainObject(config.pluginMcp)) {
    for (const [name, def] of Object.entries(config.pluginMcp)) {
      if (!name || PROTO_KEYS.has(name) || !name.startsWith("plugin_") || !isPlainObject(def)) continue;
      const key = `plugin:${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ source: "plugin", name, config: def, cwd: config.cwd });
    }
  }

  if (isPlainObject(config.externalMcp)) {
    for (const [name, def] of Object.entries(config.externalMcp)) {
      if (!isSafeExternalMcpName(name) || isReservedMcpName(name) || !isPlainObject(def)) continue;
      if (seen.has(`claude-user:${name}`) || seen.has(`project:${name}`) || seen.has(`codex-user:${name}`)) continue;
      seen.add(`claude-user:${name}`);
      out.push({ source: "claude-user", name, config: def, cwd: config.cwd });
    }
  }

  return out;
}

/** Exact Head vs Worker built-in tool list matching AgyMcpBridge. */
export function buildAgyBuiltInTools(options: {
  readonly worker: boolean;
  readonly hasDelegate: boolean;
  readonly hasNotify: boolean;
}): McpToolDefinition[] {
  if (!options.worker && options.hasDelegate && agyWorkerRuntimeEnabled()) {
    return appTools("agy", { engines: ["agy"] });
  }
  if (options.worker || options.hasNotify) {
    return [...AGY_LOCAL_TOOLS, ...workerAppTools("agy")];
  }
  return [...AGY_LOCAL_TOOLS];
}

/** Strips ACP 1.5.x synthetic `toolSummary`/`toolAction` metadata and unwraps nested `arguments` for single-use grant matching. */
export function stripAgy15ToolMeta(
  tool: McpToolDefinition | undefined,
  rawArgs: Record<string, unknown>,
): Record<string, unknown> {
  const schemaProps = isPlainObject(tool?.inputSchema) && isPlainObject(tool!.inputSchema.properties)
    ? (tool!.inputSchema.properties as Record<string, unknown>)
    : {};
  const stripMeta = (input: Record<string, unknown>): Record<string, unknown> => {
    let cleaned: Record<string, unknown> | undefined;
    for (const metaKey of ["toolSummary", "toolAction"]) {
      if (Object.hasOwn(input, metaKey) && !Object.hasOwn(schemaProps, metaKey)) {
        cleaned ??= { ...input };
        delete cleaned[metaKey];
      }
    }
    return cleaned ?? input;
  };
  let args = stripMeta(rawArgs);
  const nested = Object.hasOwn(args, "arguments") ? args.arguments : undefined;
  if (isPlainObject(nested)) {
    const actual = tool ? normalizeFileArgs(tool.name, stripMeta(nested)) : stripMeta(nested);
    const outer = tool ? normalizeFileArgs(tool.name, args) : args;
    const conflict = Object.keys(actual).some(
      (key) => Object.hasOwn(outer, key) && canonicalJson(outer[key]) !== canonicalJson(actual[key]),
    );
    if (!conflict) args = actual;
  }
  return tool ? normalizeFileArgs(tool.name, args) : args;
}

/** True when a built-in Botling MCP tool requires no user approval card. */
export function isAutoAllowedBotlingTool(name: string): boolean {
  return AGY_AUTO_ALLOWED_TOOLS.has(name) || isBotTool(name) || name === "app_routines" || name === "app_notify_owner";
}

/** Builds client-side ACP 1.5.x `permissionDisposition` enforcing `agy15PermissionAction` (NEVER `mode=yolo`). */
export function createAgyPermissionDisposition(params: {
  readonly worker: boolean;
  readonly full: boolean;
  readonly isFullActive: () => boolean;
  readonly isSpecLocked: () => boolean;
  readonly proxiedToolNames: () => ReadonlySet<string>;
}): (_policy: Record<string, unknown>, request: Record<string, unknown>) => "allow" | "deny" | "ask" {
  return (_policy, request) => {
    const toolCall = isPlainObject(request.toolCall) ? (request.toolCall as Record<string, unknown>) : {};
    const toolName = typeof toolCall.name === "string" ? toolCall.name : "";
    const toolTitle = typeof toolCall.title === "string" ? toolCall.title : "";
    const botlingName = extractBotlingToolName(toolName, toolTitle);

    if (botlingName && params.proxiedToolNames().has(botlingName)) {
      return params.isFullActive() ? "allow" : "ask";
    }

    return agy15PermissionAction({
      toolName,
      botlingName,
      autoApp: !!botlingName && isAutoAllowedBotlingTool(botlingName),
      isLocalBridge: !!botlingName && LOCAL_TOOL_NAME_SET.has(botlingName),
      worker: params.worker,
      full: params.full,
      fullPermissionActive: params.isFullActive(),
      specLocked: params.isSpecLocked(),
    });
  };
}

function readRange(args: Record<string, unknown>): { offset?: number; limit?: number } {
  const pick = (k: string): number | undefined => {
    const v = Object.hasOwn(args, k) ? args[k] : undefined;
    if (v === undefined) return undefined;
    if (!Number.isInteger(v) || (v as number) < 1) throw new Error(`${k} must be a positive integer.`);
    return v as number;
  };
  return { offset: pick("offset"), limit: pick("limit") };
}

export interface AgyBuiltInToolRuntime {
  readonly handler: BuiltInToolHandler;
  readonly busy: () => boolean;
  readonly cancelAll: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

/**
 * Built-in tool executor registered with `UnifiedMcpAggregator.registerSession(...)`.
 * Executes Botling app tools and local workspace tools, enforces `specLocked` + symlink-safe file helper +
 * macOS `sandbox-exec`, tracks in-flight count (`busy`), and appends offered mid-turn insert words (`takeInserts`).
 */
export function createAgyBuiltInToolHandler(deps: {
  readonly cwd: string;
  readonly protectedPath: string;
  readonly command: string;
  readonly addDirs?: readonly string[];
  readonly worker: boolean;
  readonly isFullActive: () => boolean;
  readonly isSpecLocked: () => boolean;
  readonly delegate?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  readonly notify?: (args: Record<string, unknown>) => unknown;
  readonly browser?: (name: BotToolName, args: Record<string, unknown>) => Promise<unknown>;
  readonly routines?: (args: Record<string, unknown>) => unknown;
  readonly processStarted?: (pid: number) => void;
  readonly onToolEvent?: (item: StreamItem) => void;
  readonly takeInserts?: () => string | undefined;
}): AgyBuiltInToolRuntime {
  const base = realpathSync(deps.cwd);
  const extra = (deps.addDirs ?? []).flatMap((dir) => {
    try { return [{ raw: resolve(dir), real: realpathSync(dir) }]; } catch { return []; }
  });
  const rootStat = statSync(base, { bigint: true });
  const profileStat = statSync(deps.protectedPath, { bigint: true });
  const rootIdentity = [String(rootStat.dev), String(rootStat.ino)];
  const protectedIdentity = [String(profileStat.dev), String(profileStat.ino)];
  const helperPath = resolveAgyFileHelper(deps.command);
  const fileProcesses = new Set<ChildProcess>();
  const commands = new Set<ManagedProcess>();
  let scratch: string | undefined;
  let inFlight = 0;

  const runShell = (command: string, full: boolean, signal: AbortSignal): Promise<{ exitCode: number | null; output: string }> => {
    const inherited: Record<string, string> = {};
    for (const key of ["HOME", "PATH", "USER", "TMPDIR", "LANG"]) {
      if (process.env[key]) inherited[key] = process.env[key]!;
    }
    const env = executableEnvironment(inherited);
    if (process.platform !== "darwin") {
      return Promise.reject(new Error("Verified macOS command containment is required."));
    }
    scratch ??= realpathSync(mkdtempSync(join(tmpdir(), "botling-agy-command-")));
    env.TMPDIR = scratch;
    const quoted = (p: string) => JSON.stringify(p);
    const realProfile = realpathSync(deps.protectedPath);
    const sandbox = `(version 1) (allow default)
      (deny file-write*)
      (allow file-write* (subpath ${quoted(base)}) (subpath ${quoted(scratch)}) (literal "/dev/null") (literal "/dev/tty"))
      (deny file-read* (subpath ${quoted(realpathSync(homedir()))}))
      (allow file-read* (subpath ${quoted(base)}) (subpath ${quoted(scratch)}))
      (deny file-read* file-write* (subpath ${quoted(realProfile)}))${deps.isSpecLocked() ? specRoots(base).map((r) => `
      (deny file-write* (subpath ${quoted(r)}))`).join("") : ""}`;
    const child = processTreeAdapter().spawn(
      full ? "/bin/sh" : "/usr/bin/sandbox-exec",
      full ? ["-c", command] : ["-p", sandbox, "/bin/sh", "-c", command],
      { cwd: base, env },
    );
    commands.add(child);
    try {
      if (child.pid > 0) deps.processStarted?.(child.pid);
    } catch (error) {
      void child.terminate({ graceMs: 500 });
      return Promise.reject(error);
    }
    return new Promise((resolveRun) => {
      const half = Math.floor(AGY_OUTPUT_CAP / 2);
      let head = "", tail = "", dropped = 0, ended = false, note = "";
      const capture = (chunk: Buffer) => {
        let s = chunk.toString();
        if (head.length < half) {
          const take = half - head.length;
          head += s.slice(0, take);
          s = s.slice(take);
        }
        tail += s;
        if (tail.length > half) {
          dropped += tail.length - half;
          tail = tail.slice(-half);
        }
      };
      const finish = (code: number | null) => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        void child.terminate({ graceMs: 500 }).finally(() => {
          commands.delete(child);
          resolveRun({ exitCode: code, output: capHeadTail(head + tail, AGY_OUTPUT_CAP, dropped) + note });
        });
      };
      const onAbort = () => {
        note += "\nCommand cancelled.";
        void child.terminate({ graceMs: 500 });
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      child.child.stdout.on("data", capture);
      child.child.stderr.on("data", capture);
      const timer = setTimeout(() => { note += "\nCommand timed out."; void child.terminate({ graceMs: 500 }); }, 120_000);
      child.child.once("error", () => finish(null));
      child.child.once("close", finish);
    });
  };

  const invokeInner = async (name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> => {
    if (deps.isSpecLocked() && (
      (name === "write_file" && typeof args.path === "string" && inSpec(args.path, base)) ||
      (name === "run_command" && typeof args.command === "string" && shellWritesSpec(args.command, base))
    )) {
      throw new Error(SPEC_DENIED);
    }
    if (isBotTool(name)) {
      if (!deps.browser) throw new Error("That tool is not available here.");
      return deps.browser(name, args);
    }
    if (name === "app_routines") {
      if (!deps.routines) throw new Error("Routine storage is unavailable for this session.");
      return deps.routines(args);
    }
    if (name === "app_notify_owner") {
      if (!deps.notify) throw new Error("Only an app-managed worker can use app_notify_owner.");
      return deps.notify(args);
    }
    if (AGY_AUTO_ALLOWED_TOOLS.has(name)) {
      if (!agyWorkerRuntimeEnabled() || !deps.delegate) throw new Error("Workers unavailable.");
      if (name === "app_handoff" && args.engine !== undefined && args.engine !== "agy") {
        throw new Error("Cross-engine workers unavailable.");
      }
      return deps.delegate(name, args);
    }
    const full = deps.isFullActive();
    if (name === "run_command") {
      if (typeof args.command !== "string" || !args.command.trim()) throw new Error("Command required.");
      return runShell(args.command, full, signal);
    }
    if (name === "read_file" || name === "write_file") {
      if (typeof args.path !== "string" || !args.path.trim()) throw new Error("Path required.");
      if (full) {
        const target = resolve(base, args.path);
        if (name === "write_file") {
          if (typeof args.content !== "string" || Buffer.byteLength(args.content, "utf8") > 2_000_000) {
            throw new Error("File content required (maximum 2 MB).");
          }
          try { if (!statSync(target).isFile()) throw new Error("Regular file required."); }
          catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
          writeFileSync(target, args.content, "utf8");
          return "File written.";
        }
        const st = statSync(target);
        if (!st.isFile() || st.size > 2_000_000) throw new Error("Regular file required (maximum 2 MB).");
        const { offset, limit } = readRange(args);
        return sliceFileText(readFileSync(target, "utf8"), offset, limit);
      }
      const target = resolve(base, args.path);
      const under = (root: string) => { const r = relative(root, target); return !!r && r !== ".." && !r.startsWith("../") && !isAbsolute(r); };
      const matchedExtra = under(base) ? undefined : extra.find((dir) => under(dir.raw) || under(dir.real));
      const rootDir = matchedExtra ? matchedExtra.real : base;
      if (!matchedExtra && !under(base)) throw new Error("Path is outside the workspace.");
      const rel = relative(rootDir, under(rootDir) ? target : resolve(matchedExtra!.real, relative(matchedExtra!.raw, target)));
      const dirStat = statSync(rootDir, { bigint: true });
      const dirIdentity = rootDir === base ? rootIdentity : [String(dirStat.dev), String(dirStat.ino)];
      const protectedRel = relative(rootDir, resolve(deps.protectedPath));
      if (rel === protectedRel || rel.startsWith(`${protectedRel}/`)) throw new Error("Protected ACP state.");
      if (signal.aborted) throw new Error("Tool cancelled.");
      if (name === "write_file" && (typeof args.content !== "string" || Buffer.byteLength(args.content, "utf8") > 2_000_000)) {
        throw new Error("File content required (maximum 2 MB).");
      }
      const rangeArgs = name === "read_file" ? readRange(args) : undefined;
      verifyAgyFileHelper(helperPath, rootDir);
      const output = await new Promise<string>((resolveHelper, rejectHelper) => {
        const child = execFile(
          helperPath,
          [name === "read_file" ? "read" : "write", rootDir, ...dirIdentity, ...protectedIdentity, rel],
          { timeout: 10_000, maxBuffer: 2_100_000 },
          (err, stdout) => {
            fileProcesses.delete(child);
            err ? rejectHelper(new Error("Workspace file access refused.")) : resolveHelper(stdout);
          },
        );
        fileProcesses.add(child);
        child.stdin?.on("error", () => {});
        child.stdin?.end(name === "write_file" ? (args.content as string) : undefined);
      });
      return name === "write_file" ? "File written." : sliceFileText(output, rangeArgs?.offset, rangeArgs?.limit);
    }
    throw new Error(`Unsupported tool "${name}".`);
  };

  const handler: BuiltInToolHandler = async (name, args, ctx): Promise<McpToolCallResult> => {
    const id = `botling-mcp:${randomUUID()}`;
    const observed = !!deps.onToolEvent && LOCAL_TOOL_NAME_SET.has(name);
    if (observed) {
      deps.onToolEvent!({ kind: "textBlock" });
      deps.onToolEvent!({ kind: "toolUse", id, tool: "other", title: `botling_${name}`, detail: JSON.stringify(args), input: args, parent: null });
    }
    let output: string;
    let failed: boolean;
    inFlight += 1;
    try {
      const result = await invokeInner(name, args, ctx.signal);
      failed = name === "run_command" && (result as { exitCode: number | null }).exitCode !== 0;
      output = typeof result === "string" ? result : JSON.stringify(result);
    } catch (error) {
      failed = true;
      output = error instanceof Error ? error.message : String(error);
    } finally {
      inFlight -= 1;
    }
    if (observed) deps.onToolEvent!({ kind: "toolResult", id, output, failed, parent: null, launch: null });
    const extraInsert = ctx.signal.aborted ? undefined : deps.takeInserts?.();
    return {
      isError: failed,
      content: [{ type: "text", text: output }, ...(extraInsert ? [{ type: "text", text: extraInsert }] : [])],
    };
  };

  const cancelAll = async () => {
    await Promise.all([
      ...[...fileProcesses].map((child) => new Promise<void>((r) => { child.once("close", () => r()); child.kill("SIGKILL"); })),
      ...[...commands].map((c) => c.terminate({ graceMs: 500 })),
    ]);
  };

  return {
    handler,
    busy: () => inFlight > 0,
    cancelAll,
    dispose: async () => {
      await cancelAll();
      if (scratch) {
        rmSync(scratch, { recursive: true, force: true });
        scratch = undefined;
      }
    },
  };
}
