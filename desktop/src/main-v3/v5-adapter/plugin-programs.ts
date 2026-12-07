// Desktop program parts live beside the v5 adapter. Each host has one owner, and all its requests
// cross a closed method table before touching the adapter's local project data.
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Command, Event } from "../../contract";
import type { BotInfo, PluginEvent } from "../../contract/plugin-events";
import { ofKind } from "../../core/plugins/contributions";
import { parseReply } from "../../core/reply";
import { PluginHostClient, type HostCommand } from "../../core/plugins/host-client";
import { EMIT_MAX, EmitParams } from "../../core/plugins/request-params";
import type { HostSpec } from "../../core/plugins/registry";
import { fail, ok, type Answer } from "./answer";
import { insideParts, openInside, readCompatPlugin, WEB_BYTES, type CompatPlugin } from "./plugin-compat";

type ProgramCall = Extract<Command, { type: "plugins.call" | "plugins.command" }>;

export interface ProgramGrant {
  readonly name: string;
  /** Every capability required before starting this shipped program part. */
  readonly permissions: readonly string[];
  readonly caller: "frame" | "chat";
  readonly beforeSend?: boolean;
  readonly replyTags?: boolean;
}

interface ProgramsOptions {
  shipped: string;
  dataRoot: string;
  script: string;
  node: HostCommand;
  grants: readonly ProgramGrant[];
  audit: (text: string) => void;
}

export interface ProgramContext {
  readonly plugin: string;
  /** Call again after an await, directly before any effect. */
  current(): boolean;
}

export interface ProgramMethod {
  readonly permission?: string;
  run(params: unknown, context: ProgramContext): unknown;
}

export function programMethod<T extends z.ZodType>(schema: T, run: (data: z.infer<T>, context: ProgramContext) => unknown,
  permission?: string): ProgramMethod {
  return { ...(permission ? { permission } : {}), run: (params, context) => run(schema.parse(params), context) };
}

export interface ProgramWorld {
  /** These programs run only for the local machine. */
  active(): boolean;
  serves(name: string): boolean;
  hasBot(id: string): boolean;
  emit(event: Event): void;
  changed(): void;
  generation(): number;
}

const Identity = z.looseObject({ plugin: z.string(), code: z.string() });
const WebTarget = z.object({ botId: z.string().min(1).max(128).optional() });
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const outputFits = (data: unknown, cap: number) => Buffer.byteLength(JSON.stringify(data ?? null)) <= cap;

interface Program {
  readonly client: PluginHostClient;
  readonly spec: HostSpec;
  readonly manifest: CompatPlugin;
  problem: string | null;
}

export class PluginPrograms {
  private readonly grants: ReadonlyMap<string, ProgramGrant>;
  private readonly programs = new Map<string, Program>();
  private closed = false;

  constructor(private readonly options: ProgramsOptions, private readonly world: ProgramWorld,
    private readonly methods: ReadonlyMap<string, ProgramMethod>) {
    this.grants = new Map(options.grants.map((grant) => [grant.name, grant]));
  }

  private allowed(name: string): boolean {
    return this.world.active() && this.admitted(name);
  }

  private admitted(name: string): boolean {
    return !this.closed && this.grants.has(name) && this.world.serves(name);
  }

  status(name: string): { problem: string | null; commands: readonly string[] } | null {
    if (!this.allowed(name)) return null;
    const program = this.programs.get(name);
    return { problem: program?.problem ?? program?.client.problem ?? null, commands: program?.client.commands ?? [] };
  }

