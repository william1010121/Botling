import type { Tool } from '../mcp/tools.ts'
import { freezeManifest, manifestSchema } from './manifest.ts'

type Command = (input: unknown) => unknown
type Manifest = ReturnType<typeof freezeManifest>
type Revision = { manifest: Manifest; commands: ReadonlyMap<string, Command>; tools: ReadonlyMap<string, Tool> }

function entries(manifest: Manifest) {
  return [
    ['ui.tabs', manifest.ui.tabs],
    ['ui.chatCards', manifest.ui.chatCards],
    ['ui.pinItems', manifest.ui.pinItems],
    ['mcp.tools', manifest.mcp.tools],
    ['commands', manifest.commands],
    ['hooks', manifest.hooks],
  ] as const
}

export class PluginHost {
  readonly #revisions = new Map<string, Map<string, Revision>>()
  #active = new Map<string, Revision>()
  #commands = new Map<string, Command>()
  #tools = new Map<string, Tool>()

  load(input: unknown, handlers: ReadonlyMap<string, Command>, tools: ReadonlyMap<string, Tool> = new Map()) {
    const manifest = freezeManifest(manifestSchema.parse(input))
    const { pluginId, revision } = manifest
    const versions = this.#revisions.get(pluginId) ?? new Map<string, Revision>()
    if (versions.has(revision)) throw new Error('Plugin revision already registered')
    const candidate: Revision = { manifest, commands: new Map(handlers), tools: new Map(tools) }
    this.#activate(candidate)
    versions.set(revision, candidate)
    this.#revisions.set(pluginId, versions)
    return manifest
  }

  activate(pluginId: string, revision: string) {
    const candidate = this.#revisions.get(pluginId)?.get(revision)
    if (!candidate) throw new Error('Plugin revision unavailable')
    this.#activate(candidate)
  }

  list() {
    return Array.from(this.#active.values(), ({ manifest }) => manifest)
  }

  tools(): ReadonlyMap<string, Tool> { return this.#tools }

  async dispatch(commandId: string, input: unknown) {
    const command = this.#commands.get(commandId)
    if (!command) throw new Error('Unknown plugin command')
    return command(input)
  }

  #activate(candidate: Revision) {
    const active = new Map(this.#active).set(candidate.manifest.pluginId, candidate)
    const registered = new Set<string>()
    const commands = new Map<string, Command>()
    const tools = new Map<string, Tool>()
    for (const { manifest, commands: handlers, tools: toolHandlers } of active.values()) {
      if (toolHandlers.size !== manifest.mcp.tools.length) throw new Error('Plugin tool handlers do not match')
      if (handlers.size !== manifest.commands.length) throw new Error('Plugin command handlers do not match')
      for (const [slot, contributions] of entries(manifest)) {
        for (const { id } of contributions) {
          const key = `${slot}:${id}`
          if (registered.has(key)) throw new Error('Duplicate plugin contribution')
          registered.add(key)
          if (slot === 'mcp.tools') {
            const handler = toolHandlers.get(id)
            if (id.startsWith('app_') || !handler) throw new Error('Invalid plugin tool registration')
            tools.set(id, handler)
          }
          if (slot !== 'commands') continue
          const handler = handlers.get(id)
          if (typeof handler !== 'function') throw new Error('Plugin command handler missing')
          commands.set(id, handler)
        }
      }
    }
    // Validation uses replacement maps. Readers see the old revision until all slots pass.
    this.#active = active
    this.#commands = commands
    this.#tools = tools
  }
}
