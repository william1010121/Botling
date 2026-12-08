// Desktop program parts live beside the v5 adapter. Each host has one owner, and all its requests
// cross a closed method table before touching the adapter's local project data.
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Command, Event } from "../../contract";
import type { BotInfo, PluginEvent } from "../../contract/plugin-events";
import { ofKind } from "../../core/plugins/contributions";
import { parseReply, stripPluginTags } from "../../core/reply";
import { PluginHostClient, type HostCommand } from "../../core/plugins/host-client";
import { EMIT_MAX, EmitParams } from "../../core/plugins/request-params";
import type { HostSpec } from "../../core/plugins/registry";
import { fail, ok, type Answer } from "./answer";
import type { InstalledPlugins } from "./installed-plugins";
import { insideParts, openInside, readCompatPlugin, WEB_BYTES, type CompatPlugin } from "./plugin-compat";

type ProgramCall = Extract<Command, { type: "plugins.call" | "plugins.command" }>;

export interface ProgramGrant {
  readonly name: string;
  /** Every capability required before starting this shipped program part. */
  readonly permissions: readonly string[];
  readonly caller: "frame" | "chat" | "both";
  readonly revision?: string;
  readonly maxLineBytes?: number;
  readonly eager?: boolean;
  readonly beforeSend?: boolean;
  readonly replyTags?: boolean;
  readonly addGuidance?: (original: string, rewrite: string) => string;
}

interface ProgramsOptions {
  shipped: string;
  dataRoot: string;
  script: string;
  node: HostCommand;
  grants: readonly ProgramGrant[];
  installed?: InstalledPlugins;
  audit: (text: string) => void;
}

export interface ProgramContext {
  readonly plugin: string;
  readonly manifest: CompatPlugin;
  /** Call again after an await, directly before any effect. */
  current(): boolean;
}

export interface ProgramMethod {
  readonly permission?: string;
  run(params: unknown, context: ProgramContext): unknown;
}

export type ProgramMethods = (plugin: string, method: string) => ProgramMethod | undefined;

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
  revoked?(name: string): void;
  generation(): number;
}

function checkStorage(root: string, name: string): void {
  for (const path of [root, join(root, name)]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("The plugin storage directory is unsafe.");
  }
  const file = lstatSync(join(root, name, "storage.json"), { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1)) throw new Error("The plugin storage file is unsafe.");
}

const Notice = z.object({ plugin: z.string(), text: z.string() });
const Identity = z.looseObject({ plugin: z.string(), code: z.string() });
const WebTarget = z.object({ botId: z.string().min(1).max(128).optional() });
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const outputFits = (data: unknown, cap: number) => Buffer.byteLength(JSON.stringify(data ?? null)) <= cap;

interface Program {
  readonly client: PluginHostClient;
  readonly spec: HostSpec;
  readonly manifest: CompatPlugin;
  readonly grant: ProgramGrant;
  problem: string | null;
  disabled: boolean;
  retiring?: Promise<void>;
  readonly early: { at: number; generation: number; deliver: () => void }[];
}

export class PluginPrograms {
  private readonly grants: ReadonlyMap<string, ProgramGrant>;
  private readonly programs = new Map<string, Program>();
  private closed = false;

  constructor(private readonly options: ProgramsOptions, private readonly world: ProgramWorld,
    private readonly methods: ProgramMethods) {
    this.grants = new Map(options.grants.map((grant) => [grant.name, grant]));
  }

  private allowed(name: string): boolean {
    return this.world.active() && this.admitted(name);
  }

  private admitted(name: string): boolean {
    return !this.closed && this.world.serves(name) && (this.grants.has(name) || this.options.installed?.approved(name) === true);
  }

  status(name: string): { problem: string | null; commands: readonly string[] } | null {
    if (!this.checkRevision(name) || !this.grant(name) || !this.allowed(name)) return null;
    const program = this.programs.get(name);
    return { problem: program?.problem ?? program?.client.problem ?? null, commands: program?.client.commands ?? [] };
  }

  private grant(name: string): ProgramGrant | undefined {
    const builtin = this.grants.get(name);
    if (builtin) return builtin;
    const installed = this.options.installed;
    const revision = installed?.approvedHash(name);
    if (!installed || !revision) return undefined;
    const manifest = installed.manifest(name);
    return manifest?.host ? {
      name, revision, permissions: manifest.permissions, caller: "both", beforeSend: true, replyTags: true,
    } : undefined;
  }

  private sameGrant(grant: ProgramGrant, fresh = false): boolean {
    return grant.revision === undefined || this.options.installed?.approvedHash(grant.name, fresh) === grant.revision;
  }

  /** Close the host even when the web part has already lost its approval. */
  checkRevision(name: string, fresh = false): boolean {
    const program = this.programs.get(name);
    if (!program || this.sameGrant(program.grant, fresh)) return true;
    if (program.retiring) return false;
    void this.revoke(name).then(() => this.world.changed(), () => this.options.audit(`plugin host: failed to retire ${name}`));
    return false;
  }

