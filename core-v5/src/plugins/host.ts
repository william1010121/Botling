import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { EffectDenied } from '../host/errors.ts'
import type { EffectBroker, Identity } from '../host/broker.ts'
import { pluginAdminTools, type Tool } from '../mcp/tools.ts'
import { validateSurface } from '../surfaces/declaration.ts'
import { buildCandidate, watchDev, type FrameScope } from './dev.ts'
import { activeManifestSchema, freezeManifest, manifestSchema, type HookEvent, type Manifest } from './manifest.ts'
import { materialize, resolvePlugin, scan, type PluginRoots, type Snapshot } from './resolve.ts'

type Hook = (input: unknown, effects?: readonly unknown[]) => unknown
type Command = (input: unknown, scope?: FrameScope) => unknown
export type Slot = keyof Manifest['ui']
type ActiveManifest = ReturnType<typeof freezeManifest>
type Revision = {
  manifest: ActiveManifest
  commands: ReadonlyMap<string, Command>
  tools: ReadonlyMap<string, Tool>
  hooks: ReadonlyMap<HookEvent, Hook>
  assets?: ReadonlyMap<string, Buffer>
}
export class UnknownPluginCommand extends Error {}
export class StalePluginRevision extends Error {}

function entries(manifest: ActiveManifest) {
  return [
    ['ui.tabs', manifest.ui.tabs],
    ['ui.chatCards', manifest.ui.chatCards],
    ['ui.pinItems', manifest.ui.pinItems],
    ['mcp.tools', manifest.mcp.tools],
    ['commands', manifest.commands],
  ] as const
}

export class PluginHost {
  readonly #revisions = new Map<string, Map<string, Revision>>()
  readonly #disk = new Set<string>()
  #active = new Map<string, Revision>()
  #commands = new Map<string, Command>()
  #tools = new Map<string, Tool>()
  #slash = new Map<string, { active: Revision; command: Command }>()
  readonly #generation = new Map<string, symbol>()
  #broker?: EffectBroker
  #roots: PluginRoots = {}
  #staging?: string
  #stopWatching?: () => void
  #queue: Promise<unknown> = Promise.resolve()
  #closed = false
  readonly #changed: () => void