  private readSpec(grant: ProgramGrant) {
    const name = grant.name;
    if (!lstatSync(this.options.shipped, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error("The shipped plugin directory is unavailable.");
    }
    const manifest = readCompatPlugin(this.options.shipped, name);
    if (typeof manifest === "string" || !manifest.host || !manifest.web ||
      !grant.permissions.every((permission) => manifest.permissions.includes(permission))) {
      throw new Error("The shipped program part or its required manifest permissions are unavailable.");
    }
    const dir = join(this.options.shipped, name);
    const parts = insideParts(manifest.host);
    const entry = parts && openInside(dir, parts, WEB_BYTES);
    if (!entry?.ok || !entry.bytes) throw new Error("The shipped program entry is unavailable.");
    const fingerprint = hash(entry.bytes);
    const spec: HostSpec = {
      name, version: manifest.version, main: entry.path, dir, fingerprint, settings: manifest.settings,
      storageDir: join(this.options.dataRoot, name),
    };
    return { manifest, spec };
  }

  private program(grant: ProgramGrant): Program {
    const name = grant.name;
    const existing = this.programs.get(name);
    if (existing) return existing;
    const { manifest, spec } = this.readSpec(grant);
    const client = new PluginHostClient(this.options.script, this.options.node, this.options.dataRoot,
      this.options.audit, undefined, undefined, name);
    const program: Program = { client, manifest, spec, problem: null };
    this.programs.set(name, program);
    const current = () => this.allowed(name) && this.programs.get(name) === program;
    client.beforeLoad = () => {
      if (!this.admitted(name) || JSON.stringify(this.readSpec(grant).spec) !== JSON.stringify(spec)) {
        program.problem = "The shipped program part has changed or is unavailable.";
        throw new Error(program.problem);
      }
    };
    client.beforeRestart = () => { if (!this.admitted(name)) client.update([]); };
    client.onPluginFailure = () => {
      program.problem = "The desktop plugin host failed.";
      if (current()) this.world.changed();
    };
    client.onRegistered = () => {
      if (client.runs(name)) program.problem = null;
      if (current()) this.world.changed();
    };
    client.onRequest = async (method, params) => {
      const generation = this.world.generation();
      const authorized = () => current() && this.world.generation() === generation;
      const identity = Identity.safeParse(params);
      if (!current() || !identity.success || identity.data.plugin !== name || identity.data.code !== spec.fingerprint) {
        throw new Error("The plugin host is not authorized for this request.");
      }
      const handler = this.methods.get(method);
      if (!handler || (handler.permission &&
        (!grant.permissions.includes(handler.permission) || !manifest.permissions.includes(handler.permission)))) {
        throw new Error("The plugin host has no permission for this method.");
      }
      // The authorization envelope is separate from the method schema.
      const { code: _code, ...args } = identity.data;
      const result = await handler.run(args, { plugin: name, current: authorized });
      if (!authorized()) throw new Error("The plugin host is no longer available.");
      return result;
    };
    client.onNotification = (method, params) => {
      if (!current() || method !== "ui.emit") return;
      const parsed = EmitParams.safeParse(params);
      if (!parsed.success || parsed.data.plugin !== name) return;
      const { botId, name: event, data } = parsed.data;
      if ((botId !== undefined && !this.world.hasBot(botId)) || !outputFits(data, EMIT_MAX)) return;
      this.world.emit({ type: "plugins.emit", plugin: name, name: event, ...(botId ? { forBot: botId } : {}), data: data ?? null });
    };
    client.update([spec]);
    return program;
  }

  async call(cmd: ProgramCall, frameOwner?: string): Promise<Answer | null> {
    const name = cmd.name;
    const generation = this.world.generation();
    const grant = name === undefined ? undefined : this.grants.get(name);
    if (!grant) return null;
    const available = () => this.allowed(grant.name) && this.world.generation() === generation;
    if (!available()) return fail("forbidden", "This plugin's program part is unavailable on this machine.");
    if ((cmd.type === "plugins.call" && cmd.from !== grant.caller) || (cmd.from === "frame" && frameOwner !== name)) {
      return fail("forbidden", "This surface may not call this plugin's program part.");
    }
    const target = cmd.type === "plugins.call" && cmd.params && Object.hasOwn(Object(cmd.params), "botId") ? WebTarget.safeParse(cmd.params) : null;
    if (target && !target.success) return fail("bad_request", "Invalid bot target.");
    const botId = target?.data.botId;
    const current = () => available() && (botId === undefined || this.world.hasBot(botId));
    if (!current()) return fail("not_found", "This bot is no longer available.");
    try {
      const { client, manifest } = this.program(grant);
      if (cmd.type === "plugins.command") {
        if (!manifest.commands.some(({ id }) => id === cmd.id)) return fail("not_found", "No such plugin command.");
        await client.whenLoaded(grant.name, client.timing.load);
        if (!current() || !client.runs(grant.name) || !client.commands.includes(cmd.id)) {
          return fail("conflict", "The plugin command is unavailable.");
        }
        const result = await client.command(cmd.id, cmd.args);
        return current() ? ok({ result }) : fail("conflict", "The plugin is no longer available.");
      }
      const result = await client.webCall(grant.name, cmd.method, cmd.params, cmd.from, current);
      return current() ? ok({ result }) : fail("conflict", "The plugin is no longer available.");
    } catch (error) {
      return fail("internal", error instanceof Error ? error.message : "The desktop plugin host failed.");
    }
  }

  /** Revoking the web part also ends the program and its subprocesses. */
  async revoke(name: string): Promise<void> {
    const program = this.programs.get(name);
    if (!program) return;
    await program.client.shutdown();
    this.programs.delete(name);
  }

  event(name: PluginEvent, data: unknown): void {
    for (const [plugin, program] of this.programs) if (this.allowed(plugin)) program.client.event(name, data);
  }

  replyTags(bot: BotInfo, text: string): void {
    for (const [name, program] of this.programs) {
      if (!this.allowed(name) || !this.grants.get(name)?.replyTags || !program.client.runs(name)) continue;
      const names = ofKind(program.manifest.contributions, "replyTag").map(({ tag }) => tag);
      if (names.length) for (const tag of parseReply(text, names).pluginTags ?? []) program.client.replyTag(name, bot, tag);
    }
  }

  async beforeSend(bot: BotInfo, text: string): Promise<string | null> {
    for (const [name, program] of this.programs) {
      if (!this.allowed(name) || !this.grants.get(name)?.beforeSend) continue;
      const result = await program.client.beforeSend(bot, text);
      if (!this.allowed(name)) continue;
      if ("stoppedBy" in result) return null;
      text = result.send;
    }
    return text;
  }

  async stop(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.programs.keys()].map((name) => this.revoke(name)));
  }
}