  checkRevisions(): void { for (const name of this.programs.keys()) this.checkRevision(name); }

  private readSpec(grant: ProgramGrant) {
    const name = grant.name;
    const root = this.grants.has(name) ? this.options.shipped : this.options.installed?.dir;
    if (!root || !lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(this.grants.has(name) ? "The shipped plugin directory is unavailable." : "The installed plugin directory is unavailable.");
    }
    const manifest = readCompatPlugin(root, name);
    if (typeof manifest === "string" || !manifest.host || !manifest.web ||
      !grant.permissions.every((permission) => manifest.permissions.includes(permission))) {
      throw new Error("The plugin program part or its required manifest permissions are unavailable.");
    }
    const dir = join(root, name);
    const parts = insideParts(manifest.host);
    const entry = parts && openInside(dir, parts, WEB_BYTES);
    if (!entry?.ok || !entry.bytes) throw new Error("The shipped program entry is unavailable.");
    const storageDir = join(this.options.dataRoot, name);
    if (!this.grants.has(name)) checkStorage(this.options.dataRoot, name);
    const fingerprint = hash(entry.bytes);
    const spec: HostSpec = {
      name, version: manifest.version, main: entry.path, dir, fingerprint, settings: manifest.settings,
      storageDir,
    };
    return { manifest, spec };
  }