  constructor(changed = () => {}) { this.#changed = changed }

  async start(roots: PluginRoots, stateDir: string, watchFailure: () => void = () => {}) {
    this.#roots = { ...roots }
    this.#staging = mkdtempSync(join(realpathSync.native(stateDir), '.plugins-'))
    if (roots.dev) {
      if (!lstatSync(roots.dev).isDirectory()) throw new Error('Dev plugin root must be a real directory')
      this.#stopWatching = watchDev(roots.dev, () => {
        void this.reload().then(({ rejected }) => { if (rejected.length) watchFailure() }, watchFailure)
      }, watchFailure)
    }
    return this.reload()
  }

  async close() {
    this.#closed = true
    this.#stopWatching?.()
    await this.#queue
    if (this.#staging) rmSync(this.#staging, { recursive: true, force: true })
  }

  reload(live = () => true) {
    const pending = this.#queue.then(() => this.#reload(live))
    this.#queue = pending.catch(() => {})
    return pending
  }

  async #reload(live: () => boolean) {
    if (!live()) throw new EffectDenied()
    if (this.#closed || !this.#staging) throw new Error('Plugin discovery unavailable')
    const candidates = scan(this.#roots)
    const remaining = new Map(this.#active)
    for (const id of this.#disk) {
      if (!candidates.has(id)) remaining.delete(id)
    }
    if (remaining.size !== this.#active.size) this.#commit(remaining)
    const rejected: string[] = []
    for (const [id, path] of candidates) {
      if (this.#closed) break
      if (!live()) throw new EffectDenied()
      try {
        if (this.#revisions.has(id) && !this.#disk.has(id)) throw new Error('Plugin ID already registered')
        const snapshot = resolvePlugin(id, path)
        if (this.#active.get(id)?.manifest.revision === snapshot.revision) continue
        const previous = this.#revisions.get(id)?.get(snapshot.revision)
        if (previous) this.activate(id, snapshot.revision)
        else await this.#install(snapshot, this.#staging, live)
        this.#disk.add(id)
      } catch (error) {
        if (error instanceof EffectDenied) throw error
        rejected.push(id)
      }
    }
    return { rejected }
  }

  async #install({ manifest, revision, files, publicFiles }: Snapshot, staging: string, live: () => boolean) {
    const { entry, guides, skills, ...metadata } = manifest
    const handlers = entry ? await buildCandidate(entry, files, live) :
      { commands: new Map(), tools: new Map(), hooks: new Map() }
    if (!live()) throw new EffectDenied()
    if (this.#closed) throw new Error('Plugin host closed')
    if (this.#revisions.has(manifest.pluginId) && !this.#disk.has(manifest.pluginId)) {
      throw new Error('Plugin ID already registered')
    }
    const dir = guides.length || skills.length ? mkdtempSync(join(staging, 'revision-')) : undefined
    try {
      if (dir) materialize(files, dir)
      const assets = (paths: readonly string[]) => paths.map((path) => ({ path, file: join(dir ?? staging, path) }))
      const active = activeManifestSchema.parse({
        ...metadata, revision, guides: assets(guides), skills: assets(skills),
      })
      this.#register(active, handlers.commands, handlers.tools, handlers.hooks, publicFiles)
    } catch (error) {
      if (dir) rmSync(dir, { recursive: true, force: true })
      throw error
    }
  }

  load(input: unknown, handlers: ReadonlyMap<string, Command>, tools: ReadonlyMap<string, Tool> = new Map(),
    hooks: ReadonlyMap<HookEvent, Hook> = new Map()) {
    const manifest = manifestSchema.parse(input)
    if (this.#disk.has(manifest.pluginId)) throw new Error('Plugin ID belongs to discovery')
    return this.#register(manifest, handlers, tools, hooks)
  }

  #register(input: Manifest, handlers: ReadonlyMap<string, Command>, tools: ReadonlyMap<string, Tool>,
    hooks: ReadonlyMap<HookEvent, Hook>, assets?: ReadonlyMap<string, Buffer>) {
    const manifest = freezeManifest(input)
    const { pluginId, revision } = manifest
    const versions = this.#revisions.get(pluginId) ?? new Map<string, Revision>()
    if (versions.has(revision)) throw new Error('Plugin revision already registered')
    if (hooks.size !== manifest.hooks.length ||
        manifest.hooks.some(({ id }) => typeof hooks.get(id) !== 'function') ||
        (hooks.size && !manifest.capabilities?.includes('hooks'))) {
      throw new Error('Invalid plugin hook registration')
    }
    const candidate: Revision = {
      manifest, commands: new Map(handlers), tools: new Map(tools), hooks: new Map(hooks), assets,
    }
    this.#commit(new Map(this.#active).set(pluginId, candidate))
    versions.set(revision, candidate)
    this.#revisions.set(pluginId, versions)
    return manifest
  }

  activate(pluginId: string, revision: string) {
    const candidate = this.#revisions.get(pluginId)?.get(revision)
    if (!candidate) throw new Error('Plugin revision unavailable')
    if (candidate !== this.#active.get(pluginId)) this.#commit(new Map(this.#active).set(pluginId, candidate))
  }

  list() {
    return Array.from(this.#active.values(), ({ manifest }) => manifest)
  }

  setBroker(broker: EffectBroker) { this.#broker = broker }

  current({ pluginId, revision }: Identity) {
    const active = this.#active.get(pluginId)?.manifest
    return !this.#closed && active?.revision === revision ? active : undefined
  }

  hookTargets(projectId: string, event: HookEvent) {
    return Array.from(this.#active.values(), (active) => ({
      manifest: active.manifest,
      invocation: this.#invocation(active, projectId),
      handler: active.hooks.get(event),
    }))
  }

  slashName(text: string) { return /^\/([a-z][a-z0-9-]{0,63})(?:\s|$)/.exec(text)?.[1] }

  hasSlash(name: string) { return this.#slash.has(name) }

  dispatchSlash(name: string, projectId: string, actor: string, requestId: string, text: string) {
    const route = this.#slash.get(name)
    if (!route || this.#closed || !this.#broker) throw new UnknownPluginCommand()
    const args = text.slice(name.length + 1).trim()
    const slash = { actor, requestId, text }
    return this.#broker.invoke({ ...this.#invocation(route.active, projectId), slash },
      () => route.command(args || null, Object.freeze({ projectId, requestId })))
  }

  #invocation({ manifest }: Revision, projectId: string, authorized = () => true) {
    const { pluginId, revision, capabilities, ui } = manifest
    const stamp = this.#generation.get(pluginId)
    return { projectId, pluginId, revision, ui, declares: capabilities ?? [],
      live: () => !!this.current(manifest) && this.#generation.get(pluginId) === stamp && authorized() }
  }

  tools(): ReadonlyMap<string, Tool> { return this.#tools }

  surfaceTool(pluginId: string, id: string) { return this.#active.get(pluginId)?.tools.get(id) }

  async dispatch(commandId: string, input: unknown, pluginId?: string) {
    const command = pluginId === undefined ? this.#commands.get(commandId) :
      this.#active.get(pluginId)?.commands.get(commandId)
    if (this.#closed || !command) throw new UnknownPluginCommand('Unknown plugin command')
    return command(input)
  }

  asset(plugin: string, revision: string, path: string) {
    const active = this.#active.get(plugin)
    if (!this.#closed && active?.manifest.revision === revision) return active.assets?.get(path)
  }

  async dispatchFrame(plugin: string, revision: string, slot: Slot, contribution: string, commandId: string,
    input: unknown, scope: NonNullable<Parameters<Command>[1]>, live?: () => boolean) {
    const active = this.#active.get(plugin)
    if (this.#closed || !active || active.manifest.revision !== revision) throw new StalePluginRevision()
    const view = active.manifest.ui[slot].find(({ id }) => id === contribution)
    const command = active.commands.get(commandId)
    if (!view?.entry || !view.commands?.includes(commandId) || !command) throw new UnknownPluginCommand()
    const run = () => command(input, Object.freeze(scope))
    return this.#broker ? this.#broker.invoke(this.#invocation(active, scope.projectId, live), run) : run()
  }

  #commit(active: Map<string, Revision>) {
    if (this.#closed) throw new Error('Plugin host closed')
    const registered = new Set<string>()
    const commands = new Map<string, Command>()
    const tools = new Map<string, Tool>()
    const slash = new Map<string, { active: Revision; command: Command }>()
    for (const candidate of active.values()) {
      const { manifest, commands: handlers, tools: toolHandlers } = candidate
      if (manifest.surface) validateSurface(manifest.pluginId, manifest.surface, manifest.ui.tabs,
        toolHandlers, manifest.capabilities)
      for (const { name, command } of manifest.slash ?? []) {
        const handler = handlers.get(command)
        if (slash.has(name) || !handler) throw new Error('Invalid slash contribution')
        slash.set(name, { active: candidate, command: handler })
      }
      if (toolHandlers.size !== manifest.mcp.tools.length) throw new Error('Plugin tool handlers do not match')
      if (handlers.size !== manifest.commands.length) throw new Error('Plugin command handlers do not match')
      for (const [slot, contributions] of entries(manifest)) {
        for (const { id } of contributions) {
          const key = `${slot}:${id}`
          if (registered.has(key)) throw new Error('Duplicate plugin contribution')
          registered.add(key)
          if (slot === 'mcp.tools') {
            const handler = toolHandlers.get(id)
            if (id.startsWith('app_') || id === 'html_preview' || id === 'html_render' ||
                id === pluginAdminTools.status || id === pluginAdminTools.reload || !handler) {
              throw new Error('Invalid plugin tool registration')
            }
            if (manifest.surface?.allowedToolsByRole.worker.includes(id)) {
              if (manifest.surface.sharedReadTools.includes(id)) tools.set(id, handler)
              continue
            }
            tools.set(id, manifest.capabilities?.length ? {
              ...handler, roles: handler.roles.filter((role) => role === 'coordinator'),
              invoke: (input, context, live) => {
                if (!live?.() || !this.#broker || context.role !== 'coordinator' || !this.current(manifest)) {
                  throw new EffectDenied()
                }
                return this.#broker.invoke(this.#invocation(candidate, context.projectId, live),
                  () => handler.invoke(input, context, live))
              },
            } : handler)
          }
          if (slot !== 'commands') continue
          const handler = handlers.get(id)
          if (typeof handler !== 'function') throw new Error('Plugin command handler missing')
          commands.set(id, handler)
        }
      }
    }
    for (const [id, candidate] of active) {
      if (this.#active.get(id) !== candidate) this.#generation.set(id, Symbol())
    }
    for (const id of this.#active.keys()) if (!active.has(id)) this.#generation.delete(id)
    this.#active = active
    this.#slash = slash
    this.#commands = commands
    this.#tools = tools
    this.#changed()
  }
}