  private program(grant: ProgramGrant): Program {
    const name = grant.name;
    const existing = this.programs.get(name);
    if (existing) {
      if (existing.grant.revision !== grant.revision || existing.disabled) throw new Error("The plugin host has been disabled or is being retired.");
      return existing;
    }
    if (!this.sameGrant(grant, true)) throw new Error("The installed plugin changed before launch.");
    const { manifest, spec } = this.readSpec(grant);
    const client = new PluginHostClient(this.options.script, this.options.node, this.options.dataRoot,
      this.options.audit, undefined, undefined, name, grant.maxLineBytes);
    const program: Program = { client, manifest, spec, grant, problem: null, disabled: false, early: [] };
    let failures: number[] = [];
    this.programs.set(name, program);
    const current = () => this.checkRevision(name) && !program.disabled && this.allowed(name) && this.programs.get(name) === program;
    client.beforeLoad = () => {
      if (!this.checkRevision(name, true) || !this.admitted(name) || JSON.stringify(this.readSpec(grant).spec) !== JSON.stringify(spec)) {
        program.problem = "The plugin program part has changed or is unavailable.";
        throw new Error(program.problem);
      }
    };
    client.beforeRestart = () => { if (!this.checkRevision(name, true) || !this.admitted(name)) client.update([]); };
    client.onLoadError = () => client.onPluginFailure(name, "The plugin host could not load the program.", true);
    client.onPluginFailure = (_plugin, _reason, fatal) => {
      const now = Date.now();
      failures = [...failures.filter((at) => now - at < 600_000), now];
      program.problem = fatal ? "The desktop plugin host could not load the program and has been disabled." : "The desktop plugin host failed.";
      if (fatal || failures.length >= 3) {
        if (!fatal) program.problem = "The desktop plugin host failed three times in ten minutes and has been disabled.";
        program.disabled = true;
        program.early.length = 0;
        client.update([]);
      }
      if (current()) this.world.changed();
    };
    client.onRegistered = () => {
      if (client.runs(name)) {
        program.problem = null;
        for (const { at, generation, deliver } of program.early.splice(0)) {
          if (current() && this.world.generation() === generation && Date.now() - at < 30_000) deliver();
        }
      }
      if (current()) this.world.changed();
    };
    client.onRequest = async (method, params) => {
      const generation = this.world.generation();
      const authorized = () => current() && this.world.generation() === generation;
      const identity = Identity.safeParse(params);
      if (!current() || !identity.success || identity.data.plugin !== name || identity.data.code !== spec.fingerprint) {
        throw new Error("The plugin host is not authorized for this request.");
      }
      const handler = this.methods(name, method);
      if (!handler || (handler.permission &&
        (!grant.permissions.includes(handler.permission) || !manifest.permissions.includes(handler.permission)))) {
        throw new Error("The plugin host has no permission for this method.");
      }
      // The authorization envelope is separate from the method schema.
      const { code: _code, ...args } = identity.data;
      const result = await handler.run(args, { plugin: name, manifest, current: authorized });
      if (!authorized()) throw new Error("The plugin host is no longer available.");
      return result;
    };
    client.onNotification = (method, params) => {
      if (!current()) return;
      if (method === "notify") {
        const notice = Notice.safeParse(params);
        if (notice.success && notice.data.plugin === name) this.options.audit(`v3 plugin ${name} sent a notification.`);
        return;
      }
      if (method !== "ui.emit") return;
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
    if (name !== undefined && !this.checkRevision(name)) return fail("forbidden", "The installed plugin changed.");
    const generation = this.world.generation();
    const grant = name === undefined ? undefined : this.grant(name);
    if (!grant) return null;
    const available = () => this.checkRevision(grant.name) && this.allowed(grant.name) && this.sameGrant(grant) && this.world.generation() === generation;
    if (!available()) return fail("forbidden", "This plugin's program part is unavailable on this machine.");
    if ((cmd.type === "plugins.call" && grant.caller !== "both" && cmd.from !== grant.caller) || (cmd.from === "frame" && frameOwner !== name)) {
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

  async decide(cmd: Extract<Command, { type: "plugin.grant" }>): Promise<Answer | null> {
    if (!this.world.active()) return null;
    const answer = this.options.installed?.decide(cmd);
    if (!answer?.ok) return answer ?? null;
    const program = this.programs.get(cmd.plugin);
    if (cmd.tier === "none" || (program && program.grant.revision !== cmd.codeHash)) await this.revoke(cmd.plugin);
    this.start();
    this.world.changed();
    return answer;
  }

  async revokeApproval(name: string): Promise<Answer | null> {
    if (!this.world.active()) return null;
    const answer = this.options.installed?.revoke(name);
    if (!answer?.ok) return answer ?? null;
    await this.revoke(name);
    this.world.changed();
    return answer;
  }

  /** Keep the retired instance in the table until its process has exited. */
  async revoke(name: string): Promise<void> {
    const program = this.programs.get(name);
    if (!program) { this.world.revoked?.(name); return; }
    if (program.retiring) return program.retiring;
    program.disabled = true;
    program.early.length = 0;
    program.retiring = program.client.shutdown().then(() => {
      if (this.programs.get(name) === program) this.programs.delete(name);
    });
    this.world.revoked?.(name);
    return program.retiring;
  }

  event(name: PluginEvent | "workspace.changed", data: unknown): void {
    for (const [plugin, program] of this.programs) {
      if (this.checkRevision(plugin) && !program.disabled && this.allowed(plugin)) this.deliver(plugin, program, () => program.client.event(name, data));
    }
  }

  /** Reply actions and events can arrive before anyone has opened the plugin's web part. */
  start(): void {
    if (!this.world.active()) return;
    const names = [...this.grants.keys(), ...(this.options.installed?.scan().plugins.map(({ name }) => name) ?? [])];
    for (const name of names) {
      const grant = this.grant(name);
      if ((!grant || (!grant.eager && !grant.replyTags)) || !this.allowed(name)) continue;
      try { this.program(grant); }
      catch { this.options.audit(`plugin host: failed to start ${grant.name}`); }
    }
  }

  private tagNames(program: Program): string[] {
    return ofKind(program.manifest.contributions, "replyTag").map(({ tag }) => tag);
  }

  private deliver(name: string, program: Program, deliver: () => void): void {
    if (program.disabled) return;
    if (program.client.runs(name)) deliver();
    else {
      program.early.push({ at: Date.now(), generation: this.world.generation(), deliver });
      if (program.early.length > 100) program.early.shift();
    }
  }

  private deliverTags(name: string, program: Program, bot: BotInfo, text: string): void {
    const tags = this.tagNames(program);
    if (tags.length) for (const tag of parseReply(text, tags).pluginTags ?? []) program.client.replyTag(name, bot, tag);
  }

  replyTags(bot: BotInfo, text: string): void {
    for (const [name, program] of this.programs) {
      if (!program.grant.replyTags || !this.tagNames(program).some((tag) => text.includes("<" + tag))) continue;
      if (!this.checkRevision(name) || !this.allowed(name)) continue;
      this.deliver(name, program, () => {
        if (this.world.hasBot(bot.id)) this.deliverTags(name, program, bot, text);
      });
    }
  }

  displayReply(text: string): string {
    const tags = [...this.programs].flatMap(([name, program]) =>
      program.grant.replyTags && !program.disabled && this.tagNames(program).length && this.checkRevision(name) && this.allowed(name)
        ? this.tagNames(program) : []);
    return tags.length ? stripPluginTags(text, tags) : text;
  }

  async beforeSend(bot: BotInfo, text: string): Promise<string | null> {
    for (const [name, program] of this.programs) {
      const grant = program.grant;
      if (!this.checkRevision(name) || !this.allowed(name) || !grant.beforeSend || program.disabled) continue;
      const generation = this.world.generation();
      if (!program.client.runs(name) && !program.problem) {
        await program.client.whenLoaded(name, program.client.timing.hook);
        if (!this.checkRevision(name) || !this.allowed(name)) continue;
      }
      const current = () => this.programs.get(name) === program && this.world.generation() === generation && this.world.hasBot(bot.id);
      if (!current()) continue;
      if (!program.client.runs(name)) {
        if (!program.problem) {
          program.problem = "The desktop plugin host did not load in time. Messages will send without it until it is ready.";
          this.world.changed();
        }
        continue;
      }
      const result = await program.client.beforeSend(bot, text);
      if (!current()) continue;
      if (!this.checkRevision(name) || !this.allowed(name)) continue;
      if ("stoppedBy" in result) return null;
      text = grant.addGuidance?.(text, result.send) ?? result.send;
    }
    return text;
  }

  async stop(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.programs.keys()].map((name) => this.revoke(name)));
  }
}
